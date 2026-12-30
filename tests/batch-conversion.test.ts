import { describe, expect, it } from "vitest";
import { previewBatchConversions } from "../src/batch-conversion.js";
import { MemoryPreviewStore } from "../src/memory-preview-store.js";
import type { InventoryGateway } from "../src/conversion-service.js";
import type { ShopifyAdjustmentPlan } from "../src/shopify-adjustment.js";

function gateway(levels: Record<string, number>): InventoryGateway {
  return {
    async readAvailable(_locationId, ids) {
      return Object.fromEntries(ids.map((id) => [id, levels[id]]));
    },
    async apply(_plan: ShopifyAdjustmentPlan) {
      return { transactionId: "unused" };
    },
  };
}

const mappings = [
  {
    baseSku: "7577",
    caseSku: "7577case/72",
    unitsPerCase: 72,
    baseInventoryItemId: "102",
    caseInventoryItemId: "101",
  },
  {
    baseSku: "29991",
    caseSku: "29991case/50",
    unitsPerCase: 50,
    baseInventoryItemId: "104",
    caseInventoryItemId: "103",
  },
];

describe("previewBatchConversions", () => {
  it("summarizes case-to-base and base-to-case actions", async () => {
    const result = await previewBatchConversions({
      gateway: gateway({
        "101": 5,
        "102": 0,
        "103": 0,
        "104": 121,
      }),
      store: new MemoryPreviewStore(),
      requestedBy: "tester",
      binding: {
        shopDomain: "test-shop.myshopify.com",
        locationId: "1",
        connectPosLocation: "A",
        verified: true,
        mappings,
      },
      shopDomain: "test-shop.myshopify.com",
      locationId: "1",
      mappings,
    });

    expect(result.summary).toMatchObject({
      mappings: 2,
      actionable: 2,
      caseToBase: 1,
      baseToCase: 1,
      blocked: 0,
    });
  });

  it("blocks an item that exceeds the unit adjustment limit", async () => {
    const result = await previewBatchConversions({
      gateway: gateway({
        "101": 10,
        "102": 0,
        "103": 0,
        "104": 1,
      }),
      store: new MemoryPreviewStore(),
      requestedBy: "tester",
      binding: {
        shopDomain: "test-shop.myshopify.com",
        locationId: "1",
        connectPosLocation: "A",
        verified: true,
        mappings,
      },
      shopDomain: "test-shop.myshopify.com",
      locationId: "1",
      mappings,
      policy: { maxAbsoluteUnitDeltaPerItem: 50 },
    });

    expect(result.blocked).toHaveLength(1);
    expect(result.blocked[0]?.caseSku).toBe("7577case/72");
    expect(result.summary.blocked).toBe(1);
  });

  it("rejects a batch larger than the configured maximum", async () => {
    await expect(
      previewBatchConversions({
        gateway: gateway({}),
        store: new MemoryPreviewStore(),
        requestedBy: "tester",
        binding: {
          shopDomain: "test-shop.myshopify.com",
          locationId: "1",
          connectPosLocation: "A",
          verified: true,
          mappings,
        },
        shopDomain: "test-shop.myshopify.com",
        locationId: "1",
        mappings,
        policy: { maxMappingsPerRun: 1 },
      }),
    ).rejects.toThrow("maximum is 1");
  });
});
