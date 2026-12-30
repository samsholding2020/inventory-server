import { describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  approveConversion,
  previewConversion,
  type Approval,
  type ConversionPreview,
} from "../src/conversion-service.js";
import {
  MemoryPreviewStore,
  SqlitePreviewStore,
} from "../src/memory-preview-store.js";
import { previewBatchConversions } from "../src/batch-conversion.js";

const mapping = {
  caseSku: "RED-6",
  baseSku: "RED",
  unitsPerCase: 6,
  caseInventoryItemId: "101",
  baseInventoryItemId: "102",
};
const binding = {
  shopDomain: "test-shop.myshopify.com",
  locationId: "1",
  connectPosLocation: "A",
  verified: true,
  mappings: [mapping],
};
function setup(store = new MemoryPreviewStore()) {
  const levels: Record<string, number> = { "101": 5, "102": 0 };
  const gateway = {
    readAvailable: vi.fn(async () => levels),
    apply: vi.fn(async () => ({ transactionId: "test-1" })),
  };
  const args = {
    store,
    gateway,
    binding,
    shopDomain: binding.shopDomain,
    locationId: "1",
    mapping,
    requestedBy: "cashier",
  };
  const make = () => previewConversion(args);
  const approve = (p: ConversionPreview, overrides: Partial<Approval> = {}) =>
    approveConversion({
      store,
      gateway,
      binding,
      previewId: p.previewId,
      authorize: async () => ({
        actor: "manager",
        previewId: p.previewId,
        explicitlyApproved: true,
        physicallyVerified: true,
        ...overrides,
      }),
    });
  return { args, levels, gateway, make, approve, store };
}
describe("controlled conversions", () => {
  it("previews without writing, then audits a single approved change", async () => {
    const s = setup(),
      p = await s.make();
    expect(s.gateway.apply).not.toHaveBeenCalled();
    expect(p.adjustmentPlan?.changes.map((c) => c.delta)).toEqual([-1, 6]);
    expect(await s.approve(p)).toEqual({ transactionId: "test-1" });
    await expect(s.approve(p)).rejects.toThrow("already applied");
    expect(s.store.events().map((e) => [e.event, e.user_id])).toEqual([
      ["preview", "cashier"],
      ["applying", "manager"],
      ["applied", "manager"],
    ]);
    expect(s.gateway.apply).toHaveBeenCalledOnce();
  });
  it("blocks stale previews", async () => {
    const s = setup(),
      p = await s.make();
    s.levels["102"] = 5;
    await expect(s.approve(p)).rejects.toThrow("changed after preview");
    expect(s.gateway.apply).not.toHaveBeenCalled();
  });
  it("requires count and approval tied to this preview", async () => {
    const s = setup(),
      p = await s.make();
    for (const x of [
      { physicallyVerified: false },
      { explicitlyApproved: false },
      { actor: "" },
      { previewId: "other" },
    ])
      await expect(s.approve(p, x)).rejects.toThrow("approval");
    expect(s.gateway.apply).not.toHaveBeenCalled();
  });
  it("allows only one competing approval", async () => {
    const s = setup(),
      p = await s.make();
    const result = await Promise.allSettled([s.approve(p), s.approve(p)]);
    expect(result.filter((x) => x.status === "fulfilled")).toHaveLength(1);
    expect(s.gateway.apply).toHaveBeenCalledOnce();
  });
  it("rejects duplicates, missing SKUs, wrong stores and unverified mappings before reading", async () => {
    const s = setup();
    for (const change of [
      { mapping: { ...mapping, caseSku: "" } },
      { mapping: { ...mapping, caseSku: "RED" } },
      {
        mapping: {
          ...mapping,
          caseInventoryItemId: "gid://shopify/InventoryItem/102",
        },
      },
      { mapping: { ...mapping, unitsPerCase: 4 } },
      { shopDomain: "wrong.myshopify.com" },
      { locationId: "2" },
      { binding: { ...binding, verified: false } },
      { binding: { ...binding, mappings: [mapping, mapping] } },
    ])
      await expect(
        previewConversion({ ...s.args, ...change }),
      ).rejects.toThrow();
    expect(s.gateway.readAvailable).not.toHaveBeenCalled();
  });
  it("never saves blocked previews, including duplicated batch rows", async () => {
    const s = setup();
    const r = await previewBatchConversions({
      ...s.args,
      mappings: [mapping],
      policy: { maxCasesConvertedPerItem: 0 },
    });
    expect(r.blocked).toHaveLength(1);
    const dup = await previewBatchConversions({
      ...s.args,
      mappings: [mapping, mapping],
    });
    expect(dup.blocked).toHaveLength(2);
    s.levels["102"] = -1;
    await expect(s.make()).rejects.toThrow("Negative");
    delete s.levels["102"];
    await expect(s.make()).rejects.toThrow("integer");
    expect(s.store.events()).toHaveLength(0);
  });
  it("retains an uncertain write reservation across restart and new previews", async () => {
    const dir = mkdtempSync(join(tmpdir(), "inventory-test-")),
      path = join(dir, "store.db");
    try {
      const s = setup(new SqlitePreviewStore(path)),
        p = await s.make();
      s.gateway.apply.mockRejectedValueOnce(new Error("transport timeout"));
      await expect(s.approve(p)).rejects.toThrow("timeout");
      s.store.close();
      const restarted = setup(new SqlitePreviewStore(path));
      await expect(restarted.approve(p)).rejects.toThrow("reconciliation");
      await expect(restarted.approve(await restarted.make())).rejects.toThrow(
        "reconciliation",
      );
      expect(restarted.gateway.apply).not.toHaveBeenCalled();
      restarted.store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it("invalidates overlapping previews but keeps independent batch items usable", async () => {
    const s = setup();
    const other = {
      ...mapping,
      caseSku: "PINK-6",
      baseSku: "PINK",
      caseInventoryItemId: "103",
      baseInventoryItemId: "104",
    };
    Object.assign(s.levels, { "103": 2, "104": 0 });
    const both = { ...binding, mappings: [mapping, other] };
    const batch = await previewBatchConversions({
      ...s.args,
      binding: both,
      mappings: [mapping, other],
    });
    const duplicate = await s.make();
    await s.approve(batch.previews[0]);
    await expect(s.approve(duplicate)).rejects.toThrow("invalidated");
    const previewId = batch.previews[1].previewId;
    await approveConversion({
      ...s.args,
      binding: both,
      previewId,
      authorize: async () => ({
        actor: "manager",
        previewId,
        explicitlyApproved: true,
        physicallyVerified: true,
      }),
    });
    expect(s.gateway.apply).toHaveBeenCalledTimes(2);
  });
  it("blocks expired previews even if stock has not changed", async () => {
    const s = setup(),
      p = await s.make();
    const spy = vi
      .spyOn(Date, "now")
      .mockReturnValue(Date.parse(p.capturedAt) + 300001);
    try {
      await expect(s.approve(p)).rejects.toThrow("expired");
    } finally {
      spy.mockRestore();
    }
    expect(s.gateway.apply).not.toHaveBeenCalled();
  });
  it("persists successful approvals across process restarts", async () => {
    const dir = mkdtempSync(join(tmpdir(), "inventory-done-")),
      path = join(dir, "store.db");
    try {
      const initial = setup(new SqlitePreviewStore(path)),
        p = await initial.make();
      await initial.approve(p);
      initial.store.close();
      const later = setup(new SqlitePreviewStore(path));
      await expect(later.approve(p)).rejects.toThrow("already applied");
      expect(later.gateway.apply).not.toHaveBeenCalled();
      expect(later.store.events().at(-1)?.transaction_id).toBe("test-1");
      later.store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
