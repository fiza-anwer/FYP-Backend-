import { ObjectId } from "mongodb";
import { getAuthDb } from "../db/authDb.js";
import { getTenantDb, tenantDbExists } from "../db/tenantDb.js";
import { decryptStoredCredentials } from "../db/credentialEncryption.js";
import { ensureInventoryForProduct } from "./inventoryService.js";
import { onInventoryQuantityChanged } from "./stockAlertService.js";
import { ShopifyIntegration } from "../integrations/Shopify.js";
import { DarazIntegration } from "../integrations/Daraz.js";
import { normalizeSku } from "../utils/productTextFormatting.js";
import { withShopifyChannelSkus } from "../utils/channelSkus.js";
import { shouldAutoPushProductToPlatform } from "../utils/productIntegrationScope.js";
import { forEachConcurrent } from "./forEachConcurrent.js";
import { persistDarazCredentialsIfChanged, withPersistedDarazCredentials } from "./darazCredentialService.js";

const MAX_CONCURRENT_PRODUCT_PUSHES = 3;

const INTEGRATION_CLASSES = {
  shopify: ShopifyIntegration,
  daraz: DarazIntegration,
};

/** Apply channel stock without wiping a higher local quantity when the channel reports 0. */
async function applyImportedInventoryQuantity(
  tenantDb,
  tenantName,
  inventoryColl,
  productId,
  newQty,
  prevQty
) {
  if (prevQty > 0 && newQty === 0) {
    return;
  }
  await inventoryColl.updateOne(
    { product_id: productId },
    {
      $set: { quantity: newQty, updated_at: new Date() },
      $setOnInsert: { product_id: productId, allocated: 0 },
    },
    { upsert: true }
  );
  await onInventoryQuantityChanged(tenantDb, tenantName, productId, prevQty, newQty);
}

/**
 * Run product import for a single tenant: find active company_integrations, fetch products, save to products collection.
 * Creates inventory and channel_products (Shopify mapping) when creating or linking products.
 */
export async function runProductImportForTenant(tenantName) {
  if (!(await tenantDbExists(tenantName))) return { imported: 0, errors: [] };
  const tenantDb = await getTenantDb(tenantName);
  const authDb = await getAuthDb();
  const integrationsColl = authDb.collection("integrations");
  const companyIntegrations = tenantDb.collection("company_integrations");
  const productsColl = tenantDb.collection("products");
  const inventoryColl = tenantDb.collection("inventory");
  const channelProductsColl = tenantDb.collection("channel_products");

  // Only integrations that have products feature (or no features field = all)
  const active = await companyIntegrations
    .find({
      status: 1,
      $or: [{ features: { $exists: false } }, { features: "products" }],
    })
    .toArray();
  let totalImported = 0;
  let totalUpdated = 0;
  let totalFetched = 0;
  const errors = [];

  for (const ci of active) {
    const integrationId =
      typeof ci.integration_id === "string" ? new ObjectId(ci.integration_id) : ci.integration_id;
    const integration = await integrationsColl.findOne({ _id: integrationId });
    const slug = integration?.slug || String(ci.integration_id);
    const Klass = INTEGRATION_CLASSES[slug];
    if (!Klass || !Klass.fetchProducts) {
      errors.push({
        company_integration_id: ci._id.toString(),
        error: `Unknown integration for products: ${slug}`,
      });
      continue;
    }
    try {
      let credentials = decryptStoredCredentials(ci.credentials || {});
      if (slug === "daraz") {
        credentials = await DarazIntegration.ensureAccessToken(credentials);
      }
      const products =
        slug === "daraz"
          ? await withPersistedDarazCredentials(
              companyIntegrations,
              ci,
              credentials,
              () => Klass.fetchProducts(credentials)
            )
          : await Klass.fetchProducts(credentials);
      totalFetched += products.length;
      const companyOid = ci.company_id
        ? typeof ci.company_id === "string"
          ? new ObjectId(ci.company_id)
          : ci.company_id
        : null;
      for (const product of products) {
        const extId = product.external_id;
        const raw = product.raw || {};
        const variants = Array.isArray(product.variants) ? product.variants : [];
        const firstVariant = variants[0];
        const skuTrim = product.sku != null ? normalizeSku(product.sku) : "";
        const skuMatch =
          skuTrim.toLocaleLowerCase() === "other"
            ? /^other$/i
            : skuTrim;
        let existing = extId ? await productsColl.findOne({ external_id: extId }) : null;
        if (!existing && skuTrim && companyOid) {
          existing = await productsColl.findOne({
            company_id: { $in: [companyOid, companyOid.toString()] },
            $or: [{ sku: skuMatch }, { "variants.sku": skuMatch }],
          });
        }
        if (!existing && skuTrim) {
          existing = await productsColl.findOne({
            $or: [{ sku: skuMatch }, { "variants.sku": skuMatch }],
          });
        }
        const importedImages = Array.isArray(product.images)
          ? product.images.filter(Boolean)
          : [];
        const rawImages = Array.isArray(raw.images)
          ? raw.images.map((image) => image?.src || image?.url).filter(Boolean)
          : raw.image?.src
            ? [raw.image.src]
            : [];
        const docBase = {
          company_id: companyOid,
          external_id: product.external_id,
          title: product.title || "",
          sku: normalizeSku(product.sku),
          product_type: product.product_type || "",
          status: product.status || "active",
          price: typeof product.price === "number" ? product.price : null,
          source: product.source || slug,
          images: importedImages.length > 0
            ? importedImages
            : rawImages.length > 0
              ? rawImages
              : existing?.images || [],
          variants: variants.map((variant) => ({
            ...variant,
            ...(variant?.sku != null ? { sku: normalizeSku(variant.sku) } : {}),
          })),
          variant_count: variants.length,
          raw,
          product_origin: slug,
        };
        let productId;
        if (!existing) {
          const now = new Date();
          const insertResult = await productsColl.insertOne({
            ...docBase,
            created_at: now,
            updated_at: now,
          });
          productId = insertResult.insertedId;
          totalImported++;
        } else {
          productId = existing._id;
          await productsColl.updateOne(
            { _id: existing._id },
            {
              $set: {
                ...docBase,
                created_at: existing.created_at || new Date(),
                updated_at: new Date(),
              },
            }
          );
          totalUpdated++;
        }
        if (firstVariant && typeof firstVariant.inventory_quantity === "number") {
          const prevInv = await inventoryColl.findOne({ product_id: productId });
          const prevQty = typeof prevInv?.quantity === "number" ? prevInv.quantity : 0;
          const newQty = firstVariant.inventory_quantity;
          await applyImportedInventoryQuantity(
            tenantDb,
            tenantName,
            inventoryColl,
            productId,
            newQty,
            prevQty
          );
        }
        const channelProductId = String(extId || raw.id || "");
        const channelVariantId =
          slug === "daraz"
            ? firstVariant?.sku_id != null
              ? String(firstVariant.sku_id)
              : null
            : firstVariant?.id
              ? String(firstVariant.id)
              : null;
        const channelSellerSku =
          slug === "daraz"
            ? String(product.seller_sku || firstVariant?.sku || product.sku || "").trim()
            : "";
        const channelInventoryItemId =
          firstVariant?.inventory_item_id != null
            ? String(firstVariant.inventory_item_id)
            : raw.variants?.[0]?.inventory_item_id != null
              ? String(raw.variants[0].inventory_item_id)
              : null;
        if ((slug === "shopify" || slug === "daraz") && channelProductId) {
          const channelVariants = Array.isArray(product.variants)
            ? product.variants.map((variant) => ({
                internal_sku: String(variant?.sku || "").trim(),
                channel_sku: String(variant?.sku || "").trim() || null,
                ...(slug === "daraz"
                  ? { channel_seller_sku: String(variant?.sku || "").trim() || null }
                  : {}),
                channel_variant_id:
                  slug === "daraz"
                    ? variant?.sku_id != null
                      ? String(variant.sku_id)
                      : null
                    : variant?.id != null
                      ? String(variant.id)
                      : null,
                channel_inventory_item_id:
                  variant?.inventory_item_id != null ? String(variant.inventory_item_id) : null,
              }))
            : [];
          const cpSet = {
            channel_product_id: channelProductId,
            channel_variant_id: channelVariantId,
            channel_inventory_item_id: channelInventoryItemId,
            channel_variants: channelVariants,
            updated_at: new Date(),
          };
          if (channelSellerSku) {
            cpSet.channel_sku = channelSellerSku;
            cpSet.channel_seller_sku = channelSellerSku;
          } else if (slug === "shopify") {
            cpSet.channel_sku = String(firstVariant?.sku || product.sku || "").trim() || null;
          }
          await channelProductsColl.updateOne(
            { product_id: productId, channel_name: slug },
            { $set: cpSet },
            { upsert: true }
          );
        }
        if (slug === "daraz" && firstVariant && typeof firstVariant.inventory_quantity === "number") {
          await ensureInventoryForProduct(tenantDb, productId);
          const prevInvDaraz = await inventoryColl.findOne({ product_id: productId });
          const prevQtyDaraz = typeof prevInvDaraz?.quantity === "number" ? prevInvDaraz.quantity : 0;
          const newQtyDaraz = firstVariant.inventory_quantity;
          await applyImportedInventoryQuantity(
            tenantDb,
            tenantName,
            inventoryColl,
            productId,
            newQtyDaraz,
            prevQtyDaraz
          );
        }
      }
    } catch (err) {
      errors.push({
        company_integration_id: ci._id.toString(),
        error: err.message || String(err),
      });
    }
  }

  return { imported: totalImported, updated: totalUpdated, fetched: totalFetched, errors };
}

/**
 * Run product import for all approved tenants (for cron).
 */
export async function runProductImportForAllTenants() {
  const authDb = await getAuthDb();
  const tenants = await authDb.collection("tenants").find({ status: "approved" }).toArray();
  const results = {};
  for (const t of tenants) {
    const name = t.tenant_name;
    try {
      results[name] = await runProductImportForTenant(name);
    } catch (err) {
      results[name] = { imported: 0, errors: [err.message || String(err)] };
    }
  }
  return results;
}

/**
 * Push pending local products to Shopify without cross-publishing channel imports.
 * Cron will run this so when integration becomes active, products sync within 5 minutes.
 */
export async function runPushPendingProductsForTenant(tenantName) {
  if (!(await tenantDbExists(tenantName))) return { pushed: 0, errors: [] };
  const tenantDb = await getTenantDb(tenantName);
  const authDb = await getAuthDb();
  const integrationsColl = authDb.collection("integrations");
  const companyIntegrationsColl = tenantDb.collection("company_integrations");
  const productsColl = tenantDb.collection("products");
  const channelProductsColl = tenantDb.collection("channel_products");

  const shopifyIntegration = await integrationsColl.findOne({ slug: "shopify" });
  if (!shopifyIntegration) return { pushed: 0, errors: [] };

  const activeCis = await companyIntegrationsColl
    .find({
      status: 1,
      integration_id: { $in: [shopifyIntegration._id, shopifyIntegration._id.toString()] },
      $or: [{ features: { $exists: false } }, { features: "products" }],
    })
    .toArray();
  const companyIds = activeCis
    .filter((ci) => ci.credentials)
    .map((ci) => (ci.company_id instanceof ObjectId ? ci.company_id : new ObjectId(ci.company_id)));
  if (companyIds.length === 0) return { pushed: 0, errors: [] };

  const productIdsWithChannel = await channelProductsColl
    .find({ channel_name: "shopify" })
    .project({ product_id: 1 })
    .toArray();
  const productIdsPushed = productIdsWithChannel.map((r) =>
    r.product_id instanceof ObjectId ? r.product_id : new ObjectId(r.product_id)
  );

  const pending = await productsColl
    .find({
      company_id: { $in: companyIds },
      _id: { $nin: productIdsPushed },
    })
    .toArray();
  const pendingForShopify = pending.filter((product) =>
    shouldAutoPushProductToPlatform(product, "shopify")
  );

  let pushed = 0;
  const errors = [];

  await forEachConcurrent(pendingForShopify, MAX_CONCURRENT_PRODUCT_PUSHES, async (p) => {
    const productTypeTrimmed = p.product_type != null ? String(p.product_type).trim() : "";
    if (!productTypeTrimmed) return;

    const companyOid = p.company_id instanceof ObjectId ? p.company_id : new ObjectId(p.company_id);
    const ci = activeCis.find(
      (c) =>
        (c.company_id instanceof ObjectId ? c.company_id : new ObjectId(c.company_id)).equals(companyOid) && c.credentials
    );
    if (!ci) return;

    try {
      const shopifyProduct = withShopifyChannelSkus({
        title: p.title,
        description: p.description,
        product_type: p.product_type,
        status: p.status,
        handle: p.handle,
        sku: p.sku,
        price: p.price,
        price_old: p.price_old,
        page_title: p.page_title,
        tags: p.tags,
        vendor: p.vendor,
        images: p.images,
        sizes: p.sizes,
        variants: p.variants,
      }, p._id);
      const pushResult = await ShopifyIntegration.createProduct(ci.credentials, shopifyProduct);
      if (!pushResult?.external_id) {
        errors.push({ product_id: p._id.toString(), error: "Shopify did not return product id" });
        return;
      }
      await productsColl.updateOne(
        { _id: p._id },
        { $set: { external_id: pushResult.external_id, source: "shopify", status: "active", updated_at: new Date() } }
      );
      await channelProductsColl.updateOne(
        { product_id: p._id, channel_name: "shopify" },
        {
          $set: {
            channel_product_id: pushResult.channel_product_id || pushResult.external_id,
            channel_variant_id: pushResult.channel_variant_id || null,
            channel_inventory_item_id: pushResult.channel_inventory_item_id || null,
            channel_sku: pushResult.channel_sku || shopifyProduct.sku || shopifyProduct.variants?.[0]?.sku || null,
            channel_variants: pushResult.channel_variants || [],
            updated_at: new Date(),
          },
        },
        { upsert: true }
      );
      pushed++;
    } catch (err) {
      errors.push({ product_id: p._id.toString(), error: err.message || String(err) });
    }
  });

  return { pushed, errors };
}

/**
 * Push local pending products and update linked Daraz listings without cross-publishing imports.
 */
export async function runPushPendingProductsToDarazForTenant(tenantName) {
  if (!(await tenantDbExists(tenantName))) return { pushed: 0, errors: [] };
  const tenantDb = await getTenantDb(tenantName);
  const authDb = await getAuthDb();
  const integrationsColl = authDb.collection("integrations");
  const companyIntegrationsColl = tenantDb.collection("company_integrations");
  const productsColl = tenantDb.collection("products");
  const channelProductsColl = tenantDb.collection("channel_products");
  const inventoryColl = tenantDb.collection("inventory");

  const darazIntegration = await integrationsColl.findOne({ slug: "daraz" });
  if (!darazIntegration) return { pushed: 0, errors: [] };

  const activeCis = await companyIntegrationsColl
    .find({
      status: 1,
      integration_id: { $in: [darazIntegration._id, darazIntegration._id.toString()] },
      $or: [{ features: { $exists: false } }, { features: "products" }],
    })
    .toArray();
  if (activeCis.length === 0) return { pushed: 0, errors: [] };

  const companyIds = activeCis
    .filter((ci) => ci.credentials)
    .map((ci) => (ci.company_id instanceof ObjectId ? ci.company_id : new ObjectId(ci.company_id)));

  const productCandidates = await productsColl
    .find({ company_id: { $in: companyIds } })
    .limit(500)
    .toArray();
  const productIds = productCandidates.map((product) => product._id);
  const [channelMappings, inventory] = await Promise.all([
    channelProductsColl
      .find({ product_id: { $in: productIds }, channel_name: "daraz" })
      .toArray(),
    inventoryColl.find({ product_id: { $in: productIds } }).toArray(),
  ]);
  const mappingsByProductId = new Map(
    channelMappings.map((mapping) => [mapping.product_id.toString(), mapping])
  );
  const products = productCandidates.filter((product) =>
    shouldAutoPushProductToPlatform(
      product,
      "daraz",
      mappingsByProductId.has(product._id.toString())
    )
  );
  const inventoryByProductId = new Map(
    inventory.map((item) => [item.product_id.toString(), item])
  );
  const companyIdsWithProducts = new Set(
    products.map((product) => product.company_id.toString())
  );
  const credentialsByCiId = new Map();
  await Promise.all(
    activeCis
      .filter(
        (ci) =>
          ci.credentials &&
          companyIdsWithProducts.has(
            (ci.company_id instanceof ObjectId ? ci.company_id : new ObjectId(ci.company_id)).toString()
          )
      )
      .map(async (ci) => {
        try {
          const previousCredentials = decryptStoredCredentials(ci.credentials);
          const credentials = await DarazIntegration.ensureAccessToken(previousCredentials);
          await persistDarazCredentialsIfChanged(companyIntegrationsColl, ci, credentials);
          credentialsByCiId.set(ci._id.toString(), { credentials });
        } catch (error) {
          credentialsByCiId.set(ci._id.toString(), { error });
        }
      })
  );

  let pushed = 0;
  const errors = [];

  await forEachConcurrent(products, MAX_CONCURRENT_PRODUCT_PUSHES, async (p) => {
    const sku = (p.sku || "").trim();
    if (!sku) return;

    const companyOid = p.company_id instanceof ObjectId ? p.company_id : new ObjectId(p.company_id);
    const ci = activeCis.find((c) => {
      const cid = c.company_id instanceof ObjectId ? c.company_id : new ObjectId(c.company_id);
      return cid.equals(companyOid) && c.credentials;
    });
    if (!ci) return;

    try {
      const auth = credentialsByCiId.get(ci._id.toString());
      if (auth?.error) throw auth.error;
      if (!auth?.credentials) throw new Error("Daraz credentials are unavailable.");
      const credentials = auth.credentials;
      const cp = mappingsByProductId.get(p._id.toString()) || {};
      const inv = inventoryByProductId.get(p._id.toString());
      const qty = inv && typeof inv.quantity === "number" ? inv.quantity : 0;

      const darazPush = await withPersistedDarazCredentials(
        companyIntegrationsColl,
        ci,
        credentials,
        () =>
          DarazIntegration.pushProduct(
            credentials,
            {
              ...p,
              quantity: qty,
              inventory_quantity: qty,
              description: p.description,
              images: p.images,
              vendor: p.vendor,
              product_type: p.product_type,
            },
            cp
          )
      );

      await channelProductsColl.updateOne(
        { product_id: p._id, channel_name: "daraz" },
        {
          $set: {
            channel_product_id:
              darazPush.channel_product_id || cp.channel_product_id || p.external_id || null,
            channel_variant_id: darazPush.channel_variant_id || cp.channel_variant_id || null,
            channel_seller_sku: darazPush.channel_seller_sku || cp.channel_seller_sku || sku,
            channel_sku: darazPush.channel_seller_sku || cp.channel_sku || cp.channel_seller_sku || sku,
            channel_variants: [{
              internal_sku: String(p.variants?.[0]?.sku || p.sku || "").trim(),
              channel_sku: darazPush.channel_seller_sku || cp.channel_sku || cp.channel_seller_sku || sku,
              channel_seller_sku: darazPush.channel_seller_sku || cp.channel_seller_sku || sku,
              channel_variant_id: darazPush.channel_variant_id || cp.channel_variant_id || null,
              channel_product_id: darazPush.channel_product_id || cp.channel_product_id || p.external_id || null,
            }],
            updated_at: new Date(),
          },
        },
        { upsert: true }
      );

      if (darazPush.channel_product_id && darazPush.created) {
        await productsColl.updateOne(
          { _id: p._id },
          {
            $set: {
              external_id: darazPush.channel_product_id,
              source: p.source === "shopify" ? "shopify" : "daraz",
              updated_at: new Date(),
            },
          }
        );
      }

      if (p.source !== "daraz") {
        await productsColl.updateOne(
          { _id: p._id },
          { $set: { source: p.source === "shopify" ? p.source : "local", updated_at: new Date() } }
        );
      }
      pushed++;
    } catch (err) {
      errors.push({ product_id: p._id.toString(), error: err.message || String(err) });
    }
  });

  return { pushed, errors };
}

export async function runPushPendingProductsToDarazForAllTenants() {
  const authDb = await getAuthDb();
  const tenants = await authDb.collection("tenants").find({ status: "approved" }).toArray();
  const results = {};
  for (const t of tenants) {
    const name = t.tenant_name;
    try {
      results[name] = await runPushPendingProductsToDarazForTenant(name);
    } catch (err) {
      results[name] = { pushed: 0, errors: [err.message] };
    }
  }
  return results;
}

/**
 * Push pending products to Shopify for all approved tenants (for cron).
 */
export async function runPushPendingProductsForAllTenants() {
  const authDb = await getAuthDb();
  const tenants = await authDb.collection("tenants").find({ status: "approved" }).toArray();
  const results = {};
  for (const t of tenants) {
    const name = t.tenant_name;
    try {
      results[name] = await runPushPendingProductsForTenant(name);
    } catch (err) {
      results[name] = { pushed: 0, errors: [err.message || String(err)] };
    }
  }
  return results;
}
