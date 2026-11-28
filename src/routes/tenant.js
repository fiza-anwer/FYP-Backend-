import express from "express";
import { ObjectId } from "mongodb";
import { authMiddleware, tenantOnly } from "../middleware/auth.js";
import { getAuthDb } from "../db/authDb.js";
import { getTenantDb, tenantDbExists } from "../db/tenantDb.js";
import { decryptStoredCredentials, encryptCredentialTree } from "../db/credentialEncryption.js";
import { createConsignments } from "../services/consignmentService.js";
import { dispatchOrders } from "../services/dispatchService.js";
import {
  ensureInventoryForProduct,
  getInventoryByProductId,
  updateInventoryQuantity,
  decreaseAllocatedForOrderLineItems,
  syncProductInventoryToChannels,
} from "../services/inventoryService.js";
import { runOrderImportForTenant } from "../services/orderImportService.js";
import {
  runProductImportForTenant,
  runPushPendingProductsForTenant,
  runPushPendingProductsToDarazForTenant,
} from "../services/productImportService.js";
import { syncInventoryToChannelsForTenant } from "../services/inventorySyncService.js";
import { ShopifyIntegration } from "../integrations/Shopify.js";
import { DarazIntegration } from "../integrations/Daraz.js";
import { pushProductToDarazForCompany } from "../services/darazProductPush.js";
import { withPersistedDarazCredentials } from "../services/darazCredentialService.js";
import {
  normalizeDarazCredentials,
  mergeDarazCredentials,
  publicDarazCredentials,
  darazAppCredentialsError,
} from "../services/darazAppCredentials.js";
import {
  getStockAlertSummaryForTenant,
  markStockAlertsRead,
} from "../services/stockAlertService.js";
import { getDashboardAnalytics } from "../services/dashboardAnalyticsService.js";
import { uploadProductImage } from "../services/cloudinaryImageService.js";
import {
  generateProductListingFromKeywords,
  getGeminiAiConfig,
  suggestEnglishProductName,
} from "../services/geminiProductService.js";
import {
  formatSentenceCase,
  formatTitleCase,
  normalizeProductText,
  normalizeSku,
} from "../utils/productTextFormatting.js";
import { withShopifyChannelSkus } from "../utils/channelSkus.js";
import {
  normalizeProductIntegrationScope,
  shouldAutoPushProductToPlatform,
  shouldSyncProductToPlatform,
} from "../utils/productIntegrationScope.js";

// async function normalizeDarazCredentials(credentials) {
//   const creds = { ...(credentials || {}) };
//   // Prefer a fresh OAuth code over a stored access_token (reconnect used to keep the expired token).
//   const code = typeof creds.authorization_code === "string" ? creds.authorization_code.trim() : "";
//   if (code) {
//     try {
//       const exchanged = await DarazIntegration.exchangeCode(code);
//       return {
//         ...creds,
//         ...exchanged,
//         authorization_code: "",
//       };
//     } catch (err) {
//       console.error("[Daraz] Token exchange failed:", err.message);
//       throw new Error(
//         "Daraz authorization code expired or invalid. Connect Daraz again in Company Integrations, then Save immediately."
//       );
//     }
//   }
//   if (creds.access_token) return creds;
//   return creds;
// }

/** Normalize string or ObjectId to ObjectId for reliable lookups (handles both DB storage formats). */
function toObjectId(id) {
  if (id == null) return null;
  if (id instanceof ObjectId) return id;
  try {
    return new ObjectId(String(id));
  } catch {
    return null;
  }
}

const router = express.Router();
const syncStatusByTenant = new Map();
router.use(authMiddleware);
router.use(tenantOnly);

function getListPagination(query) {
  if (query.limit === undefined) return null;
  const limit = Number(query.limit);
  const offset = Number(query.offset ?? 0);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100 || !Number.isInteger(offset) || offset < 0) {
    return { error: "Invalid pagination parameters" };
  }
  return { limit, offset };
}

// ---------- Companies (tenant-scoped) ----------
/** Dashboard analytics: hero products, charts, stale inventory strategies */
router.get("/dashboard/analytics", async (req, res) => {
  try {
    const tenantName = req.tenantName;
    const startDateParam = req.query.start_date;
    const endDateParam = req.query.end_date;
    const includeOrders = req.query.include_orders === "true";
    if ((startDateParam && !endDateParam) || (!startDateParam && endDateParam)) {
      return res.status(400).json({ error: "Both start_date and end_date are required" });
    }

    let dateRange = null;
    if (startDateParam && endDateParam) {
      const isDateOnly = (value) => typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value);
      if (!isDateOnly(startDateParam) || !isDateOnly(endDateParam)) {
        return res.status(400).json({ error: "Dates must use YYYY-MM-DD format" });
      }
      const parseDate = (value) => {
        const [year, month, day] = value.split("-").map(Number);
        const date = new Date(Date.UTC(year, month - 1, day));
        return date.toISOString().slice(0, 10) === value ? date : null;
      };
      const startDate = parseDate(startDateParam);
      const endDate = parseDate(endDateParam);
      if (!startDate || !endDate || startDate > endDate) {
        return res.status(400).json({ error: "Invalid date range" });
      }
      endDate.setUTCDate(endDate.getUTCDate() + 1);
      dateRange = { startDate, endDate };
    }

    if (!(await tenantDbExists(tenantName))) {
      return res.json({
        hero_product: null,
        hero_product_month: null,
        top_products: [],
        recent_orders: [],
        orders_by_day: [],
        revenue_by_month: [],
        stale_products: [],
        summary: { total_orders: 0, total_products: 0, orders_last_30_days: 0, revenue_this_month: 0 },
        ...(dateRange ? {
          range_summary: { total_orders: 0, total_revenue: 0, average_order_value: 0 },
          ...(includeOrders ? { orders_in_range: [] } : {}),
        } : {}),
      });
    }
    const tenantDb = await getTenantDb(tenantName);
    const data = await getDashboardAnalytics(tenantDb, { dateRange, includeOrders });
    return res.json(data);
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Failed to load dashboard analytics" });
  }
});

/** List companies */
router.get("/companies", async (req, res) => {
  try {
    const tenantName = req.tenantName;
    if (!(await tenantDbExists(tenantName))) {
      return res.json({ companies: [] });
    }
    const tenantDb = await getTenantDb(tenantName);
    const list = await tenantDb
      .collection("companies")
      .find({})
      .sort({ name: 1 })
      .toArray();
    return res.json({
      companies: list.map((c) => ({
        id: c._id.toString(),
        name: c.name,
        address: {
          address1: c.address1 || c.address?.address1 || "",
          city: c.city || c.address?.city || "",
          postal_code: c.postal_code || c.address?.postal_code || "",
          country_code: (c.country_code || c.address?.country_code || "").substring(0, 2).toUpperCase(),
        },
        created_at: c.created_at,
        updated_at: c.updated_at,
      })),
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Server error" });
  }
});

/** Create company */
router.post("/companies", async (req, res) => {
  try {
    const tenantName = req.tenantName;
    const { name, address1, city, postal_code, country_code } = req.body || {};
    const trimmed = (name || "").trim();
    if (!trimmed) {
      return res.status(400).json({ error: "name is required" });
    }
    const tenantDb = await getTenantDb(tenantName);
    const doc = {
      name: trimmed,
      address1: (address1 || "").trim() || undefined,
      city: (city || "").trim() || undefined,
      postal_code: (postal_code || "").trim() || undefined,
      country_code: (country_code || "").trim().substring(0, 2).toUpperCase() || undefined,
      created_at: new Date(),
      updated_at: new Date(),
    };
    const result = await tenantDb.collection("companies").insertOne(doc);
    const out = { id: result.insertedId.toString(), name: doc.name, address: { address1: doc.address1 || "", city: doc.city || "", postal_code: doc.postal_code || "", country_code: doc.country_code || "" }, created_at: doc.created_at, updated_at: doc.updated_at };
    return res.status(201).json(out);
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Server error" });
  }
});

/** Update company */
router.put("/companies/:id", async (req, res) => {
  try {
    const tenantName = req.tenantName;
    const { id } = req.params;
    const { name, address1, city, postal_code, country_code } = req.body || {};
    const trimmed = (name || "").trim();
    if (!trimmed) {
      return res.status(400).json({ error: "name is required" });
    }
    let oid;
    try {
      oid = new ObjectId(id);
    } catch {
      return res.status(400).json({ error: "Invalid id" });
    }
    const tenantDb = await getTenantDb(tenantName);
    const update = {
      name: trimmed,
      updated_at: new Date(),
      ...(address1 !== undefined && { address1: (address1 || "").trim() || null }),
      ...(city !== undefined && { city: (city || "").trim() || null }),
      ...(postal_code !== undefined && { postal_code: (postal_code || "").trim() || null }),
      ...(country_code !== undefined && { country_code: (country_code || "").trim().substring(0, 2).toUpperCase() || null }),
    };
    const result = await tenantDb.collection("companies").findOneAndUpdate(
      { _id: oid },
      { $set: update },
      { returnDocument: "after" }
    );
    if (!result) {
      return res.status(404).json({ error: "Company not found" });
    }
    return res.json({
      id: result._id.toString(),
      name: result.name,
      address: { address1: result.address1 || "", city: result.city || "", postal_code: result.postal_code || "", country_code: result.country_code || "" },
      created_at: result.created_at,
      updated_at: result.updated_at,
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Server error" });
  }
});

/** Delete company */
router.delete("/companies/:id", async (req, res) => {
  try {
    const tenantName = req.tenantName;
    const { id } = req.params;
    let oid;
    try {
      oid = new ObjectId(id);
    } catch {
      return res.status(400).json({ error: "Invalid id" });
    }
    const tenantDb = await getTenantDb(tenantName);
    const result = await tenantDb.collection("companies").deleteOne({ _id: oid });
    if (result.deletedCount === 0) {
      return res.status(404).json({ error: "Company not found" });
    }
    return res.json({ message: "Deleted" });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Server error" });
  }
});

/** Remove orders and products that belong to deleted companies (orphaned data) */
router.post("/cleanup-orphaned-data", async (req, res) => {
  try {
    const tenantName = req.tenantName;
    if (!(await tenantDbExists(tenantName))) {
      return res.json({ deleted_orders: 0, deleted_products: 0, deleted_consignments: 0, deleted_company_integrations: 0 });
    }
    const tenantDb = await getTenantDb(tenantName);
    const companiesColl = tenantDb.collection("companies");
    const validCompanyIds = await companiesColl.find({}).project({ _id: 1 }).toArray();
    const validIds = new Set(validCompanyIds.map((c) => c._id.toString()));

    const ordersColl = tenantDb.collection("orders");
    const productsColl = tenantDb.collection("products");
    const consignmentsColl = tenantDb.collection("consignments");
    const companyIntegrationsColl = tenantDb.collection("company_integrations");

    const orphanedOrderIds = [];
    const orphanedProductIds = [];
    const orphanedCiIds = [];

    const ordersWithCompany = await ordersColl.find({ company_id: { $nin: [null, ""] } }).project({ company_id: 1 }).toArray();
    for (const o of ordersWithCompany) {
      const cid = o.company_id instanceof ObjectId ? o.company_id.toString() : String(o.company_id || "");
      if (cid && !validIds.has(cid)) orphanedOrderIds.push(o._id);
    }

    const productsWithCompany = await productsColl.find({ company_id: { $nin: [null, ""] } }).project({ company_id: 1 }).toArray();
    for (const p of productsWithCompany) {
      const cid = p.company_id instanceof ObjectId ? p.company_id.toString() : String(p.company_id || "");
      if (cid && !validIds.has(cid)) orphanedProductIds.push(p._id);
    }

    const cis = await companyIntegrationsColl.find({ company_id: { $nin: [null, ""] } }).project({ company_id: 1, _id: 1 }).toArray();
    for (const ci of cis) {
      const cid = ci.company_id instanceof ObjectId ? ci.company_id.toString() : String(ci.company_id || "");
      if (cid && !validIds.has(cid)) orphanedCiIds.push(ci._id);
    }

    let deletedConsignments = 0;
    let deletedOrders = 0;
    let deletedProducts = 0;
    let deletedCi = 0;
    if (orphanedOrderIds.length > 0) {
      const orphanedOrders = await ordersColl.find({ _id: { $in: orphanedOrderIds } }).toArray();
      for (const order of orphanedOrders) {
        if (order.status !== "dispatched" && Array.isArray(order.line_items) && order.line_items.length > 0) {
          await decreaseAllocatedForOrderLineItems(tenantDb, order);
        }
      }
      const consignResult = await consignmentsColl.deleteMany({ order_id: { $in: orphanedOrderIds } });
      deletedConsignments = consignResult.deletedCount;
      const r = await ordersColl.deleteMany({ _id: { $in: orphanedOrderIds } });
      deletedOrders = r.deletedCount;
    }
    if (orphanedProductIds.length > 0) {
      const r = await productsColl.deleteMany({ _id: { $in: orphanedProductIds } });
      deletedProducts = r.deletedCount;
    }
    if (orphanedCiIds.length > 0) {
      const r = await companyIntegrationsColl.deleteMany({ _id: { $in: orphanedCiIds } });
      deletedCi = r.deletedCount;
    }

    // Also remove consignments whose order no longer exists (e.g. from a previous cleanup)
    const existingOrderIds = await ordersColl.find({}).project({ _id: 1 }).toArray();
    const existingOrderIdSet = new Set(existingOrderIds.map((o) => o._id.toString()));
    const allConsignments = await consignmentsColl.find({}).project({ order_id: 1 }).toArray();
    const orphanedConsignmentIds = [];
    for (const c of allConsignments) {
      const oid = c.order_id;
      if (!oid) continue;
      const oidStr = oid instanceof ObjectId ? oid.toString() : String(oid);
      if (!existingOrderIdSet.has(oidStr)) orphanedConsignmentIds.push(c._id);
    }
    if (orphanedConsignmentIds.length > 0) {
      const r = await consignmentsColl.deleteMany({ _id: { $in: orphanedConsignmentIds } });
      deletedConsignments += r.deletedCount;
    }

    return res.json({
      deleted_orders: deletedOrders,
      deleted_products: deletedProducts,
      deleted_consignments: deletedConsignments,
      deleted_company_integrations: deletedCi,
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Server error" });
  }
});

/** Current progress of a manual sync for the current tenant. */
router.get("/sync/status", (req, res) => {
  const status = syncStatusByTenant.get(req.tenantName);
  if (!status || (!status.running && Date.now() - status.updated_at > 10 * 60 * 1000)) {
    syncStatusByTenant.delete(req.tenantName);
    return res.json({ status: null });
  }
  return res.json({ status });
});

/** Manually sync products, orders, and inventory for the current tenant */
router.post("/sync", async (req, res) => {
  const tenantName = req.tenantName;
  const existingStatus = syncStatusByTenant.get(tenantName);
  if (existingStatus?.running) {
    return res.status(409).json({ error: "A sync is already running for this tenant" });
  }

  const syncStatus = {
    running: true,
    phase: "Starting sync",
    progress: 2,
    started_at: Date.now(),
    updated_at: Date.now(),
    products_pushed: 0,
    products_pushed_daraz: 0,
    products_fetched: 0,
    products_imported: 0,
    products_updated: 0,
    orders_fetched: 0,
    orders_imported: 0,
    orders_updated: 0,
    inventory_synced: 0,
    errors: [],
  };
  const updateSyncStatus = (updates) => {
    Object.assign(syncStatus, updates, { updated_at: Date.now() });
    syncStatusByTenant.set(tenantName, syncStatus);
  };
  syncStatusByTenant.set(tenantName, syncStatus);

  try {
    const result = {
      products_imported: 0,
      products_updated: 0,
      products_fetched: 0,
      products_pushed: 0,
      products_pushed_daraz: 0,
      orders_imported: 0,
      orders_updated: 0,
      orders_fetched: 0,
      inventory_synced: 0,
      errors: [],
    };
    updateSyncStatus({ phase: "Publishing pending products to Shopify", progress: 8 });
    const pushRes = await runPushPendingProductsForTenant(tenantName);
    result.products_pushed = pushRes.pushed || 0;
    updateSyncStatus({ products_pushed: result.products_pushed });
    if (Array.isArray(pushRes.errors) && pushRes.errors.length) {
      result.errors.push(
        ...pushRes.errors.map((e) => ({ scope: "products_push_shopify", error: e.error || String(e) }))
      );
    }
    updateSyncStatus({ phase: "Publishing pending products to Daraz", progress: 22 });
    const pushDarazRes = await runPushPendingProductsToDarazForTenant(tenantName);
    result.products_pushed_daraz = pushDarazRes.pushed || 0;
    updateSyncStatus({ products_pushed_daraz: result.products_pushed_daraz });
    if (Array.isArray(pushDarazRes.errors) && pushDarazRes.errors.length) {
      result.errors.push(
        ...pushDarazRes.errors.map((e) => ({ scope: "products_push_daraz", error: e.error || String(e) }))
      );
    }
    // Products import from channel
    updateSyncStatus({ phase: "Importing products from connected stores", progress: 40 });
    const prodRes = await runProductImportForTenant(tenantName);
    result.products_imported = prodRes.imported || 0;
    result.products_updated = prodRes.updated || 0;
    result.products_fetched = prodRes.fetched || 0;
    updateSyncStatus({
      products_fetched: result.products_fetched,
      products_imported: result.products_imported,
      products_updated: result.products_updated,
    });
    if (Array.isArray(prodRes.errors) && prodRes.errors.length) {
      result.errors.push(
        ...prodRes.errors.map((e) => ({ scope: "products", error: e.error || String(e) }))
      );
    }
    // Orders
    updateSyncStatus({ phase: "Importing orders from connected stores", progress: 60 });
    const orderRes = await runOrderImportForTenant(tenantName);
    result.orders_imported = orderRes.imported || 0;
    result.orders_updated = orderRes.updated || 0;
    result.orders_fetched = orderRes.fetched || 0;
    updateSyncStatus({
      orders_fetched: result.orders_fetched,
      orders_imported: result.orders_imported,
      orders_updated: result.orders_updated,
    });
    if (Array.isArray(orderRes.errors) && orderRes.errors.length) {
      result.errors.push(
        ...orderRes.errors.map((e) => ({ scope: "orders", error: e.error || String(e) }))
      );
    }
    // Inventory sync to channels
    updateSyncStatus({ phase: "Updating inventory in connected stores", progress: 82 });
    const invRes = await syncInventoryToChannelsForTenant(tenantName);
    result.inventory_synced = invRes.synced || 0;
    updateSyncStatus({ inventory_synced: result.inventory_synced });
    if (Array.isArray(invRes.errors) && invRes.errors.length) {
      result.errors.push(
        ...invRes.errors.map((e) => ({ scope: "inventory", error: e.error || String(e) }))
      );
    }
    updateSyncStatus({
      running: false,
      phase: "Sync completed",
      progress: 100,
      errors: result.errors,
    });
    return res.json(result);
  } catch (err) {
    updateSyncStatus({
      running: false,
      phase: "Sync failed",
      progress: 100,
      errors: [{ scope: "sync", error: err?.message || "Sync failed" }],
    });
    console.error("Manual sync error:", err);
    return res.status(500).json({ error: "Sync failed" });
  }
});

/** List integration types (for dropdown) - from auth DB */
router.get("/integrations", async (req, res) => {
  try {
    const authDb = await getAuthDb();
    const list = await authDb
      .collection("integrations")
      .find({})
      .project({ _id: 1, name: 1, slug: 1, credentials_schema: 1 })
      .toArray();
    return res.json({
      integrations: list.map((i) => ({
        id: i._id.toString(),
        name: i.name,
        slug: i.slug,
        credentials_schema: i.credentials_schema || [],
      })),
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Server error" });
  }
});

/** Normalize features array for company integrations (orders/products/inventory). */
function normalizeIntegrationFeatures(features) {
  const allowed = new Set(["orders", "products", "inventory"]);
  if (!Array.isArray(features)) {
    // Default: all enabled for backward compatibility
    return ["orders", "products", "inventory"];
  }
  const out = [];
  for (const f of features) {
    const key = typeof f === "string" ? f.toLowerCase() : "";
    if (allowed.has(key) && !out.includes(key)) out.push(key);
  }
  return out.length > 0 ? out : ["orders", "products", "inventory"];
}

/** List company integrations - from tenant DB */
router.get("/company-integrations", async (req, res) => {
  try {
    const tenantName = req.tenantName;
    if (!(await tenantDbExists(tenantName))) {
      return res.json({ company_integrations: [] });
    }
    const tenantDb = await getTenantDb(tenantName);
    const authDb = await getAuthDb();
    const integrationsColl = authDb.collection("integrations");
    const companiesColl = tenantDb.collection("companies");
    const list = await tenantDb
      .collection("company_integrations")
      .find({})
      .sort({ created_at: -1 })
      .toArray();
    const withIntegration = await Promise.all(
      list.map(async (ci) => {
        const integration = await integrationsColl.findOne({ _id: new ObjectId(ci.integration_id) });
        let company_name = null;
        if (ci.company_id) {
          const company = await companiesColl.findOne({ _id: new ObjectId(ci.company_id) });
          company_name = company?.name || null;
        }
        const features = normalizeIntegrationFeatures(ci.features);
        return {
          id: ci._id.toString(),
          company_id: ci.company_id || null,
          company_name: company_name || null,
          integration_id: ci.integration_id,
          integration_name: integration?.name || "Unknown",
          // integration_slug: integration?.slug || "",
          // credentials: decryptStoredCredentials(ci.credentials || {}),
          integration_slug: integration?.slug || "",
          credentials:
            (integration?.slug || "").toLowerCase() === "daraz"
              ? publicDarazCredentials(decryptStoredCredentials(ci.credentials || {}))
              : decryptStoredCredentials(ci.credentials || {}),
          status: ci.status === 1 ? 1 : 0,
          features,
          created_at: ci.created_at,
          updated_at: ci.updated_at,
        };
      })
    );
    return res.json({ company_integrations: withIntegration });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Server error" });
  }
});

/** Create company integration */
router.post("/company-integrations", async (req, res) => {
  try {
    const tenantName = req.tenantName;
    const { company_id, integration_id, credentials, status, features } = req.body || {};
    if (!integration_id) {
      return res.status(400).json({ error: "integration_id is required" });
    }
    if (!company_id) {
      return res.status(400).json({ error: "company_id is required" });
    }
    const authDb = await getAuthDb();
    const integration = await authDb.collection("integrations").findOne({ _id: new ObjectId(integration_id) });
    if (!integration) {
      return res.status(400).json({ error: "Integration not found" });
    }
    const tenantDb = await getTenantDb(tenantName);
    const company = await tenantDb.collection("companies").findOne({ _id: new ObjectId(company_id) });
    if (!company) {
      return res.status(400).json({ error: "Company not found" });
    }
    const companyIntegrations = tenantDb.collection("company_integrations");
    const normalizedFeatures = normalizeIntegrationFeatures(features);
    const slug = (integration.slug || "shopify").toLowerCase();
        let creds = credentials || {};
    if (slug === "daraz") {
      creds = await normalizeDarazCredentials(creds);
      const appError = darazAppCredentialsError(creds);
      if (appError) return res.status(400).json({ error: appError });
    }
    const doc = {
      company_id,
      integration_id,
      credentials: encryptCredentialTree(creds),
      status: status === 1 ? 1 : 0,
      features: normalizedFeatures,
      created_at: new Date(),
      updated_at: new Date(),
    };
    const result = await companyIntegrations.insertOne(doc);
    const ordersColl = tenantDb.collection("orders");
    const backfill = await ordersColl.updateMany(
      {
        $or: [{ company_id: null }, { company_id: { $exists: false } }],
        source: slug,
      },
      { $set: { company_id: new ObjectId(company_id), updated_at: new Date() } }
    );
    if (backfill.modifiedCount > 0) {
      console.log(`Company integration created: backfilled company_id for ${backfill.modifiedCount} orders (source=${slug})`);
    }
    const featuresList = normalizedFeatures;
    const hasProducts = featuresList.includes("products");
    if (slug === "daraz" && doc.status === 1 && hasProducts) {
      runProductImportForTenant(tenantName).catch((err) =>
        console.error("[Daraz] Product import after connect failed:", err.message)
      );
    }
    return res.status(201).json({
      id: result.insertedId.toString(),
      company_id,
      company_name: company.name,
      integration_id,
      integration_name: integration.name,
      integration_slug: integration.slug,
      credentials: slug === "daraz" ? publicDarazCredentials(creds) : creds,
      status: doc.status,
      features: normalizedFeatures,
      created_at: doc.created_at,
      updated_at: doc.updated_at,
      orders_linked: backfill.modifiedCount,
    });
  } catch (err) {
    console.error("[company-integrations POST]", err);
    const msg = err?.message || "Server error";
    return res.status(500).json({
      error: /Daraz|authorization|token|credential/i.test(msg) ? msg : "Server error",
    });
  }
});

/** Update company integration */
router.put("/company-integrations/:id", async (req, res) => {
  try {
    const tenantName = req.tenantName;
    const { id } = req.params;
    const { company_id, credentials, status, features } = req.body || {};
    let oid;
    try {
      oid = new ObjectId(id);
    } catch {
      return res.status(400).json({ error: "Invalid id" });
    }
    const tenantDb = await getTenantDb(tenantName);
    const companyIntegrations = tenantDb.collection("company_integrations");
    const update = { updated_at: new Date() };
    if (company_id !== undefined) {
      if (!company_id) {
        update.company_id = null;
      } else {
        const company = await tenantDb.collection("companies").findOne({ _id: new ObjectId(company_id) });
        if (!company) return res.status(400).json({ error: "Company not found" });
        update.company_id = company_id;
      }
    }
    if (credentials !== undefined) {
      let creds = credentials;
      const authDbPre = await getAuthDb();
      const existingCi = await companyIntegrations.findOne({ _id: oid });
      if (existingCi) {
        const intPre = await authDbPre.collection("integrations").findOne({
          _id: new ObjectId(existingCi.integration_id),
        });
        if ((intPre?.slug || "").toLowerCase() === "daraz") {
          // The UI never receives app_secret/tokens, so blank values must keep the stored ones.
          creds = mergeDarazCredentials(decryptStoredCredentials(existingCi.credentials || {}), creds);
          creds = await normalizeDarazCredentials(creds);
        }
      }
      update.credentials = encryptCredentialTree(creds);
    }
    if (status !== undefined) update.status = status === 1 ? 1 : 0;
    if (features !== undefined) update.features = normalizeIntegrationFeatures(features);
    const result = await companyIntegrations.findOneAndUpdate(
      { _id: oid },
      { $set: update },
      { returnDocument: "after" }
    );
    if (!result) {
      return res.status(404).json({ error: "Company integration not found" });
    }
    const authDb = await getAuthDb();
    const integration = await authDb.collection("integrations").findOne({ _id: new ObjectId(result.integration_id) });
    let company_name = null;
    if (result.company_id) {
      const company = await tenantDb.collection("companies").findOne({ _id: new ObjectId(result.company_id) });
      company_name = company?.name || null;
    }
    const featuresOut = normalizeIntegrationFeatures(result.features);
    return res.json({
      id: result._id.toString(),
      company_id: result.company_id || null,
      company_name,
      integration_id: result.integration_id,
      integration_name: integration?.name || "Unknown",
            integration_slug: integration?.slug || "",
      credentials:
        (integration?.slug || "").toLowerCase() === "daraz"
          ? publicDarazCredentials(decryptStoredCredentials(result.credentials || {}))
          : decryptStoredCredentials(result.credentials || {}),
      status: result.status,
      features: featuresOut,
      created_at: result.created_at,
      updated_at: result.updated_at,
    });
  } catch (err) {
    console.error("[company-integrations PUT]", err);
    const msg = err?.message || "Server error";
    return res.status(500).json({
      error: /Daraz|authorization|token|credential/i.test(msg) ? msg : "Server error",
    });
  }
});

/** Delete company integration */
router.delete("/company-integrations/:id", async (req, res) => {
  try {
    const tenantName = req.tenantName;
    const { id } = req.params;
    let oid;
    try {
      oid = new ObjectId(id);
    } catch {
      return res.status(400).json({ error: "Invalid id" });
    }
    const tenantDb = await getTenantDb(tenantName);
    const result = await tenantDb.collection("company_integrations").deleteOne({ _id: oid });
    if (result.deletedCount === 0) {
      return res.status(404).json({ error: "Company integration not found" });
    }
    return res.json({ message: "Deleted" });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Server error" });
  }
});

/** List orders - optional ?company_id= & ?sort= & ?search= */
router.get("/orders", async (req, res) => {
  try {
    const tenantName = req.tenantName;
    const companyId = req.query.company_id;
    const search = typeof req.query.search === "string" ? req.query.search.trim() : "";
    const sortParam = typeof req.query.sort === "string" ? req.query.sort.trim().toLowerCase() : "newest";
    const pagination = getListPagination(req.query);
    if (pagination?.error) return res.status(400).json({ error: pagination.error });
    if (!(await tenantDbExists(tenantName))) {
      return res.json({ orders: [], ...(pagination ? { has_more: false } : {}) });
    }
    const tenantDb = await getTenantDb(tenantName);
    const companiesColl = tenantDb.collection("companies");
    const filter = {};
    if (companyId) {
      try {
        const companyOid = new ObjectId(companyId);
        filter.company_id = { $in: [companyOid, companyId] };
      } catch {
        return res.status(400).json({ error: "Invalid company_id" });
      }
    }
    if (typeof req.query.order_ids === "string" && req.query.order_ids.trim()) {
      const orderIds = req.query.order_ids.split(",").filter(Boolean);
      if (orderIds.length > 100 || orderIds.some((id) => !ObjectId.isValid(id))) {
        return res.status(400).json({ error: "Invalid order_ids" });
      }
      filter._id = { $in: orderIds.map((id) => new ObjectId(id)) };
    }
    if (search) {
      const re = new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
      const or = [
        { email: re },
        { external_id: re },
        { order_number: re },
        { "raw.name": re },
        { "raw.email": re },
      ];
      if (/^\d+$/.test(search)) {
        or.push({ order_number: Number(search) });
      }
      filter.$or = or;
    }
    const sortOrder = sortParam === "oldest" ? { created_at: 1 } : { created_at: -1 };
    const limit = pagination ? pagination.limit : search ? 50 : 500;
    const cursor = tenantDb
      .collection("orders")
      .find(filter)
      .sort(sortOrder)
      .skip(pagination?.offset ?? 0)
      .limit(pagination ? limit + 1 : limit);
    const fetchedOrders = await cursor.toArray();
    const hasMore = !!pagination && fetchedOrders.length > limit;
    const orders = pagination ? fetchedOrders.slice(0, limit) : fetchedOrders;
    const list = await Promise.all(
      orders.map(async (o) => {
        let company_name = null;
        if (o.company_id) {
          const company = await companiesColl.findOne({ _id: o.company_id });
          company_name = company?.name || null;
        }
        const ship = o.shipping_address || o.raw?.shipping_address || o.raw?.shippingAddress || {};
        const address = {
          address1: ship.address1 || ship.address_1 || "",
          city: ship.city || "",
          postal_code: ship.postal_code || ship.zip || ship.postal_code_zip || "",
          country_code: (ship.country_code || ship.country || "").substring(0, 2).toUpperCase() || "",
          name: ship.name || [ship.first_name, ship.last_name].filter(Boolean).join(" ") || "",
          first_name: ship.first_name || "",
          last_name: ship.last_name || "",
          phone: ship.phone || "",
        };
        return {
          id: o._id.toString(),
          company_id: o.company_id ? o.company_id.toString() : null,
          company_name,
          status: o.status || "imported",
          external_id: o.external_id,
          order_number: o.order_number,
          email: o.email,
          total: o.total,
          financial_status: o.financial_status,
          fulfillment_status: o.fulfillment_status,
          source: o.source,
          created_at: o.created_at,
          address,
        };
      })
    );
    return res.json({ orders: list, ...(pagination ? { has_more: hasMore } : {}) });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Server error" });
  }
});

// ---------- Products ----------

const PRODUCT_STATUSES = ["active", "draft", "archived"];

async function getDarazProductMetadataContext(tenantDb, companyId) {
  const companyOid = toObjectId(companyId);
  if (!companyOid) return { error: "A valid company_id is required.", status: 400 };

  const company = await tenantDb.collection("companies").findOne({ _id: companyOid });
  if (!company) return { error: "Company not found.", status: 404 };

  const authDb = await getAuthDb();
  const darazIntegration = await authDb.collection("integrations").findOne({ slug: "daraz" });
  if (!darazIntegration) {
    return { error: "Daraz integration is not configured on this server.", status: 503 };
  }

  const companyIntegrations = tenantDb.collection("company_integrations");
  const companyIntegration = await companyIntegrations.findOne({
    company_id: { $in: [companyOid, companyOid.toString()] },
    integration_id: { $in: [darazIntegration._id, darazIntegration._id.toString()] },
    status: 1,
    $or: [
      { features: { $exists: false } },
      { features: "products" },
      { features: { $in: ["products"] } },
    ],
  });
  if (!companyIntegration?.credentials) {
    return {
      error: "Connect Daraz for this company and enable the Products feature to load categories.",
      status: 400,
    };
  }

  return { companyIntegrations, companyIntegration };
}

function publicDarazCategoryAttributes(attributes) {
  return attributes
    .filter((attribute) => attribute?.name)
    .map((attribute) => ({
      name: String(attribute.name),
      label: String(
        attribute.label ||
          attribute.en_name ||
          attribute.name_en ||
          attribute.name ||
          ""
      ),
      en_name: attribute.en_name != null ? String(attribute.en_name) : undefined,
      id: attribute.id != null ? String(attribute.id) : undefined,
      input_type: attribute.input_type != null ? String(attribute.input_type) : undefined,
      attribute_type:
        attribute.attribute_type != null ? String(attribute.attribute_type) : undefined,
      is_mandatory: attribute.is_mandatory,
      is_sale_prop: attribute.is_sale_prop,
      options: Array.isArray(attribute.options)
        ? (() => {
            const seenValues = new Set();
            return attribute.options
              .map((option) => {
                const name = String(option?.name || option?.en_name || option?.value || "").trim();
                if (!name) return null;
                const normalizedOption = {
                  name,
                  label: String(option?.en_name || option?.name || option?.value || name).trim(),
                  value: String(option?.value ?? option?.name ?? option?.en_name ?? name).trim(),
                };
                if (seenValues.has(normalizedOption.value)) return null;
                seenValues.add(normalizedOption.value);
                return normalizedOption;
              })
              .filter(Boolean);
          })()
        : [],
    }));
}

function normalizeDarazCategoryId(value) {
  if (value == null || String(value).trim() === "") return null;
  const categoryId = String(value).trim();
  if (!/^\d{1,20}$/.test(categoryId)) {
    throw new Error("Daraz category ID must be a numeric category from the connected account.");
  }
  return categoryId;
}

function normalizeDarazAttributes(value) {
  if (value == null) return {};
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Daraz attributes must be an object.");
  }
  const attributes = {};
  for (const [name, rawValue] of Object.entries(value)) {
    if (!/^[A-Za-z0-9_-]{1,80}$/.test(name)) {
      throw new Error("Daraz attribute name is invalid.");
    }
    if (typeof rawValue !== "string" && typeof rawValue !== "number") {
      throw new Error(`Daraz attribute "${name}" must be text.`);
    }
    const text = String(rawValue).trim();
    if (text.length > 5000) {
      throw new Error(`Daraz attribute "${name}" is too long.`);
    }
    if (text) attributes[name] = text;
  }
  return attributes;
}

router.get("/products/daraz/categories", async (req, res) => {
  try {
    if (!(await tenantDbExists(req.tenantName))) {
      return res.status(400).json({ error: "Tenant has no data." });
    }
    const tenantDb = await getTenantDb(req.tenantName);
    const context = await getDarazProductMetadataContext(tenantDb, req.query.company_id);
    if (context.error) return res.status(context.status).json({ error: context.error });

    const storedCredentials = decryptStoredCredentials(context.companyIntegration.credentials);
    const credentials = await DarazIntegration.ensureAccessToken(storedCredentials);
    const categories = await withPersistedDarazCredentials(
      context.companyIntegrations,
      context.companyIntegration,
      credentials,
      () => DarazIntegration.getCategories(credentials)
    );
    return res.json({ categories });
  } catch (err) {
    console.error("[Daraz] Product categories failed:", err.message);
    return res.status(502).json({ error: err.message || "Failed to load Daraz categories." });
  }
});

router.get("/products/daraz/categories/:categoryId/attributes", async (req, res) => {
  try {
    if (!(await tenantDbExists(req.tenantName))) {
      return res.status(400).json({ error: "Tenant has no data." });
    }
    const tenantDb = await getTenantDb(req.tenantName);
    const context = await getDarazProductMetadataContext(tenantDb, req.query.company_id);
    if (context.error) return res.status(context.status).json({ error: context.error });

    const storedCredentials = decryptStoredCredentials(context.companyIntegration.credentials);
    const credentials = await DarazIntegration.ensureAccessToken(storedCredentials);
    const attributes = await withPersistedDarazCredentials(
      context.companyIntegrations,
      context.companyIntegration,
      credentials,
      () => DarazIntegration.getCategoryAttributes(credentials, req.params.categoryId)
    );
    return res.json({ attributes: publicDarazCategoryAttributes(attributes) });
  } catch (err) {
    console.error("[Daraz] Product category attributes failed:", err.message);
    const status = /category ID/i.test(err.message || "") ? 400 : 502;
    return res.status(status).json({
      error: err.message || "Failed to load Daraz category attributes.",
    });
  }
});

function parseProductPrice(val) {
  if (val === undefined || val === null || val === "") return null;
  const n = Number(val);
  return Number.isNaN(n) ? null : n;
}
function isChannelProductSynced(cp) {
  return !!(cp && (cp.channel_variant_id || cp.channel_product_id));
}

/**
 * Create listing on Shopify for a UniSell product that is not yet mapped.
 * Keeps existing Daraz source/external_id when already linked to Daraz.
 */
async function pushProductToShopifyForCompany(tenantDb, product, productId) {
  if (!product?.company_id) {
    return { warning: "No company on product — assign a company with Shopify connected." };
  }
  const authDb = await getAuthDb();
  const shopifyIntegration = await authDb.collection("integrations").findOne({ slug: "shopify" });
  if (!shopifyIntegration) {
    return { warning: "Shopify integration is not configured on this server." };
  }
  const companyOid =
    product.company_id instanceof ObjectId ? product.company_id : new ObjectId(product.company_id);
  const ci = await tenantDb.collection("company_integrations").findOne({
    company_id: { $in: [companyOid, companyOid.toString()] },
    integration_id: { $in: [shopifyIntegration._id, shopifyIntegration._id.toString()] },
    status: 1,
    $or: [{ features: { $exists: false } }, { features: "products" }],
  });
  if (!ci?.credentials) {
    return {
      warning:
        "Shopify is not connected for this company. Open Setup → Company Integrations and connect Shopify.",
    };
  }
  const productTypeTrimmed = product.product_type != null ? String(product.product_type).trim() : "";
  if (!productTypeTrimmed) {
    return {
      warning:
        "Category is required to push to Shopify (e.g. Jewellery, T-Shirts, Mobile Accessories).",
    };
  }

  const pid = productId instanceof ObjectId ? productId : new ObjectId(productId);
  const shopifyProduct = withShopifyChannelSkus({
    title: product.title,
    description: product.description,
    product_type: product.product_type,
    status: product.status,
    handle: product.handle,
    sku: product.sku,
    price: product.price,
    price_old: product.price_old,
    page_title: product.page_title,
    tags: product.tags,
    vendor: product.vendor,
    images: product.images,
    sizes: product.sizes,
    variants: product.variants,
  }, pid);
  const pushResult = await ShopifyIntegration.createProduct(ci.credentials, shopifyProduct);
  if (!pushResult?.external_id) {
    return { warning: "Shopify did not return a product id." };
  }

  const productsColl = tenantDb.collection("products");
  const cpColl = tenantDb.collection("channel_products");
  const darazCp = await cpColl.findOne({ product_id: pid, channel_name: "daraz" });
  const keepDarazSource = isChannelProductSynced(darazCp) || product.source === "daraz";

  const productSet = {
    status: "active",
    updated_at: new Date(),
  };
  // Don't overwrite Daraz identity when this product already lives on Daraz.
  if (!keepDarazSource) {
    productSet.external_id = pushResult.external_id;
    productSet.source = "shopify";
  }

  await productsColl.updateOne({ _id: pid }, { $set: productSet });
  await cpColl.updateOne(
    { product_id: pid, channel_name: "shopify" },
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

  return {
    shopifyPush: pushResult,
    categoryWarning: pushResult.categoryWarning || null,
  };
}

async function updateShopifyProductForCompany(tenantDb, product, channelMapping) {
  if (!product?.company_id) {
    return { warning: "No company on product — assign a company with Shopify connected." };
  }
  const channelProductId = channelMapping?.channel_product_id;
  if (!channelProductId) {
    return { warning: "Shopify product mapping is missing its product id." };
  }
  const authDb = await getAuthDb();
  const shopifyIntegration = await authDb.collection("integrations").findOne({ slug: "shopify" });
  if (!shopifyIntegration) {
    return { warning: "Shopify integration is not configured on this server." };
  }
  const companyOid = toObjectId(product.company_id);
  if (!companyOid) return { warning: "Product has no valid company for Shopify sync." };
  const companyKey = companyOid.toString();
  const ci = await tenantDb.collection("company_integrations").findOne({
    company_id: { $in: [companyOid, companyKey] },
    integration_id: { $in: [shopifyIntegration._id, shopifyIntegration._id.toString()] },
    status: 1,
    $or: [{ features: { $exists: false } }, { features: "products" }],
  });
  if (!ci?.credentials) {
    return {
      warning:
        "Shopify is not connected for this company. Open Setup → Company Integrations and connect Shopify.",
    };
  }

  const updateResult = await ShopifyIntegration.updateProduct(
    ci.credentials,
    channelProductId,
    product,
    channelMapping
  );
  return { categoryWarning: updateResult.categoryWarning || null };
}

function channelProductsLookupMap(cpDocs) {
  const map = new Map();
  for (const c of cpDocs) {
    map.set(`${c.product_id.toString()}:${c.channel_name}`, c);
  }
  return map;
}

function normalizeProductStatus(s) {
  if (!s || typeof s !== "string") return "active";
  const t = String(s).trim().toLowerCase();
  if (PRODUCT_STATUSES.includes(t)) return t;
  if (t === "published" || t === "scheduled" || t === "hidden") {
    return t === "published" ? "active" : t === "scheduled" ? "draft" : "archived";
  }
  return "active";
}

/** List products - optional ?company_id= & ?search= & ?product_type= & ?sort= */
router.get("/products", async (req, res) => {
  try {
    const tenantName = req.tenantName;
    const companyId = req.query.company_id;
    const search = typeof req.query.search === "string" ? req.query.search.trim() : "";
    const productType = typeof req.query.product_type === "string" ? req.query.product_type.trim() : "";
    const sortParam = typeof req.query.sort === "string" ? req.query.sort.trim().toLowerCase() : "newest";
    const pagination = getListPagination(req.query);
    if (pagination?.error) return res.status(400).json({ error: pagination.error });
    if (!(await tenantDbExists(tenantName))) {
      return res.json({ products: [], ...(pagination ? { has_more: false } : {}) });
    }
    const tenantDb = await getTenantDb(tenantName);
    const companiesColl = tenantDb.collection("companies");
    const filter = {};
    if (companyId) {
      try {
        const companyOid = new ObjectId(companyId);
        filter.company_id = { $in: [companyOid, companyId] };
      } catch {
        return res.status(400).json({ error: "Invalid company_id" });
      }
    }
    if (search) {
      const re = new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
      filter.$or = [
        { title: re },
        { sku: re },
        { product_type: re },
        { "variants.sku": re },
        { "variants.option1": re },
        { "variants.title": re },
      ];
    }
    if (productType) {
      const escaped = productType.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      filter.product_type = new RegExp(`^\\s*${escaped}\\s*$`, "i");
    }
    const sortOpts = {
      newest: { created_at: -1 },
      oldest: { created_at: 1 },
      name_asc: { title: 1 },
      name_desc: { title: -1 },
      price_asc: { price: 1 },
      price_desc: { price: -1 },
    };
    const sortOrder = { ...(sortOpts[sortParam] || sortOpts.newest), _id: -1 };
    const cursor = tenantDb
      .collection("products")
      .find(filter)
      .sort(sortOrder)
      .skip(pagination?.offset ?? 0)
      .limit(pagination ? pagination.limit + 1 : 500);
    const fetchedProducts = await cursor.toArray();
    const hasMore = !!pagination && fetchedProducts.length > pagination.limit;
    const products = pagination ? fetchedProducts.slice(0, pagination.limit) : fetchedProducts;
    const inventoryColl = tenantDb.collection("inventory");
    const channelProductsColl = tenantDb.collection("channel_products");
    const productIds = products.map((p) => p._id);
    const inventoryProductIds = productIds.flatMap((id) => [id, id.toString()]);
    const [inventoryDocs, channelProductDocs] = await Promise.all([
      inventoryColl.find({ product_id: { $in: inventoryProductIds } }).toArray(),
      channelProductsColl
        .find({ product_id: { $in: productIds }, channel_name: { $in: ["shopify", "daraz"] } })
        .toArray(),
    ]);
    const invByProduct = new Map(inventoryDocs.map((i) => [i.product_id.toString(), i]));
    const cpByProduct = channelProductsLookupMap(channelProductDocs);
    const companyIds = [
      ...new Map(
        products.flatMap((product) => {
          const companyId = toObjectId(product.company_id);
          return companyId ? [[companyId.toString(), companyId]] : [];
        })
      ).values(),
    ];
    const companies = companyIds.length
      ? await companiesColl.find({ _id: { $in: companyIds } }).project({ name: 1 }).toArray()
      : [];
    const companyNameById = new Map(companies.map((company) => [company._id.toString(), company.name || null]));
    const list = products.map((p) => {
      const pid = p._id.toString();
      const inv = invByProduct.get(pid);
      const shopify_synced = isChannelProductSynced(cpByProduct.get(`${pid}:shopify`));
      const daraz_synced = isChannelProductSynced(cpByProduct.get(`${pid}:daraz`));
      const quantity = inv && typeof inv.quantity === "number" ? inv.quantity : 0;
      const allocated = inv && typeof inv.allocated === "number" ? inv.allocated : 0;
      return {
        id: p._id.toString(),
        company_id: p.company_id ? p.company_id.toString() : null,
        company_name: p.company_id ? companyNameById.get(p.company_id.toString()) || null : null,
        external_id: p.external_id || null,
        title: p.title || "",
        sku: p.sku || "",
        product_type: p.product_type || "",
        daraz_category_id: p.daraz_category_id || null,
        daraz_attributes: p.daraz_attributes || {},
        status: normalizeProductStatus(p.status),
        price: p.price,
        price_old: p.price_old,
        source: p.source,
        quantity,
        allocated,
        shopify_synced,
        daraz_synced,
        page_title: p.page_title || undefined,
        meta_description: p.meta_description || undefined,
        handle: p.handle || undefined,
        description: p.description || undefined,
        images: Array.isArray(p.images) ? p.images : undefined,
        tags: Array.isArray(p.tags) ? p.tags : undefined,
        vendor: p.vendor || undefined,
        integration_scope:
          p.integration_scope || normalizeProductIntegrationScope(undefined, p.integration_slugs),
        integration_slugs: Array.isArray(p.integration_slugs) ? p.integration_slugs : [],
        variants: Array.isArray(p.variants) ? p.variants : [],
        variant_count: typeof p.variant_count === "number" ? p.variant_count : Array.isArray(p.variants) ? p.variants.length : 0,
        created_at: p.created_at,
        updated_at: p.updated_at,
      };
    });
    return res.json({ products: list, ...(pagination ? { has_more: hasMore } : {}) });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Server error" });
  }
});

/** Standardize saved product text and update linked Shopify listings where possible. */
router.post("/products/standardize-text", async (req, res) => {
  try {
    const tenantName = req.tenantName;
    if (!(await tenantDbExists(tenantName))) {
      return res.status(400).json({ error: "Tenant has no data" });
    }

    const tenantDb = await getTenantDb(tenantName);
    const productsColl = tenantDb.collection("products");
    const channelProductsColl = tenantDb.collection("channel_products");
    const companyIntegrationsColl = tenantDb.collection("company_integrations");
    const authDb = await getAuthDb();
    const shopifyIntegration = await authDb.collection("integrations").findOne({ slug: "shopify" });
    const companyIntegrationCache = new Map();
    const result = {
      scanned: 0,
      updated: 0,
      update_failed: 0,
      shopify_updated: 0,
      shopify_failed: 0,
      daraz_manual_update_required: 0,
      errors: [],
    };

    for await (const product of productsColl.find({})) {
      result.scanned += 1;
      const normalized = normalizeProductText(product);
      const changed =
        normalized.title !== product.title ||
        normalized.product_type !== product.product_type ||
        (product.sku != null && normalized.sku !== product.sku) ||
        JSON.stringify(normalized.variants) !== JSON.stringify(product.variants);
      if (!changed) continue;

      try {
        const writeFilter =
          product.updated_at !== undefined
            ? { _id: product._id, updated_at: product.updated_at }
            : { _id: product._id, updated_at: { $exists: false } };
        const writeResult = await productsColl.updateOne(writeFilter, {
          $set: { ...normalized, updated_at: new Date() },
        });
        if (writeResult.matchedCount === 0) {
          result.update_failed += 1;
          if (result.errors.length < 50) {
            result.errors.push({
              product_id: product._id.toString(),
              channel: "database",
              message: "Product changed during standardization; run standardization again.",
            });
          }
          continue;
        }
      } catch (err) {
        result.update_failed += 1;
        if (result.errors.length < 50) {
          result.errors.push({
            product_id: product._id.toString(),
            channel: "database",
            message: err.message || "Product text could not be saved.",
          });
        }
        continue;
      }
      result.updated += 1;

      const productId = product._id;
      const [shopifyMapping, darazMapping] = await Promise.all([
        channelProductsColl.findOne({
          product_id: { $in: [productId, productId.toString()] },
          channel_name: "shopify",
        }),
        channelProductsColl.findOne({
          product_id: { $in: [productId, productId.toString()] },
          channel_name: "daraz",
        }),
      ]);

      if (isChannelProductSynced(shopifyMapping)) {
        try {
          if (!shopifyIntegration) throw new Error("Shopify integration is not configured.");
          const companyId = toObjectId(product.company_id);
          if (!companyId) throw new Error("Product has no valid company for Shopify sync.");
          const companyKey = companyId.toString();
          let companyIntegration = companyIntegrationCache.get(companyKey);
          if (companyIntegration === undefined) {
            companyIntegration = await companyIntegrationsColl.findOne({
              company_id: { $in: [companyId, companyKey] },
              integration_id: { $in: [shopifyIntegration._id, shopifyIntegration._id.toString()] },
              status: 1,
              $or: [{ features: { $exists: false } }, { features: "products" }],
            });
            companyIntegrationCache.set(companyKey, companyIntegration || null);
          }
          if (!companyIntegration?.credentials) {
            throw new Error("Shopify is not connected for this company.");
          }
          const channelProductId = shopifyMapping.channel_product_id;
          if (!channelProductId) throw new Error("Shopify product mapping is missing its product id.");
          const shopifyResult = await ShopifyIntegration.updateProduct(
            companyIntegration.credentials,
            channelProductId,
            normalized,
            shopifyMapping
          );
          result.shopify_updated += 1;
          if (shopifyResult.categoryWarning && result.errors.length < 50) {
            result.errors.push({
              product_id: productId.toString(),
              channel: "shopify",
              message: shopifyResult.categoryWarning,
            });
          }
        } catch (err) {
          result.shopify_failed += 1;
          if (result.errors.length < 50) {
            result.errors.push({
              product_id: productId.toString(),
              channel: "shopify",
              message: err.message || "Shopify product update failed.",
            });
          }
        }
      }

      if (isChannelProductSynced(darazMapping)) {
        result.daraz_manual_update_required += 1;
      }
    }

    return res.json(result);
  } catch (err) {
    console.error("[Products] Text standardization failed:", err);
    return res.status(500).json({ error: err.message || "Failed to standardize product text." });
  }
});

/** Gemini AI config: API key status, default model, available models */
router.get("/ai/config", async (req, res) => {
  try {
    const ai = await getGeminiAiConfig();
    return res.json(ai);
  } catch (err) {
    console.error("[Gemini] config:", err.message);
    return res.status(500).json({ error: "Failed to load AI config" });
  }
});

/** AI-generate product listing fields from keywords (Gemini) */
router.post("/products/ai-generate", async (req, res) => {
  try {
    const keywords = typeof req.body?.keywords === "string" ? req.body.keywords.trim() : "";
    const model = typeof req.body?.model === "string" ? req.body.model.trim() : undefined;
    if (!keywords) {
      return res.status(400).json({ error: "keywords is required" });
    }
    if (keywords.length > 500) {
      return res.status(400).json({ error: "keywords must be 500 characters or less" });
    }
    const { listing, model_used } = await generateProductListingFromKeywords(keywords, { model });
    return res.json({ listing, model_used });
  } catch (err) {
    console.error("[Gemini] ai-generate:", err.message);
    const msg = err.message || "AI generation failed";
    const status = msg.includes("not configured") ? 503 : 502;
    return res.status(status).json({ error: msg });
  }
});

router.post("/products/suggest-english-title", async (req, res) => {
  const title = typeof req.body?.title === "string" ? req.body.title.trim() : "";
  if (!title) return res.status(400).json({ error: "Product title is required." });
  if (title.length > 200) {
    return res.status(400).json({ error: "Product title must be 200 characters or less." });
  }

  try {
    return res.json(await suggestEnglishProductName(title));
  } catch (err) {
    console.error("[Gemini] product title suggestion:", err.message);
    const message = err.message || "Could not suggest an English product title.";
    return res.status(message.includes("not configured") ? 503 : 502).json({ error: message });
  }
});

router.post("/products/images/upload", async (req, res) => {
  try {
    const imageUrl = await uploadProductImage(req.body?.image);
    return res.json({ url: imageUrl });
  } catch (err) {
    const status = err.status || 502;
    if (status >= 500) console.error("[Products] Image upload:", err.message);
    return res.status(status).json({ error: err.message || "Product image upload failed." });
  }
});

/** Create product (local product managed in UniSell) */
router.post("/products", async (req, res) => {
  try {
    const tenantName = req.tenantName;
    if (!(await tenantDbExists(tenantName))) {
      return res.status(400).json({ error: "Tenant has no data" });
    }
    const {
      title,
      sku,
      product_type,
      price,
      price_old,
      coupon,
      status,
      source,
      company_id: companyIdBody,
      page_title,
      meta_description,
      handle,
      description,
      sizes,
      shipping_country,
      images,
      tags,
      vendor,
      integration_scope: integrationScopeBody,
      integration_slugs: integrationSlugsBody,
      variants: variantsBody,
      quantity: quantityBody,
      daraz_category_id: darazCategoryIdBody,
      daraz_attributes: darazAttributesBody,
    } = req.body || {};
    let darazCategoryId;
    let darazAttributes;
    try {
      darazCategoryId = normalizeDarazCategoryId(darazCategoryIdBody);
      darazAttributes = normalizeDarazAttributes(darazAttributesBody);
    } catch (validationError) {
      return res.status(400).json({ error: validationError.message });
    }
    if (!title || typeof title !== "string" || !String(title).trim()) {
      return res.status(400).json({ error: "Title is required and cannot be empty." });
    }
    const tenantDb = await getTenantDb(tenantName);
    const productsColl = tenantDb.collection("products");
    const companiesColl = tenantDb.collection("companies");
    let company_id = null;
    if (companyIdBody && String(companyIdBody).trim()) {
      try {
        const companyOid = new ObjectId(String(companyIdBody).trim());
        const company = await companiesColl.findOne({ _id: companyOid });
        if (!company) {
          return res.status(400).json({ error: "Invalid company_id" });
        }
        company_id = companyOid;
      } catch {
        return res.status(400).json({ error: "Invalid company_id" });
      }
    }
    const titleTrimmed = formatTitleCase(title);
    if (!titleTrimmed) {
      return res.status(400).json({ error: "Title is required and cannot be empty." });
    }
    const dupQuery = { title: new RegExp(`^${titleTrimmed.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i") };
    if (company_id != null) {
      dupQuery.company_id = { $in: [company_id, company_id.toString()] };
    } else {
      dupQuery.$or = [{ company_id: null }, { company_id: { $exists: false } }];
    }
    const existingSame = await productsColl.findOne(dupQuery);
    if (existingSame) {
      const msg = company_id != null
        ? "A product with this title already exists for this company. Edit it from the list or use a different title."
        : "A product with this title already exists. Edit it from the list or use a different title.";
      return res.status(409).json({ error: msg, existing_id: existingSame._id.toString() });
    }
    const initialQty =
      quantityBody !== undefined && quantityBody !== null && String(quantityBody).trim() !== ""
        ? (() => {
            const n = Number(quantityBody);
            return Number.isNaN(n) || n < 0 ? null : Math.floor(n);
          })()
        : null;
    const skuTrimmed = sku != null ? normalizeSku(sku) : "";
    const productTypeTrimmed = formatTitleCase(product_type);
    let variants = Array.isArray(variantsBody)
      ? variantsBody.map((v) => ({
          id: v?.id != null ? String(v.id) : undefined,
          sku: v?.sku != null ? normalizeSku(v.sku) : undefined,
          title: v?.title != null ? formatSentenceCase(v.title) : undefined,
          option1: v?.option1 != null ? formatSentenceCase(v.option1) : undefined,
          option2: v?.option2 != null ? formatSentenceCase(v.option2) : undefined,
          price: parseProductPrice(v?.price),
          price_old: v?.price_old != null ? parseProductPrice(v.price_old) : undefined,
          inventory_quantity:
            typeof v?.inventory_quantity === "number"
              ? v.inventory_quantity
              : initialQty != null
                ? initialQty
                : undefined,
        }))
      : [];
    // Keep product-level SKU and first-variant SKU in sync (Shopify + Daraz both need it).
    if (skuTrimmed) {
      if (variants.length === 0) {
        variants = [
          {
            sku: skuTrimmed,
            title: "Default",
            price: parseProductPrice(price),
            inventory_quantity: initialQty != null ? initialQty : undefined,
          },
        ];
      } else if (!String(variants[0]?.sku || "").trim()) {
        variants[0] = { ...variants[0], sku: skuTrimmed };
      }
    } else if (variants[0] && String(variants[0].sku || "").trim()) {
      // fall through — product sku filled from variant below
    }
    const effectiveSku = skuTrimmed || String(variants[0]?.sku || "").trim();

    const integrationSlugs = Array.isArray(integrationSlugsBody)
      ? [...new Set(integrationSlugsBody.filter((s) => s && String(s).trim()).map((s) => String(s).trim()))]
      : [];
    const integrationScope = normalizeProductIntegrationScope(integrationScopeBody, integrationSlugs);
    const selectedPlatforms = { integration_scope: integrationScope, integration_slugs: integrationSlugs };
    const pushToShopify = shouldSyncProductToPlatform(selectedPlatforms, "shopify");
    const pushToDaraz = shouldSyncProductToPlatform(selectedPlatforms, "daraz");

    const authDb = await getAuthDb();
    const integrationsColl = authDb.collection("integrations");
    const companyIntegrationsColl = tenantDb.collection("company_integrations");
    let companyHasShopify = false;
    let companyHasDaraz = false;
    if (company_id) {
      const companyOid = company_id instanceof ObjectId ? company_id : new ObjectId(company_id);
      const shopifyIntegration = await integrationsColl.findOne({ slug: "shopify" });
      const darazIntegration = await integrationsColl.findOne({ slug: "daraz" });
      if (shopifyIntegration && pushToShopify) {
        companyHasShopify = !!(await companyIntegrationsColl.findOne({
          company_id: { $in: [companyOid, companyOid.toString()] },
          integration_id: { $in: [shopifyIntegration._id, shopifyIntegration._id.toString()] },
          status: 1,
        }));
      }
      if (darazIntegration && pushToDaraz) {
        companyHasDaraz = !!(await companyIntegrationsColl.findOne({
          company_id: { $in: [companyOid, companyOid.toString()] },
          integration_id: { $in: [darazIntegration._id, darazIntegration._id.toString()] },
          status: 1,
        }));
      }
    }

    const willPublish = companyHasShopify || companyHasDaraz;
    if (willPublish && !productTypeTrimmed) {
      return res.status(400).json({
        error:
          "Category is required when publishing to Shopify/Daraz (e.g. Jewellery, T-Shirts, Mobile Accessories).",
      });
    }
    if (willPublish && !effectiveSku) {
      return res.status(400).json({
        error: "SKU is required when publishing to Shopify/Daraz (used as Seller SKU on Daraz).",
      });
    }

    const now = new Date();
    const doc = {
      company_id,
      external_id: null,
      title: titleTrimmed,
      sku: effectiveSku,
      product_type: productTypeTrimmed,
      daraz_category_id: darazCategoryId,
      daraz_attributes: darazAttributes,
      status: normalizeProductStatus(status),
      price: parseProductPrice(price),
      price_old: parseProductPrice(price_old),
      coupon: coupon != null ? String(coupon).trim() : undefined,
      source: source != null ? String(source).trim() : "local",
      product_origin: "local",
      page_title: page_title != null ? String(page_title).trim() : undefined,
      meta_description: meta_description != null ? String(meta_description).trim() : undefined,
      handle: handle != null ? String(handle).trim() : undefined,
      description: description != null ? String(description).trim() : undefined,
      sizes: Array.isArray(sizes) ? sizes : undefined,
      shipping_country: shipping_country != null ? String(shipping_country).trim() : undefined,
      images: Array.isArray(images) ? images : undefined,
      tags: Array.isArray(tags) ? tags : undefined,
      vendor: vendor != null ? String(vendor).trim() : undefined,
      integration_scope: integrationScope,
      integration_slugs: integrationSlugs,
      variants,
      variant_count: variants.length,
      created_at: now,
      updated_at: now,
    };
    const result = await productsColl.insertOne(doc);
    const created = { ...doc, _id: result.insertedId };
    await ensureInventoryForProduct(tenantDb, result.insertedId);

    // Stock must exist before channel create/push so Daraz SellerSku qty and Shopify inventory are correct.
    let savedQty = null;
    if (initialQty != null) {
      const invUpdated = await updateInventoryQuantity(tenantDb, result.insertedId, initialQty, {
        tenantName,
      });
      savedQty = invUpdated?.quantity ?? initialQty;
    }

    let company_name = null;
    if (created.company_id) {
      const company = await companiesColl.findOne({ _id: created.company_id });
      company_name = company?.name || null;
    }

    let external_id = created.external_id || null;
    let productSource = created.source || "local";
    let shopifySynced = false;
    let darazSynced = false;
    created._shopifySyncWarning = null;
    created._darazSyncWarning = null;

    if (created.company_id && companyHasShopify) {
      const shopifyIntegration = await integrationsColl.findOne({ slug: "shopify" });
      if (shopifyIntegration) {
        const companyOid = created.company_id instanceof ObjectId ? created.company_id : new ObjectId(created.company_id);
        const ci = await companyIntegrationsColl.findOne({
          company_id: { $in: [companyOid, companyOid.toString()] },
          integration_id: { $in: [shopifyIntegration._id, shopifyIntegration._id.toString()] },
          status: 1,
          $or: [{ features: { $exists: false } }, { features: "products" }],
        });
        if (ci && ci.credentials) {
          try {
            const shopifyProduct = withShopifyChannelSkus({
              title: created.title,
              description: created.description,
              product_type: created.product_type,
              status: created.status,
              handle: created.handle,
              sku: created.sku,
              price: created.price,
              price_old: created.price_old,
              page_title: created.page_title,
              tags: created.tags,
              vendor: created.vendor,
              images: created.images,
              sizes: created.sizes,
              variants: created.variants,
            }, result.insertedId);
            const pushResult = await ShopifyIntegration.createProduct(ci.credentials, shopifyProduct);
            if (pushResult?.external_id) {
              external_id = pushResult.external_id;
              productSource = "shopify";
              shopifySynced = true;
              await productsColl.updateOne(
                { _id: result.insertedId },
                { $set: { external_id: pushResult.external_id, source: "shopify", status: "active", updated_at: new Date() } }
              );
              const cpColl = tenantDb.collection("channel_products");
              await cpColl.updateOne(
                { product_id: result.insertedId, channel_name: "shopify" },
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
              if (pushResult.categoryWarning) {
                created._categoryWarning = pushResult.categoryWarning;
              }
            }
          } catch (pushErr) {
            console.error("[Shopify] Push product after create failed:", pushErr.message);
            created._shopifySyncWarning = pushErr.message || "Shopify product sync failed.";
          }
        }
      }
    }

    if (created.company_id && companyHasDaraz) {
      const darazRes = await pushProductToDarazForCompany(
        tenantDb,
        { ...created, sku: effectiveSku, product_type: productTypeTrimmed, quantity: savedQty ?? 0 },
        result.insertedId,
        { integrationSlugs }
      );
      if (darazRes.warning) {
        created._darazSyncWarning = darazRes.warning;
      } else if (darazRes.darazPush?.channel_product_id) {
        darazSynced = true;
        if (!external_id) external_id = darazRes.darazPush.channel_product_id;
        if (productSource !== "shopify") productSource = "daraz";
      }
    } else if (pushToDaraz && !created.company_id) {
      created._darazSyncWarning =
        "Product saved locally only. Select a company with Daraz/Shopify connected to sync.";
    }

    if (savedQty != null) {
      const pFresh = await productsColl.findOne({ _id: result.insertedId });
      if (pFresh) {
        await syncProductInventoryToChannels(tenantDb, pFresh, savedQty);
      }
    }

    const responseStatus = shopifySynced || darazSynced ? "active" : created.status;
    const resBody = {
      id: result.insertedId.toString(),
      company_id: created.company_id ? created.company_id.toString() : null,
      company_name,
      external_id,
      title: created.title,
      sku: created.sku,
      product_type: created.product_type,
      daraz_category_id: created.daraz_category_id,
      daraz_attributes: created.daraz_attributes,
      status: responseStatus,
      price: created.price,
      price_old: created.price_old,
      source: productSource,
      integration_scope: created.integration_scope,
      integration_slugs: created.integration_slugs || [],
      shopify_synced: shopifySynced,
      daraz_synced: darazSynced,
      variants: created.variants,
      variant_count: created.variant_count,
      created_at: created.created_at,
      updated_at: created.updated_at,
    };
    if (created._categoryWarning) resBody.category_warning = created._categoryWarning;
    if (created._shopifySyncWarning) resBody.shopify_sync_warning = created._shopifySyncWarning;
    if (created._darazSyncWarning) resBody.daraz_sync_warning = created._darazSyncWarning;
    if (savedQty != null) resBody.quantity = savedQty;
    return res.status(201).json(resBody);
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Server error" });
  }
});

/** Update product */
router.put("/products/:id", async (req, res) => {
  try {
    const tenantName = req.tenantName;
    const { id } = req.params;
    let oid;
    try {
      oid = new ObjectId(id);
    } catch {
      return res.status(400).json({ error: "Invalid id" });
    }
    if (!(await tenantDbExists(tenantName))) {
      return res.status(400).json({ error: "Tenant has no data" });
    }
    const {
      title,
      sku,
      product_type,
      price,
      price_old,
      coupon,
      status,
      company_id: companyIdBody,
      page_title,
      meta_description,
      handle,
      description,
      sizes,
      shipping_country,
      images,
      tags,
      vendor,
      integration_scope: integrationScopeBody,
      integration_slugs: integrationSlugsBody,
      variants: variantsBody,
      daraz_category_id: darazCategoryIdBody,
      daraz_attributes: darazAttributesBody,
    } = req.body || {};
    const tenantDb = await getTenantDb(tenantName);
    const companiesColl = tenantDb.collection("companies");
    const update = { updated_at: new Date() };
    if (title !== undefined) {
      const t = formatTitleCase(title);
      if (!t) return res.status(400).json({ error: "Title cannot be empty." });
      update.title = t;
    }
    if (sku !== undefined) update.sku = normalizeSku(sku);
    if (product_type !== undefined) update.product_type = formatTitleCase(product_type);
    if (darazCategoryIdBody !== undefined) {
      try {
        update.daraz_category_id = normalizeDarazCategoryId(darazCategoryIdBody);
      } catch (validationError) {
        return res.status(400).json({ error: validationError.message });
      }
    }
    if (darazAttributesBody !== undefined) {
      try {
        update.daraz_attributes = normalizeDarazAttributes(darazAttributesBody);
      } catch (validationError) {
        return res.status(400).json({ error: validationError.message });
      }
    }
    if (status !== undefined) update.status = normalizeProductStatus(status);
    if (price !== undefined) update.price = parseProductPrice(price);
    if (price_old !== undefined) update.price_old = parseProductPrice(price_old);
    if (coupon !== undefined) update.coupon = coupon == null ? undefined : String(coupon).trim();
    if (page_title !== undefined) update.page_title = page_title == null ? undefined : String(page_title).trim();
    if (meta_description !== undefined) {
      update.meta_description = meta_description == null ? undefined : String(meta_description).trim();
    }
    if (handle !== undefined) update.handle = handle == null ? undefined : String(handle).trim();
    if (description !== undefined) update.description = description == null ? undefined : String(description).trim();
    if (sizes !== undefined) update.sizes = Array.isArray(sizes) ? sizes : undefined;
    if (shipping_country !== undefined) update.shipping_country = shipping_country == null ? undefined : String(shipping_country).trim();
    if (images !== undefined) update.images = Array.isArray(images) ? images : undefined;
    if (tags !== undefined) update.tags = Array.isArray(tags) ? tags : undefined;
    if (vendor !== undefined) update.vendor = vendor == null ? undefined : String(vendor).trim();
    if (integrationSlugsBody !== undefined) {
      update.integration_slugs = Array.isArray(integrationSlugsBody)
        ? [...new Set(integrationSlugsBody.filter((s) => s && String(s).trim()).map((s) => String(s).trim()))]
        : [];
    }
    if (integrationScopeBody !== undefined || integrationSlugsBody !== undefined) {
      update.integration_scope = normalizeProductIntegrationScope(
        integrationScopeBody,
        update.integration_slugs || []
      );
    }
    if (companyIdBody !== undefined) {
      if (!companyIdBody || !String(companyIdBody).trim()) {
        update.company_id = null;
      } else {
        try {
          const companyOid = new ObjectId(String(companyIdBody).trim());
          const company = await companiesColl.findOne({ _id: companyOid });
          if (!company) return res.status(400).json({ error: "Invalid company_id" });
          update.company_id = companyOid;
        } catch {
          return res.status(400).json({ error: "Invalid company_id" });
        }
      }
    }
    if (variantsBody !== undefined) {
      const variants = Array.isArray(variantsBody)
        ? variantsBody.map((v) => ({
            id: v?.id != null ? String(v.id) : undefined,
            sku: v?.sku != null ? normalizeSku(v.sku) : undefined,
            title: v?.title != null ? formatSentenceCase(v.title) : undefined,
            option1: v?.option1 != null ? formatSentenceCase(v.option1) : undefined,
            option2: v?.option2 != null ? formatSentenceCase(v.option2) : undefined,
            price: parseProductPrice(v?.price),
            price_old: v?.price_old != null ? parseProductPrice(v.price_old) : undefined,
            inventory_quantity: typeof v?.inventory_quantity === "number" ? v.inventory_quantity : undefined,
          }))
        : [];
      update.variants = variants;
      update.variant_count = variants.length;
    }
    const coll = tenantDb.collection("products");
    const previousProduct = await coll.findOne({ _id: oid });
    if (!previousProduct) {
      return res.status(404).json({ error: "Product not found" });
    }
    const result = await coll.updateOne({ _id: oid }, { $set: update });
    if (result.matchedCount === 0) {
      return res.status(404).json({ error: "Product not found" });
    }
    const p = await coll.findOne({ _id: oid });
    const productTextChanged =
      p.title !== previousProduct.title ||
      p.product_type !== previousProduct.product_type ||
      p.sku !== previousProduct.sku ||
      JSON.stringify(p.variants) !== JSON.stringify(previousProduct.variants);
    const darazListingDetailsChanged =
      p.daraz_category_id !== previousProduct.daraz_category_id ||
      JSON.stringify(p.daraz_attributes) !== JSON.stringify(previousProduct.daraz_attributes);
    let company_name = null;
    if (p.company_id) {
      const company = await companiesColl.findOne({ _id: p.company_id });
      company_name = company?.name || null;
    }
    const cpColl = tenantDb.collection("channel_products");
    let daraz_sync_warning = null;
    let shopify_sync_warning = null;
    let category_warning = null;
    const integrationSlugs = Array.isArray(p.integration_slugs) ? p.integration_slugs : [];
    const integrationScope = normalizeProductIntegrationScope(p.integration_scope, integrationSlugs);

    const productIdValues = [oid, oid.toString()];
    const darazCpBefore = await cpColl.findOne({
      product_id: { $in: productIdValues },
      channel_name: "daraz",
    });
    const shopifyCpBefore = await cpColl.findOne({
      product_id: { $in: productIdValues },
      channel_name: "shopify",
    });
    const darazWasSynced = isChannelProductSynced(darazCpBefore);
    const shopifyWasSynced = isChannelProductSynced(shopifyCpBefore);
    const pushToDaraz = shouldAutoPushProductToPlatform(p, "daraz", darazWasSynced);
    const pushToShopify = shouldAutoPushProductToPlatform(p, "shopify", shopifyWasSynced);

    // Create missing Shopify listings or update text on products already linked to Shopify.
    if (pushToShopify && p.company_id) {
      try {
        const shopifyRes = shopifyWasSynced
          ? productTextChanged
            ? await updateShopifyProductForCompany(tenantDb, p, shopifyCpBefore)
            : null
          : await pushProductToShopifyForCompany(tenantDb, p, oid);
        if (shopifyRes?.warning) shopify_sync_warning = shopifyRes.warning;
        if (shopifyRes?.categoryWarning) category_warning = shopifyRes.categoryWarning;
      } catch (err) {
        console.error("[Shopify] Product update sync failed:", err.message);
        shopify_sync_warning = err.message || "Shopify product sync failed.";
      }
    }

    if (pushToDaraz && p.company_id) {
      if (!darazWasSynced) {
        const darazRes = await pushProductToDarazForCompany(tenantDb, p, oid, { integrationSlugs });
        if (darazRes.warning) daraz_sync_warning = darazRes.warning;
      } else if (productTextChanged || darazListingDetailsChanged) {
        daraz_sync_warning =
          "Product details were saved in UniSell, but this Daraz integration cannot update an existing listing's category attributes. Update the listing in Daraz Seller Center.";
      }
    }

    const cpDaraz = await cpColl.findOne({ product_id: oid, channel_name: "daraz" });
    const cpShopify = await cpColl.findOne({ product_id: oid, channel_name: "shopify" });
    const pAfter = await coll.findOne({ _id: oid });
    const body = {
      id: pAfter._id.toString(),
      company_id: pAfter.company_id ? pAfter.company_id.toString() : null,
      company_name,
      external_id: pAfter.external_id || null,
      title: pAfter.title || "",
      sku: pAfter.sku || "",
      product_type: pAfter.product_type || "",
      status: normalizeProductStatus(pAfter.status),
      price: pAfter.price,
      price_old: pAfter.price_old,
      source: pAfter.source,
      integration_scope: integrationScope,
      integration_slugs: integrationSlugs,
      shopify_synced: isChannelProductSynced(cpShopify),
      daraz_synced: isChannelProductSynced(cpDaraz),
      variants: pAfter.variants || [],
      daraz_category_id: pAfter.daraz_category_id || null,
      daraz_attributes: pAfter.daraz_attributes || {},
      variant_count:
        typeof pAfter.variant_count === "number"
          ? pAfter.variant_count
          : Array.isArray(pAfter.variants)
            ? pAfter.variants.length
            : 0,
      created_at: pAfter.created_at,
      updated_at: pAfter.updated_at,
    };
    if (daraz_sync_warning) body.daraz_sync_warning = daraz_sync_warning;
    if (shopify_sync_warning) body.shopify_sync_warning = shopify_sync_warning;
    if (category_warning) body.category_warning = category_warning;
    return res.json(body);
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Server error" });
  }
});

/** Push a local product to Shopify (product must have company_id with active Shopify integration) */
router.post("/products/:id/push-to-shopify", async (req, res) => {
  try {
    const tenantName = req.tenantName;
    const { id } = req.params;
    let oid;
    try {
      oid = new ObjectId(id);
    } catch {
      return res.status(400).json({ error: "Invalid id" });
    }
    if (!(await tenantDbExists(tenantName))) {
      return res.status(400).json({ error: "Tenant has no data" });
    }
    const tenantDb = await getTenantDb(tenantName);
    const productsColl = tenantDb.collection("products");
    const p = await productsColl.findOne({ _id: oid });
    if (!p) return res.status(404).json({ error: "Product not found" });
    if (!shouldSyncProductToPlatform(p, "shopify")) {
      return res.status(400).json({ error: "Shopify is not selected for this product." });
    }
    if (!p.company_id) {
      return res.status(400).json({ error: "Product has no company. Set a company on the product, then push to Shopify." });
    }
    const productTypeTrimmed = p.product_type != null ? String(p.product_type).trim() : "";
    if (!productTypeTrimmed) {
      return res.status(400).json({
        error: "Product has no category. Edit the product, set Category (e.g. Laptops, Jewellery), save, then push to Shopify so it appears in your store.",
      });
    }
    const authDb = await getAuthDb();
    const integrationsColl = authDb.collection("integrations");
    const companyIntegrationsColl = tenantDb.collection("company_integrations");
    const shopifyIntegration = await integrationsColl.findOne({ slug: "shopify" });
    if (!shopifyIntegration) {
      return res.status(400).json({ error: "Shopify integration not configured" });
    }
    const companyOid = p.company_id instanceof ObjectId ? p.company_id : new ObjectId(p.company_id);
    const ci = await companyIntegrationsColl.findOne({
      company_id: { $in: [companyOid, companyOid.toString()] },
      integration_id: { $in: [shopifyIntegration._id, shopifyIntegration._id.toString()] },
      status: 1,
      $or: [{ features: { $exists: false } }, { features: "products" }],
    });
    if (!ci || !ci.credentials) {
      return res.status(200).json({
        message: "Product saved. It will sync to Shopify when the company integration is active.",
        id: p._id.toString(),
      });
    }
    const cpColl = tenantDb.collection("channel_products");
    const existingShopify = await cpColl.findOne({ product_id: oid, channel_name: "shopify" });
    if (isChannelProductSynced(existingShopify)) {
      return res.status(200).json({
        message: "Product is already linked to Shopify.",
        id: p._id.toString(),
        shopify_synced: true,
        daraz_synced: isChannelProductSynced(
          await cpColl.findOne({ product_id: oid, channel_name: "daraz" })
        ),
      });
    }

    let shopifyRes;
    try {
      shopifyRes = await pushProductToShopifyForCompany(tenantDb, p, oid);
    } catch (err) {
      return res.status(400).json({ error: err.message || "Push to Shopify failed." });
    }
    if (shopifyRes.warning) {
      return res.status(400).json({ error: shopifyRes.warning });
    }

    const updated = await productsColl.findOne({ _id: oid });
    let company_name = null;
    if (updated.company_id) {
      const company = await tenantDb.collection("companies").findOne({ _id: updated.company_id });
      company_name = company?.name || null;
    }
    const cpDaraz = await cpColl.findOne({ product_id: oid, channel_name: "daraz" });
    const cpShopify = await cpColl.findOne({ product_id: oid, channel_name: "shopify" });
    const resBody = {
      id: updated._id.toString(),
      company_id: updated.company_id ? updated.company_id.toString() : null,
      company_name,
      external_id: updated.external_id,
      title: updated.title,
      sku: updated.sku,
      product_type: updated.product_type,
      status: updated.status,
      price: updated.price,
      source: updated.source,
      shopify_synced: isChannelProductSynced(cpShopify),
      daraz_synced: isChannelProductSynced(cpDaraz),
      variants: updated.variants || [],
      variant_count: Array.isArray(updated.variants) ? updated.variants.length : 0,
      created_at: updated.created_at,
      updated_at: updated.updated_at,
      message: "Product created on Shopify and linked for inventory sync.",
    };
    if (shopifyRes.categoryWarning) resBody.category_warning = shopifyRes.categoryWarning;
    return res.json(resBody);
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: err.message || "Server error" });
  }
});

/** Push a local product to Daraz (create listing or update stock/price). */
router.post("/products/:id/push-to-daraz", async (req, res) => {
  try {
    const tenantName = req.tenantName;
    const { id } = req.params;
    let oid;
    try {
      oid = new ObjectId(id);
    } catch {
      return res.status(400).json({ error: "Invalid id" });
    }
    if (!(await tenantDbExists(tenantName))) {
      return res.status(400).json({ error: "Tenant has no data" });
    }
    const tenantDb = await getTenantDb(tenantName);
    const p = await tenantDb.collection("products").findOne({ _id: oid });
    if (!p) return res.status(404).json({ error: "Product not found" });
    if (!shouldSyncProductToPlatform(p, "daraz")) {
      return res.status(400).json({ error: "Daraz is not selected for this product." });
    }
    const productTypeTrimmed = p.product_type != null ? String(p.product_type).trim() : "";
    if (!productTypeTrimmed) {
      return res.status(400).json({
        error:
          "Product has no category. Set Category (e.g. Jewellery, T-Shirts) so Daraz can pick the right listing category.",
      });
    }
    const darazRes = await pushProductToDarazForCompany(tenantDb, p, oid);
    if (darazRes.warning) {
      return res.status(400).json({ error: darazRes.warning });
    }
    const updated = await tenantDb.collection("products").findOne({ _id: oid });
    const cpColl = tenantDb.collection("channel_products");
    const cpAfter = await cpColl.findOne({ product_id: oid, channel_name: "daraz" });
    let company_name = null;
    if (updated.company_id) {
      const company = await tenantDb.collection("companies").findOne({ _id: updated.company_id });
      company_name = company?.name || null;
    }
    const invAfter = await tenantDb.collection("inventory").findOne({ product_id: oid });
    return res.json({
      id: updated._id.toString(),
      company_id: updated.company_id ? updated.company_id.toString() : null,
      company_name,
      external_id: updated.external_id || null,
      title: updated.title,
      sku: updated.sku,
      product_type: updated.product_type,
      status: updated.status,
      price: updated.price,
      source: updated.source,
      quantity: invAfter && typeof invAfter.quantity === "number" ? invAfter.quantity : 0,
      shopify_synced: isChannelProductSynced(
        await cpColl.findOne({ product_id: oid, channel_name: "shopify" })
      ),
      daraz_synced: isChannelProductSynced(cpAfter),
      variants: updated.variants || [],
      variant_count: Array.isArray(updated.variants) ? updated.variants.length : 0,
      created_at: updated.created_at,
      updated_at: updated.updated_at,
      message: darazRes.message || "Synced to Daraz.",
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: err.message || "Daraz push failed" });
  }
});

/** Delete product */
router.delete("/products/:id", async (req, res) => {
  try {
    const tenantName = req.tenantName;
    const { id } = req.params;
    let oid;
    try {
      oid = new ObjectId(id);
    } catch {
      return res.status(400).json({ error: "Invalid id" });
    }
    if (!(await tenantDbExists(tenantName))) {
      return res.status(400).json({ error: "Tenant has no data" });
    }
    const tenantDb = await getTenantDb(tenantName);
    const result = await tenantDb.collection("products").deleteOne({ _id: oid });
    if (result.deletedCount === 0) {
      return res.status(404).json({ error: "Product not found" });
    }
    await tenantDb.collection("inventory").deleteMany({ product_id: oid });
    await tenantDb.collection("channel_products").deleteMany({ product_id: oid });
    return res.json({ message: "Deleted" });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Server error" });
  }
});

/** List all inventory with product info (for Inventory screen); optional ?company_id= & ?search= & ?product_type= & ?sort= */
router.get("/inventory", async (req, res) => {
  try {
    const tenantName = req.tenantName;
    const companyId = req.query.company_id;
    const search = typeof req.query.search === "string" ? req.query.search.trim() : "";
    const productType = typeof req.query.product_type === "string" ? req.query.product_type.trim() : "";
    const sortParam = typeof req.query.sort === "string" ? req.query.sort.trim().toLowerCase() : "newest";
    if (!(await tenantDbExists(tenantName))) {
      return res.json({ inventory: [] });
    }
    const tenantDb = await getTenantDb(tenantName);
    const filter = {};
    if (companyId) {
      try {
        const companyOid = new ObjectId(companyId);
        filter.company_id = { $in: [companyOid, companyId] };
      } catch {
        return res.status(400).json({ error: "Invalid company_id" });
      }
    }
    if (search) {
      const re = new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
      filter.$or = [
        { title: re },
        { sku: re },
        { product_type: re },
        { "variants.sku": re },
        { "variants.option1": re },
        { "variants.title": re },
      ];
    }
    if (productType) {
      const escaped = productType.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      filter.product_type = new RegExp(`^\\s*${escaped}\\s*$`, "i");
    }
    const sortOpts = {
      newest: { created_at: -1 },
      oldest: { created_at: 1 },
      name_asc: { title: 1 },
      name_desc: { title: -1 },
    };
    const sortOrder = sortOpts[sortParam] || { created_at: -1 };
    const products = await tenantDb
      .collection("products")
      .find(filter)
      .sort(sortOrder)
      .limit(500)
      .toArray();
    const productIds = products.map((p) => p._id);
    const inventoryProductIds = productIds.flatMap((id) => [id, id.toString()]);
    const inventoryDocs = await tenantDb
      .collection("inventory")
      .find({ product_id: { $in: inventoryProductIds } })
      .toArray();
    const invByProduct = new Map(inventoryDocs.map((i) => [i.product_id.toString(), i]));
    const cpDocs = await tenantDb
      .collection("channel_products")
      .find({ product_id: { $in: productIds }, channel_name: { $in: ["shopify", "daraz"] } })
      .toArray();
    const cpByProduct = channelProductsLookupMap(cpDocs);
    const inventory = products.map((p) => {
      const pid = p._id.toString();
      const inv = invByProduct.get(pid);
      return {
        product_id: pid,
        title: p.title || "",
        sku: p.sku || "",
        source: p.source || null,
        quantity: inv && typeof inv.quantity === "number" ? inv.quantity : 0,
        allocated: inv && typeof inv.allocated === "number" ? inv.allocated : 0,
        shopify_synced: isChannelProductSynced(cpByProduct.get(`${pid}:shopify`)),
        daraz_synced: isChannelProductSynced(cpByProduct.get(`${pid}:daraz`)),
      };
    });
    return res.json({ inventory });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Server error" });
  }
});

/** Get inventory for a product */
router.get("/inventory/:product_id", async (req, res) => {
  try {
    const tenantName = req.tenantName;
    const { product_id } = req.params;
    let pid;
    try {
      pid = new ObjectId(product_id);
    } catch {
      return res.status(400).json({ error: "Invalid product id" });
    }
    if (!(await tenantDbExists(tenantName))) {
      return res.status(400).json({ error: "Tenant has no data" });
    }
    const tenantDb = await getTenantDb(tenantName);
    const inv = await getInventoryByProductId(tenantDb, pid);
    if (!inv) {
      await ensureInventoryForProduct(tenantDb, pid);
      const created = await getInventoryByProductId(tenantDb, pid);
      return res.json(created);
    }
    return res.json(inv);
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Server error" });
  }
});

/** Update inventory quantity for a product; syncs to Shopify if mapped */
router.patch("/inventory/:product_id", async (req, res) => {
  try {
    const tenantName = req.tenantName;
    const { product_id } = req.params;
    const { quantity } = req.body || {};
    let pid;
    try {
      pid = new ObjectId(product_id);
    } catch {
      return res.status(400).json({ error: "Invalid product id" });
    }
    if (!(await tenantDbExists(tenantName))) {
      return res.status(400).json({ error: "Tenant has no data" });
    }
    const tenantDb = await getTenantDb(tenantName);
    const product = await tenantDb.collection("products").findOne({ _id: pid });
    if (!product) return res.status(404).json({ error: "Product not found" });
    const updated = await updateInventoryQuantity(tenantDb, pid, quantity, { tenantName });
    if (!updated) return res.status(500).json({ error: "Failed to update inventory" });
    const cpColl = tenantDb.collection("channel_products");
    const shopifyCp = await cpColl.findOne({
      product_id: pid,
      channel_name: "shopify",
      channel_inventory_item_id: { $nin: [null, ""] },
    });
    const darazCp = await cpColl.findOne({
      product_id: pid,
      channel_name: "daraz",
    });
    if (product.company_id) {
      const authDbInv = await getAuthDb();
      const companyOid = product.company_id instanceof ObjectId ? product.company_id : new ObjectId(product.company_id);
      const ciColl = tenantDb.collection("company_integrations");
      const integrationsColl = authDbInv.collection("integrations");
      const [shopifyIntegration, darazIntegration] = await Promise.all([
        shopifyCp ? integrationsColl.findOne({ slug: "shopify" }) : null,
        darazCp ? integrationsColl.findOne({ slug: "daraz" }) : null,
      ]);
      const [shopifyCi, darazCi] = await Promise.all([
        shopifyCp && shopifyIntegration
          ? ciColl.findOne({
            company_id: { $in: [companyOid, companyOid.toString()] },
            integration_id: { $in: [shopifyIntegration._id, shopifyIntegration._id.toString()] },
            status: 1,
          })
          : null,
        darazCp && (darazCp.channel_seller_sku || darazCp.channel_variant_id || product.sku) && darazIntegration
          ? ciColl.findOne({
            company_id: { $in: [companyOid, companyOid.toString()] },
            integration_id: { $in: [darazIntegration._id, darazIntegration._id.toString()] },
            status: 1,
          })
          : null,
      ]);
      await Promise.all([
        (async () => {
          if (!shopifyCp || !shopifyCi?.credentials) return;
          try {
            const setResult = await ShopifyIntegration.setInventory(
              shopifyCi.credentials,
              shopifyCp.channel_inventory_item_id,
              updated.quantity
            );
            if (!setResult.success) console.error("[Shopify] Inventory sync after PATCH failed:", setResult.error);
          } catch (e) {
            console.error("[Shopify] Inventory sync after PATCH failed:", e?.message);
          }
        })(),
        (async () => {
          if (!darazCp || !darazCi?.credentials) return;
          try {
            const darazCreds = await DarazIntegration.ensureAccessToken(darazCi.credentials);
            const setResult = await withPersistedDarazCredentials(
              ciColl,
              darazCi,
              darazCreds,
              () =>
                DarazIntegration.setInventory(darazCreds, {
                  sellerSku: darazCp.channel_seller_sku || product.sku || "",
                  skuId: darazCp.channel_variant_id || undefined,
                  quantity: updated.quantity,
                  price: product.price != null ? product.price : undefined,
                })
            );
            if (!setResult.success) console.error("[Daraz] Inventory sync after PATCH failed:", setResult.error);
          } catch (e) {
            console.error("[Daraz] Inventory sync after PATCH failed:", e?.message);
          }
        })(),
      ]);
    }
    return res.json({ quantity: updated.quantity, allocated: updated.allocated });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Server error" });
  }
});

/** Out-of-stock alerts (quantity 0) for login banner and notifications */
router.get("/stock-alerts", async (req, res) => {
  try {
    const tenantName = req.tenantName;
    if (!(await tenantDbExists(tenantName))) {
      return res.json({ count: 0, alerts: [], email_configured: false });
    }
    const tenantDb = await getTenantDb(tenantName);
    const summary = await getStockAlertSummaryForTenant(tenantDb);
    return res.json(summary);
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Server error" });
  }
});

/** Mark stock alerts as read / dismissed */
router.post("/stock-alerts/dismiss", async (req, res) => {
  try {
    const tenantName = req.tenantName;
    if (!(await tenantDbExists(tenantName))) {
      return res.json({ ok: true });
    }
    const tenantDb = await getTenantDb(tenantName);
    const alertIds = Array.isArray(req.body?.alert_ids) ? req.body.alert_ids : null;
    await markStockAlertsRead(tenantDb, { alertIds });
    return res.json({ ok: true });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Server error" });
  }
});

/** Backfill company_id on orders that have no company (e.g. imported before company was set) */
router.post("/orders/backfill-company", async (req, res) => {
  try {
    const tenantName = req.tenantName;
    const { company_id, source } = req.body || {};
    if (!company_id || !source || typeof source !== "string") {
      return res.status(400).json({ error: "company_id and source are required" });
    }
    if (!(await tenantDbExists(tenantName))) {
      return res.status(400).json({ error: "Tenant has no data" });
    }
    const tenantDb = await getTenantDb(tenantName);
    const company = await tenantDb.collection("companies").findOne({ _id: new ObjectId(company_id) });
    if (!company) {
      return res.status(400).json({ error: "Company not found" });
    }
    const ordersColl = tenantDb.collection("orders");
    const result = await ordersColl.updateMany(
      {
        $or: [{ company_id: null }, { company_id: { $exists: false } }],
        source: source.trim(),
      },
      { $set: { company_id: new ObjectId(company_id), updated_at: new Date() } }
    );
    return res.json({ updated: result.modifiedCount });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Server error" });
  }
});

/** Dispatch orders: fulfill on channel (e.g. Shopify) with tracking, mark as dispatched */
router.post("/orders/dispatch", async (req, res) => {
  try {
    const tenantName = req.tenantName;
    const { order_ids } = req.body || {};
    if (!Array.isArray(order_ids) || order_ids.length === 0) {
      return res.status(400).json({ error: "order_ids array is required" });
    }
    const result = await dispatchOrders(tenantName, order_ids);
    return res.json({ dispatched: result.dispatched, errors: result.errors });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: err.message || "Server error" });
  }
});

// ---------- Consignments ----------
/** List consignments; optional ?order_id= or ?company_id= */
router.get("/consignments", async (req, res) => {
  try {
    const tenantName = req.tenantName;
    const orderId = req.query.order_id;
    const companyId = req.query.company_id;
    const pagination = getListPagination(req.query);
    if (pagination?.error) return res.status(400).json({ error: pagination.error });
    if (!(await tenantDbExists(tenantName))) {
      return res.json({ consignments: [], ...(pagination ? { has_more: false } : {}) });
    }
    const tenantDb = await getTenantDb(tenantName);
    const authDb = await getAuthDb();
    let filter = orderId ? { order_id: new ObjectId(orderId) } : {};
    if (companyId && !orderId) {
      try {
        const companyOid = new ObjectId(companyId);
        const orderIds = await tenantDb
          .collection("orders")
          .find({ company_id: { $in: [companyOid, companyOid.toString()] } })
          .project({ _id: 1 })
          .toArray();
        const ids = orderIds.map((o) => o._id);
        if (ids.length === 0) {
          return res.json({ consignments: [] });
        }
        filter = { order_id: { $in: ids } };
      } catch {
        return res.status(400).json({ error: "Invalid company_id" });
      }
    }
    const fetchedList = await tenantDb
      .collection("consignments")
      .find(filter)
      .sort({ created_at: -1 })
      .skip(pagination?.offset ?? 0)
      .limit(pagination ? pagination.limit + 1 : 500)
      .toArray();
    const hasMore = !!pagination && fetchedList.length > pagination.limit;
    const list = pagination ? fetchedList.slice(0, pagination.limit) : fetchedList;
    const carriersColl = authDb.collection("carriers");
    const servicesColl = authDb.collection("carrier_services");
    const withDetails = await Promise.all(
      list.map(async (c) => {
        const ciOid = toObjectId(c.carrier_integration_id);
        const carrier = ciOid ? await tenantDb.collection("carrier_integrations").findOne({ _id: ciOid }) : null;
        const carrierOid = carrier ? toObjectId(carrier.carrier_id) : null;
        const authCarrier = carrierOid ? await carriersColl.findOne({ _id: carrierOid }) : null;
        const svcOid = toObjectId(c.carrier_service_id);
        const svc = svcOid ? await servicesColl.findOne({ _id: svcOid }) : null;
        return {
          id: c._id.toString(),
          order_id: c.order_id.toString(),
          carrier_name: authCarrier?.name ?? "Unknown",
          carrier_service_name: svc?.name ?? "Unknown",
          tracking_number: c.tracking_number,
          label_url: c.label_url,
          tracking_url: c.tracking_url,
          status: c.status || "consigned",
          created_at: c.created_at,
          updated_at: c.updated_at,
        };
      })
    );
    return res.json({ consignments: withDetails, ...(pagination ? { has_more: hasMore } : {}) });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Server error" });
  }
});

/** Create consignments for selected orders */
router.post("/consignments", async (req, res) => {
  try {
    const tenantName = req.tenantName;
    const { order_ids, carrier_integration_id, carrier_service_id } = req.body || {};
    if (!Array.isArray(order_ids) || order_ids.length === 0) {
      return res.status(400).json({ error: "order_ids array is required" });
    }
    if (!carrier_integration_id || !carrier_service_id) {
      return res.status(400).json({ error: "carrier_integration_id and carrier_service_id are required" });
    }
    const result = await createConsignments(
      tenantName,
      order_ids,
      carrier_integration_id,
      carrier_service_id
    );
    return res.json({ created: result.created, errors: result.errors });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: err.message || "Server error" });
  }
});

/** Get consignment by id (for label) */
router.get("/consignments/:id", async (req, res) => {
  try {
    const tenantName = req.tenantName;
    const { id } = req.params;
    let oid;
    try {
      oid = new ObjectId(id);
    } catch {
      return res.status(400).json({ error: "Invalid id" });
    }
    if (!(await tenantDbExists(tenantName))) {
      return res.status(404).json({ error: "Not found" });
    }
    const tenantDb = await getTenantDb(tenantName);
    const c = await tenantDb.collection("consignments").findOne({ _id: oid });
    if (!c) {
      return res.status(404).json({ error: "Consignment not found" });
    }
    return res.json({
      id: c._id.toString(),
      order_id: c.order_id.toString(),
      tracking_number: c.tracking_number,
      label_url: c.label_url,
      tracking_url: c.tracking_url,
      status: c.status,
      created_at: c.created_at,
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Server error" });
  }
});

function escapeHtml(s) {
  if (s == null) return "";
  const str = String(s);
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** Get label for printing: serve data URL as binary, redirect to http(s) URL, or serve printable HTML fallback */
router.get("/consignments/:id/label", async (req, res) => {
  try {
    const tenantName = req.tenantName;
    const { id } = req.params;
    let oid;
    try {
      oid = new ObjectId(id);
    } catch {
      return res.status(400).json({ error: "Invalid id" });
    }
    if (!tenantName) {
      return res.status(403).json({ error: "Tenant context required" });
    }
    if (!(await tenantDbExists(tenantName))) {
      return res.status(404).json({ error: "Tenant not found" });
    }
    const tenantDb = await getTenantDb(tenantName);
    const c = await tenantDb.collection("consignments").findOne({ _id: oid });
    if (!c) {
      return res.status(404).json({ error: "Consignment not found" });
    }
    const labelUrl = c.label_url && typeof c.label_url === "string" ? c.label_url.trim() : "";
    if (labelUrl.startsWith("data:")) {
      const match = labelUrl.match(/^data:([^;]+)(;base64)?,(.+)$/);
      if (match) {
        let mime = (match[1] || "").trim().toLowerCase();
        if (mime === "pdf" || mime === "application/pdf") mime = "application/pdf";
        else if (!mime.startsWith("image/") && ["png", "jpeg", "jpg", "gif"].includes(mime)) mime = `image/${mime === "jpg" ? "jpeg" : mime}`;
        else if (!mime || mime === "base64" || !mime.includes("/")) mime = "application/pdf";
        const base64 = match[3] || "";
        try {
          const buf = Buffer.from(base64, "base64");
          res.setHeader("Content-Type", mime);
          res.setHeader("Content-Disposition", 'inline; filename="shipping-label.pdf"');
          return res.send(buf);
        } catch {
          return res.status(500).json({ error: "Invalid label data" });
        }
      }
    }
    const isHttpLabel = labelUrl && (labelUrl.startsWith("http://") || labelUrl.startsWith("https://")) && !labelUrl.toLowerCase().includes("tracking");
    if (isHttpLabel) {
      const isApiUrl =
        /api_key|api_key_secure|leopardscourier\.com/i.test(labelUrl);
      if (isApiUrl) {
        try {
          const labelRes = await fetch(labelUrl, { redirect: "follow" });
          if (labelRes.ok) {
            const contentType = labelRes.headers.get("content-type") || "application/pdf";
            const buf = Buffer.from(await labelRes.arrayBuffer());
            res.setHeader("Content-Type", contentType);
            res.setHeader("Content-Disposition", 'inline; filename="shipping-label.pdf"');
            return res.send(buf);
          }
        } catch (e) {
          console.warn("[label] proxy fetch failed, falling back to HTML:", e?.message);
        }
      } else {
        return res.redirect(302, labelUrl);
      }
    }
    if (!c.tracking_number) {
      return res.status(404).json({ error: "No label or tracking for this consignment" });
    }

    const fs = "12px";
    const fwBold = "700";
    const color = "#1a1a1a";
    const row = (label, value) =>
      value
        ? `<div style="margin:3px 0;font-size:${fs};line-height:1.4;"><span style="font-weight:${fwBold};min-width:5em;color:${color}">${escapeHtml(label)}:</span> <span style="color:${color}">${escapeHtml(value)}</span></div>`
        : "";

    let fromName = "Shipper";
    let fromAddress = "";
    let fromCity = "";
    let fromPostal = "";
    let fromCountry = "";
    let toName = "Recipient";
    let toAddress = "";
    let toCity = "";
    let toPostal = "";
    let toCountry = "";
    try {
      const order = await tenantDb.collection("orders").findOne({ _id: c.order_id });
      let company = null;
      if (order?.company_id) {
        company = await tenantDb.collection("companies").findOne({ _id: order.company_id });
      }
      const raw = order?.raw || {};
      const shipping = order?.shipping_address || raw.shipping_address || raw.shippingAddress || {};
      toName = [shipping.first_name, shipping.last_name].filter(Boolean).join(" ") || shipping.name || "Recipient";
      toAddress = shipping.address1 || shipping.address_1 || "";
      toCity = shipping.city || "";
      toPostal = shipping.zip || shipping.postal_code || shipping.postal_code_zip || "";
      toCountry = (shipping.country_code || shipping.country || "").toString().toUpperCase().slice(0, 2) || "";
      fromName = company?.name || "Shipper";
      fromAddress = company?.address1 || company?.address?.address1 || "";
      fromCity = company?.city || company?.address?.city || "";
      fromPostal = company?.postal_code || company?.address?.postal_code || "";
      fromCountry = (company?.country_code || company?.address?.country_code || "").toString().toUpperCase().slice(0, 2) || "";
    } catch (e) {
      console.warn("[label] order/company lookup failed, using defaults:", e?.message);
    }

    const trackingUrl = (c.tracking_url && typeof c.tracking_url === "string" ? c.tracking_url.trim() : "") || "";
    const trackLink =
      trackingUrl && (trackingUrl.startsWith("http://") || trackingUrl.startsWith("https://"))
        ? `<div style="margin-top:6px;"><a href="${escapeHtml(trackingUrl)}" target="_blank" rel="noopener" style="font-size:${fs};color:#2563eb;">Track package</a></div>`
        : "";

    const html = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>Shipping Label</title>
<style>@media print{body{margin:0;padding:.5in;background:#fff;-webkit-print-color-adjust:exact;print-color-adjust:exact}}</style>
</head><body style="font-family:Arial,Helvetica,sans-serif;font-size:${fs};line-height:1.4;color:${color};max-width:4in;margin:.5in;padding:0;background:#fff">
  <div style="font-size:${fs};font-weight:${fwBold};margin:0 0 10px 0;color:${color}">Shipping label</div>
  <div style="margin-bottom:14px">
    <div style="font-size:${fs};font-weight:${fwBold};margin:0 0 5px 0;color:${color}">From</div>
    ${row("Name", fromName)}${row("Address", fromAddress)}${row("City", fromCity)}${row("Postcode", fromPostal)}${row("Country", fromCountry)}
  </div>
  <div style="margin-bottom:14px">
    <div style="font-size:${fs};font-weight:${fwBold};margin:0 0 5px 0;color:${color}">To</div>
    ${row("Name", toName)}${row("Address", toAddress)}${row("City", toCity)}${row("Postcode", toPostal)}${row("Country", toCountry)}
  </div>
  <div style="margin-top:14px;padding-top:8px;border-top:1px solid ${color}">
    <div style="font-size:${fs};font-weight:${fwBold};margin:0 0 3px 0;color:${color}">Tracking</div>
    <div style="font-size:${fs};font-weight:${fwBold};letter-spacing:.04em;color:${color}">${escapeHtml(String(c.tracking_number || ""))}</div>
    ${trackLink}
  </div>
</body></html>`;
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    return res.send(html);
  } catch (err) {
    console.error("[label] consignment label error:", err);
    return res.status(500).json({ error: err.message || "Server error" });
  }
});

// ---------- Carriers (from auth DB, read-only) ----------
/** List carriers - from auth DB */
router.get("/carriers", async (req, res) => {
  try {
    const authDb = await getAuthDb();
    const list = await authDb
      .collection("carriers")
      .find({})
      .sort({ name: 1 })
      .toArray();
    return res.json({
      carriers: list.map((c) => ({
        id: c._id.toString(),
        name: c.name,
        slug: c.slug,
        credentials_schema: c.credentials_schema || [],
        created_at: c.created_at,
        updated_at: c.updated_at,
      })),
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Server error" });
  }
});

// ---------- Carrier integrations (tenant-scoped) ----------
/** List carrier integrations */
router.get("/carrier-integrations", async (req, res) => {
  try {
    const tenantName = req.tenantName;
    if (!(await tenantDbExists(tenantName))) {
      return res.json({ carrier_integrations: [] });
    }
    const tenantDb = await getTenantDb(tenantName);
    const authDb = await getAuthDb();
    const carriersColl = authDb.collection("carriers");
    const list = await tenantDb
      .collection("carrier_integrations")
      .find({})
      .sort({ created_at: -1 })
      .toArray();
    const withCarrier = await Promise.all(
      list.map(async (ci) => {
        const carrierOid = toObjectId(ci.carrier_id);
        const carrier = carrierOid ? await carriersColl.findOne({ _id: carrierOid }) : null;
        return {
          id: ci._id.toString(),
          carrier_id: ci.carrier_id?.toString ? ci.carrier_id.toString() : String(ci.carrier_id ?? ""),
          carrier_name: carrier?.name ?? "Unknown",
          carrier_slug: carrier?.slug || "",
          credentials_schema: carrier?.credentials_schema || [],
          credentials: decryptStoredCredentials(ci.credentials || {}),
          status: ci.status === 1 ? 1 : 0,
          created_at: ci.created_at,
          updated_at: ci.updated_at,
        };
      })
    );
    return res.json({ carrier_integrations: withCarrier });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Server error" });
  }
});

/** Create carrier integration */
router.post("/carrier-integrations", async (req, res) => {
  try {
    const tenantName = req.tenantName;
    const { carrier_id, credentials, status } = req.body || {};
    if (!carrier_id) {
      return res.status(400).json({ error: "carrier_id is required" });
    }
    const authDb = await getAuthDb();
    const carrier = await authDb.collection("carriers").findOne({ _id: new ObjectId(carrier_id) });
    if (!carrier) {
      return res.status(400).json({ error: "Carrier not found" });
    }
    const tenantDb = await getTenantDb(tenantName);
    const carrierIntegrations = tenantDb.collection("carrier_integrations");
    const doc = {
      carrier_id,
      credentials: encryptCredentialTree(credentials || {}),
      status: status === 1 ? 1 : 0,
      created_at: new Date(),
      updated_at: new Date(),
    };
    const result = await carrierIntegrations.insertOne(doc);
    return res.status(201).json({
      id: result.insertedId.toString(),
      carrier_id,
      carrier_name: carrier.name,
      carrier_slug: carrier.slug,
      credentials_schema: carrier.credentials_schema || [],
      credentials: credentials || {},
      status: doc.status,
      created_at: doc.created_at,
      updated_at: doc.updated_at,
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Server error" });
  }
});

/** Update carrier integration */
router.put("/carrier-integrations/:id", async (req, res) => {
  try {
    const tenantName = req.tenantName;
    const { id } = req.params;
    const { credentials, status } = req.body || {};
    let oid;
    try {
      oid = new ObjectId(id);
    } catch {
      return res.status(400).json({ error: "Invalid id" });
    }
    const tenantDb = await getTenantDb(tenantName);
    const carrierIntegrations = tenantDb.collection("carrier_integrations");
    const update = { updated_at: new Date() };
    if (credentials !== undefined) update.credentials = encryptCredentialTree(credentials);
    if (status !== undefined) update.status = status === 1 ? 1 : 0;
    const result = await carrierIntegrations.findOneAndUpdate(
      { _id: oid },
      { $set: update },
      { returnDocument: "after" }
    );
    if (!result) {
      return res.status(404).json({ error: "Carrier integration not found" });
    }
    const authDb = await getAuthDb();
    const carrierOid = toObjectId(result.carrier_id);
    const carrier = carrierOid ? await authDb.collection("carriers").findOne({ _id: carrierOid }) : null;
    return res.json({
      id: result._id.toString(),
      carrier_id: result.carrier_id?.toString ? result.carrier_id.toString() : String(result.carrier_id ?? ""),
      carrier_name: carrier?.name ?? "Unknown",
      carrier_slug: carrier?.slug || "",
      credentials_schema: carrier?.credentials_schema || [],
      credentials: decryptStoredCredentials(result.credentials || {}),
      status: result.status,
      created_at: result.created_at,
      updated_at: result.updated_at,
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Server error" });
  }
});

/** Delete carrier integration */
router.delete("/carrier-integrations/:id", async (req, res) => {
  try {
    const tenantName = req.tenantName;
    const { id } = req.params;
    let oid;
    try {
      oid = new ObjectId(id);
    } catch {
      return res.status(400).json({ error: "Invalid id" });
    }
    const tenantDb = await getTenantDb(tenantName);
    const result = await tenantDb.collection("carrier_integrations").deleteOne({ _id: oid });
    if (result.deletedCount === 0) {
      return res.status(404).json({ error: "Carrier integration not found" });
    }
    return res.status(204).send();
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Server error" });
  }
});

// ---------- Carrier services (from auth DB, read-only; optional ?carrier_id=) ----------
router.get("/carrier-services", async (req, res) => {
  try {
    const authDb = await getAuthDb();
    const carrierId = req.query.carrier_id;
    let filter = {};
    if (carrierId) {
      try {
        filter.carrier_id = new ObjectId(carrierId);
      } catch {
        return res.status(400).json({ error: "Invalid carrier_id" });
      }
    }
    const list = await authDb
      .collection("carrier_services")
      .find(filter)
      .sort({ name: 1 })
      .toArray();
    return res.json({
      carrier_services: list.map((s) => ({
        id: s._id.toString(),
        carrier_id: s.carrier_id.toString(),
        name: s.name,
        code: s.code || "",
        created_at: s.created_at,
        updated_at: s.updated_at,
      })),
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Server error" });
  }
});

// ---------- Carrier integration services (tenant-scoped; services linked to a carrier integration) ----------
/** List carrier integration services; optional ?carrier_integration_id= */
router.get("/carrier-integration-services", async (req, res) => {
  try {
    const tenantName = req.tenantName;
    const carrierIntegrationId = req.query.carrier_integration_id;
    if (!(await tenantDbExists(tenantName))) {
      return res.json({ carrier_integration_services: [] });
    }
    const tenantDb = await getTenantDb(tenantName);
    const authDb = await getAuthDb();
    const servicesColl = authDb.collection("carrier_services");
    const storedList = await tenantDb
      .collection("carrier_integration_services")
      .find({})
      .sort({ created_at: -1 })
      .toArray();
    const list = storedList
      .map((cis) => ({
        ...cis,
        ...decryptStoredCredentials({
          carrier_integration_id: cis.carrier_integration_id,
          carrier_service_id: cis.carrier_service_id,
        }),
      }))
      .filter((cis) => !carrierIntegrationId ||
        String(cis.carrier_integration_id ?? "") === String(carrierIntegrationId));
    const withService = await Promise.all(
      list.map(async (cis) => {
        const svcOid = toObjectId(cis.carrier_service_id);
        const svc = svcOid ? await servicesColl.findOne({ _id: svcOid }) : null;
        return {
          id: cis._id.toString(),
          carrier_integration_id: cis.carrier_integration_id?.toString ? cis.carrier_integration_id.toString() : String(cis.carrier_integration_id ?? ""),
          carrier_service_id: cis.carrier_service_id?.toString ? cis.carrier_service_id.toString() : String(cis.carrier_service_id ?? ""),
          carrier_service_name: svc?.name ?? "Unknown",
          carrier_service_code: svc?.code || "",
          created_at: cis.created_at,
          updated_at: cis.updated_at,
        };
      })
    );
    return res.json({ carrier_integration_services: withService });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Server error" });
  }
});

/** Create carrier integration service */
router.post("/carrier-integration-services", async (req, res) => {
  try {
    const tenantName = req.tenantName;
    const { carrier_integration_id, carrier_service_id } = req.body || {};
    if (!carrier_integration_id || !carrier_service_id) {
      return res.status(400).json({ error: "carrier_integration_id and carrier_service_id are required" });
    }
    const tenantDb = await getTenantDb(tenantName);
    const ci = await tenantDb.collection("carrier_integrations").findOne({ _id: new ObjectId(carrier_integration_id) });
    if (!ci) {
      return res.status(400).json({ error: "Carrier integration not found" });
    }
    const authDb = await getAuthDb();
    const svc = await authDb.collection("carrier_services").findOne({ _id: new ObjectId(carrier_service_id) });
    if (!svc) {
      return res.status(400).json({ error: "Carrier service not found" });
    }
    const coll = tenantDb.collection("carrier_integration_services");
    const links = await coll.find({}).toArray();
    const existing = links.some((link) => {
      const decrypted = decryptStoredCredentials({
        carrier_integration_id: link.carrier_integration_id,
        carrier_service_id: link.carrier_service_id,
      });
      return String(decrypted.carrier_integration_id ?? "") === String(carrier_integration_id) &&
        String(decrypted.carrier_service_id ?? "") === String(carrier_service_id);
    });
    if (existing) {
      return res.status(400).json({ error: "This service is already linked to this carrier integration" });
    }
    const doc = {
      ...encryptCredentialTree({ carrier_integration_id, carrier_service_id }),
      created_at: new Date(),
      updated_at: new Date(),
    };
    const result = await coll.insertOne(doc);
    return res.status(201).json({
      id: result.insertedId.toString(),
      carrier_integration_id,
      carrier_service_id,
      carrier_service_name: svc.name,
      carrier_service_code: svc.code || "",
      created_at: doc.created_at,
      updated_at: doc.updated_at,
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Server error" });
  }
});

/** Update carrier integration service (e.g. extra config later) */
router.put("/carrier-integration-services/:id", async (req, res) => {
  try {
    const tenantName = req.tenantName;
    const { id } = req.params;
    let oid;
    try {
      oid = new ObjectId(id);
    } catch {
      return res.status(400).json({ error: "Invalid id" });
    }
    const tenantDb = await getTenantDb(tenantName);
    const coll = tenantDb.collection("carrier_integration_services");
    const result = await coll.findOneAndUpdate(
      { _id: oid },
      { $set: { updated_at: new Date() } },
      { returnDocument: "after" }
    );
    if (!result) {
      return res.status(404).json({ error: "Carrier integration service not found" });
    }
    const authDb = await getAuthDb();
    const linkIds = decryptStoredCredentials({
      carrier_integration_id: result.carrier_integration_id,
      carrier_service_id: result.carrier_service_id,
    });
    const svcOid = toObjectId(linkIds.carrier_service_id);
    const svc = svcOid ? await authDb.collection("carrier_services").findOne({ _id: svcOid }) : null;
    return res.json({
      id: result._id.toString(),
      carrier_integration_id: linkIds.carrier_integration_id?.toString ? linkIds.carrier_integration_id.toString() : String(linkIds.carrier_integration_id ?? ""),
      carrier_service_id: linkIds.carrier_service_id?.toString ? linkIds.carrier_service_id.toString() : String(linkIds.carrier_service_id ?? ""),
      carrier_service_name: svc?.name ?? "Unknown",
      carrier_service_code: svc?.code || "",
      created_at: result.created_at,
      updated_at: result.updated_at,
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Server error" });
  }
});

/** Delete carrier integration service */
router.delete("/carrier-integration-services/:id", async (req, res) => {
  try {
    const tenantName = req.tenantName;
    const { id } = req.params;
    let oid;
    try {
      oid = new ObjectId(id);
    } catch {
      return res.status(400).json({ error: "Invalid id" });
    }
    const tenantDb = await getTenantDb(tenantName);
    const result = await tenantDb.collection("carrier_integration_services").deleteOne({ _id: oid });
    if (result.deletedCount === 0) {
      return res.status(404).json({ error: "Carrier integration service not found" });
    }
    return res.status(204).send();
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: "Server error" });
  }
});

export default router;
