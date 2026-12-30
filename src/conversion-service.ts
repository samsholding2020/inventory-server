import { randomUUID } from "node:crypto";
import { calculateUnitConversion, type UnitMapping } from "./conversion.js";
import {
  buildShopifyAdjustmentPlan,
  type ShopifyAdjustmentPlan,
} from "./shopify-adjustment.js";
import { checkBinding, type StoreBinding } from "./safety.js";

export interface InventorySnapshot {
  shopDomain: string;
  locationId: string;
  mapping: UnitMapping;
  caseQty: number;
  baseQty: number;
  capturedAt: string;
}

export interface ConversionPreview extends InventorySnapshot {
  previewId: string;
  requestedBy: string;
  connectPosLocation: string;
  action: "CASE_TO_BASE" | "BASE_TO_CASE" | "NO_CONVERSION";
  casesConverted: number;
  newCaseQty: number;
  newBaseQty: number;
  reason: string;
  adjustmentPlan: ShopifyAdjustmentPlan | null;
}

export interface InventoryGateway {
  readAvailable(
    locationId: string,
    inventoryItemIds: string[],
  ): Promise<Record<string, number>>;
  apply(plan: ShopifyAdjustmentPlan): Promise<{ transactionId: string }>;
}

export interface PreviewStore {
  readonly durable: boolean;
  save(preview: ConversionPreview): Promise<void>;
  get(previewId: string): Promise<ConversionPreview | null>;
  claim(id: string, actor: string): Promise<void>;
  finish(
    id: string,
    status: "applied" | "stale",
    transactionId: string | null,
  ): Promise<void>;
}
export interface PreviewRequest {
  gateway: InventoryGateway;
  store: PreviewStore;
  binding: StoreBinding;
  requestedBy: string;
  shopDomain: string;
  locationId: string;
  mapping: UnitMapping;
  allowBaseToCaseWhenCasesExist?: boolean;
  policy?: {
    maxCasesConvertedPerItem?: number;
    maxAbsoluteUnitDeltaPerItem?: number;
  };
}
export async function previewConversion(
  args: PreviewRequest,
): Promise<ConversionPreview> {
  const { gateway, store, locationId, shopDomain, requestedBy } = args;
  const mapping = structuredClone(args.mapping);
  checkBinding(args.binding, shopDomain, locationId, mapping);
  const connectPosLocation = args.binding.connectPosLocation;
  if (!requestedBy?.trim()) throw new Error("Requester required.");
  const levels = await gateway.readAvailable(locationId, [
    mapping.caseInventoryItemId,
    mapping.baseInventoryItemId,
  ]);
  const caseQty = levels[mapping.caseInventoryItemId],
    baseQty = levels[mapping.baseInventoryItemId];
  const result = calculateUnitConversion({
    caseQty,
    baseQty,
    unitsPerCase: mapping.unitsPerCase,
    minimumBaseUnits: mapping.minimumBaseUnits,
    minimumCaseUnits: mapping.minimumCaseUnits,
    allowBaseToCaseWhenCasesExist: args.allowBaseToCaseWhenCasesExist,
  });
  for (const [limit, value] of [
    [args.policy?.maxCasesConvertedPerItem, result.casesConverted],
    [
      args.policy?.maxAbsoluteUnitDeltaPerItem,
      Math.abs(result.newBaseQty - baseQty),
    ],
  ] as const) {
    if (
      limit !== undefined &&
      (!Number.isSafeInteger(limit) || limit < 0 || value > limit)
    )
      throw new Error("Conversion exceeds safety limit or invalid limit.");
  }
  const previewId = randomUUID();
  const adjustmentPlan = buildShopifyAdjustmentPlan({
    shopDomain,
    locationId,
    mapping,
    currentCaseQty: caseQty,
    currentBaseQty: baseQty,
    conversion: result,
    runId: previewId,
  });
  const preview = {
    previewId,
    shopDomain,
    locationId,
    connectPosLocation,
    requestedBy,
    mapping,
    caseQty,
    baseQty,
    capturedAt: new Date().toISOString(),
    ...result,
    adjustmentPlan,
  };
  await store.save(preview);
  return preview;
}

export interface Approval {
  previewId: string;
  actor: string;
  physicallyVerified: boolean;
  explicitlyApproved: boolean;
}
const permits = new WeakMap<
  ShopifyAdjustmentPlan,
  { shop: string; durable: boolean }
>();
// A raw gateway call cannot bypass the preview, claim or approval checks.
export function consumePermit(plan: ShopifyAdjustmentPlan, shopDomain: string) {
  const permit = permits.get(plan);
  permits.delete(plan);
  if (!permit?.durable || permit.shop !== shopDomain)
    throw new Error(
      "Shopify requires an approved preview, matching shop and durable store.",
    );
}

export async function approveConversion(args: {
  gateway: InventoryGateway;
  store: PreviewStore;
  previewId: string;
  binding: StoreBinding;
  // Supplied by the trusted host, never deserialized from a client request.
  authorize: (preview: ConversionPreview) => Promise<Approval>;
}): Promise<{ transactionId: string }> {
  const { store, gateway, previewId } = args;
  const p = await store.get(previewId);
  if (!p || p.previewId !== previewId || !p.adjustmentPlan)
    throw new Error("No actionable preview.");
  checkBinding(args.binding, p.shopDomain, p.locationId, p.mapping);
  if (args.binding.connectPosLocation !== p.connectPosLocation)
    throw new Error("Location mapping changed.");
  const approval = await args.authorize(structuredClone(p));
  if (
    !approval?.actor?.trim() ||
    approval.previewId !== previewId ||
    approval.physicallyVerified !== true ||
    approval.explicitlyApproved !== true
  )
    throw new Error(
      "Physical count and explicit human approval required for this preview.",
    );
  const expected = buildShopifyAdjustmentPlan({
    shopDomain: p.shopDomain,
    locationId: p.locationId,
    mapping: p.mapping,
    currentCaseQty: p.caseQty,
    currentBaseQty: p.baseQty,
    conversion: p,
    runId: p.previewId,
  });
  if (
    !expected ||
    JSON.stringify(expected) !== JSON.stringify(p.adjustmentPlan) ||
    ![p.caseQty, p.baseQty, p.newCaseQty, p.newBaseQty, p.casesConverted].every(
      (x) => Number.isSafeInteger(x) && x >= 0,
    ) ||
    p.casesConverted !== Math.abs(p.newCaseQty - p.caseQty) ||
    (p.newCaseQty - p.caseQty) * p.mapping.unitsPerCase !==
      p.baseQty - p.newBaseQty
  )
    throw new Error("Invalid or altered adjustment plan.");
  await store.claim(previewId, approval.actor);
  try {
    const current = await gateway.readAvailable(p.locationId, [
      p.mapping.caseInventoryItemId,
      p.mapping.baseInventoryItemId,
    ]);
    const age = Date.now() - Date.parse(p.capturedAt);
    if (!Number.isFinite(age) || age < 0 || age > 300000)
      throw new Error("Preview expired.");
    if (
      current[p.mapping.caseInventoryItemId] !== p.caseQty ||
      current[p.mapping.baseInventoryItemId] !== p.baseQty
    )
      throw new Error(
        "Inventory changed after preview. Generate a new preview before approval.",
      );
  } catch (error) {
    await store.finish(previewId, "stale", null);
    throw error;
  }
  permits.set(p.adjustmentPlan, { shop: p.shopDomain, durable: store.durable });
  // From here on, any failure leaves the reservation open for reconciliation.
  try {
    const applied = await gateway.apply(p.adjustmentPlan);
    if (!applied?.transactionId?.trim())
      throw new Error("Missing transaction evidence.");
    await store.finish(previewId, "applied", applied.transactionId);
    return applied;
  } finally {
    permits.delete(p.adjustmentPlan);
  }
}
