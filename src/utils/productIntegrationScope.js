export function normalizeProductIntegrationScope(scope, integrationSlugs) {
  if (scope === "all" || scope === "selected") return scope;
  return Array.isArray(integrationSlugs) && integrationSlugs.length > 0 ? "selected" : "all";
}

export function shouldSyncProductToPlatform(product, platform) {
  const slugs = Array.isArray(product?.integration_slugs)
    ? product.integration_slugs.filter((slug) => typeof slug === "string")
    : [];
  const scope = normalizeProductIntegrationScope(product?.integration_scope, slugs);
  return scope === "all" || slugs.includes(platform);
}

export function shouldAutoPushProductToPlatform(product, platform, alreadyLinked = false) {
  const productOrigin = String(
    product?.product_origin || product?.imported_from || ""
  ).trim().toLowerCase();
  const source = String(product?.source || "").trim().toLowerCase();
  const origin =
    productOrigin === "local"
      ? ""
      : productOrigin || (["shopify", "daraz"].includes(source) ? source : "");

  if (!alreadyLinked && ["shopify", "daraz"].includes(origin) && origin !== platform) {
    return false;
  }
  return shouldSyncProductToPlatform(product, platform);
}
