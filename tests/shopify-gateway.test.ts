import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqlitePreviewStore } from "../src/memory-preview-store.js";
import {
  previewConversion,
  approveConversion,
} from "../src/conversion-service.js";
import { describe, expect, it } from "vitest";
import {
  ShopifyGraphqlGateway,
  type ShopifyGraphqlTransport,
} from "../src/shopify-gateway.js";
import type { ShopifyAdjustmentPlan } from "../src/shopify-adjustment.js";

class FakeTransport implements ShopifyGraphqlTransport {
  calls: Array<{ query: string; variables: Record<string, unknown> }> = [];

  constructor(private readonly responses: unknown[]) {}

  async request<T>(
    query: string,
    variables: Record<string, unknown>,
  ): Promise<T> {
    this.calls.push({ query, variables });
    const response = this.responses.shift();
    if (!response) throw new Error("No fake response configured.");
    return response as T;
  }
}

describe("ShopifyGraphqlGateway", () => {
  it("reads available inventory for case and base items", async () => {
    const transport = new FakeTransport([
      {
        nodes: [
          {
            id: "gid://shopify/InventoryItem/100",
            inventoryLevel: {
              quantities: [{ name: "available", quantity: 5 }],
            },
          },
          {
            id: "gid://shopify/InventoryItem/200",
            inventoryLevel: {
              quantities: [{ name: "available", quantity: -10 }],
            },
          },
        ],
      },
    ]);
    const gateway = new ShopifyGraphqlGateway(transport);

    const levels = await gateway.readAvailable("1", ["100", "200"]);

    expect(levels).toMatchObject({ "100": 5, "200": -10 });
    expect(transport.calls[0]?.variables).toEqual({
      ids: [
        "gid://shopify/InventoryItem/100",
        "gid://shopify/InventoryItem/200",
      ],
      locationId: "gid://shopify/Location/1",
    });
  });

  it("rejects a raw adjustment without a claimed and approved preview", async () => {
    const transport = new FakeTransport([]);
    const plan: ShopifyAdjustmentPlan = {
      idempotencyKey: "test",
      referenceDocumentUri: "test",
      reason: "correction",
      changes: [],
    };
    await expect(
      new ShopifyGraphqlGateway(transport).apply(plan),
    ).rejects.toThrow("approved preview");
    expect(transport.calls).toHaveLength(0);
  });
  for (const reject of [false, true]) {
    it(
      reject
        ? "surfaces Shopify errors"
        : "submits both changes in a single approved request",
      async () => {
        const dir = mkdtempSync(join(tmpdir(), "mock-gateway-"));
        const store = new SqlitePreviewStore(join(dir, "test.db"));
        try {
          const stock = {
            nodes: ["100", "200"].map((id, i) => ({
              id: "gid://shopify/InventoryItem/" + id,
              inventoryLevel: {
                quantities: [{ name: "available", quantity: i ? 0 : 5 }],
              },
            })),
          };
          const transport = new FakeTransport([
            stock,
            stock,
            {
              inventoryAdjustQuantities: {
                inventoryAdjustmentGroup: reject
                  ? null
                  : {
                      createdAt: "2026-01-01",
                      referenceDocumentUri: "test-reference",
                    },
                userErrors: reject
                  ? [{ message: "Inventory item is not stocked." }]
                  : [],
              },
            },
          ]);
          const shopDomain = "test-shop.myshopify.com",
            locationId = "1";
          const mapping = {
            caseSku: "A-6",
            baseSku: "A",
            caseInventoryItemId: "100",
            baseInventoryItemId: "200",
            unitsPerCase: 6,
          };
          const binding = {
            shopDomain,
            locationId,
            connectPosLocation: "A",
            verified: true,
            mappings: [mapping],
          };
          const gateway = new ShopifyGraphqlGateway(transport, shopDomain);
          const p = await previewConversion({
            gateway,
            store,
            binding,
            shopDomain,
            locationId,
            mapping,
            requestedBy: "test",
          });
          const result = approveConversion({
            gateway,
            store,
            binding,
            previewId: p.previewId,
            authorize: async () => ({
              actor: "manager",
              previewId: p.previewId,
              physicallyVerified: true,
              explicitlyApproved: true,
            }),
          });
          if (reject)
            await expect(result).rejects.toThrow(
              "Inventory item is not stocked",
            );
          else
            expect(await result).toEqual({ transactionId: "test-reference" });
          expect(transport.calls).toHaveLength(3);
          expect(transport.calls[2].variables).toEqual({
            input: {
              reason: "correction",
              name: "available",
              referenceDocumentUri: p.adjustmentPlan?.referenceDocumentUri,
              changes: [
                {
                  inventoryItemId: "gid://shopify/InventoryItem/100",
                  locationId: "gid://shopify/Location/1",
                  delta: -1,
                },
                {
                  inventoryItemId: "gid://shopify/InventoryItem/200",
                  locationId: "gid://shopify/Location/1",
                  delta: 6,
                },
              ],
            },
          });
        } finally {
          store.close();
          rmSync(dir, { recursive: true, force: true });
        }
      },
    );
  }
});
