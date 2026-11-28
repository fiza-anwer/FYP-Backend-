import assert from "node:assert/strict";
import test from "node:test";
import {
  normalizeProductIntegrationScope,
  shouldAutoPushProductToPlatform,
  shouldSyncProductToPlatform,
} from "./productIntegrationScope.js";

test("selected platform scope only allows the selected platforms", () => {
  const product = { integration_scope: "selected", integration_slugs: ["shopify"] };
  assert.equal(shouldSyncProductToPlatform(product, "shopify"), true);
  assert.equal(shouldSyncProductToPlatform(product, "daraz"), false);
});

test("selected scope with no platforms does not publish to any channel", () => {
  const product = { integration_scope: "selected", integration_slugs: [] };
  assert.equal(shouldSyncProductToPlatform(product, "shopify"), false);
  assert.equal(shouldSyncProductToPlatform(product, "daraz"), false);
});

test("both selected platforms are allowed and legacy products retain all-platform behavior", () => {
  const both = { integration_scope: "selected", integration_slugs: ["shopify", "daraz"] };
  const legacy = { integration_slugs: [] };
  assert.equal(shouldSyncProductToPlatform(both, "shopify"), true);
  assert.equal(shouldSyncProductToPlatform(both, "daraz"), true);
  assert.equal(shouldSyncProductToPlatform(legacy, "shopify"), true);
  assert.equal(shouldSyncProductToPlatform(legacy, "daraz"), true);
  assert.equal(normalizeProductIntegrationScope(undefined, ["daraz"]), "selected");
});

test("imported channel products are not automatically pushed to the other channel", () => {
  const fromShopify = { product_origin: "shopify", integration_scope: "all" };
  const fromDaraz = {
    product_origin: "daraz",
    source: "shopify",
    integration_scope: "all",
  };

  assert.equal(shouldAutoPushProductToPlatform(fromShopify, "daraz"), false);
  assert.equal(shouldAutoPushProductToPlatform(fromShopify, "shopify"), true);
  assert.equal(shouldAutoPushProductToPlatform(fromShopify, "daraz", true), true);
  assert.equal(shouldAutoPushProductToPlatform(fromDaraz, "shopify"), false);
  assert.equal(shouldAutoPushProductToPlatform(fromDaraz, "daraz"), true);
  assert.equal(shouldSyncProductToPlatform(fromShopify, "daraz"), true);
});

test("automatic publishing still allows local products and protects legacy imports", () => {
  const localProduct = {
    product_origin: "local",
    source: "shopify",
    integration_scope: "all",
  };
  const legacyDarazImport = { source: "daraz", integration_scope: "all" };

  assert.equal(shouldAutoPushProductToPlatform(localProduct, "daraz"), true);
  assert.equal(shouldAutoPushProductToPlatform(legacyDarazImport, "shopify"), false);
});
