import type { UnitMapping } from "./conversion.js";

export interface StoreBinding {
  shopDomain: string;
  locationId: string;
  connectPosLocation: string;
  verified: boolean;
  mappings: readonly UnitMapping[];
}

export function identityKeys(m: UnitMapping) {
  return [m.caseSku, m.baseSku]
    .map(
      (s) =>
        "sku:" +
        String(s ?? "")
          .trim()
          .toUpperCase(),
    )
    .concat(
      [m.caseInventoryItemId, m.baseInventoryItemId].map(
        (s) =>
          "id:" +
          String(s ?? "")
            .trim()
            .replace(/^gid:\/\/shopify\/InventoryItem\//, ""),
      ),
    );
}

export function duplicates(mappings: readonly UnitMapping[]) {
  const seen = new Set<string>(),
    repeated = new Set<string>();
  for (const m of mappings)
    for (const key of identityKeys(m)) {
      if (seen.has(key)) repeated.add(key);
      seen.add(key);
    }
  return repeated;
}

export function checkBinding(
  binding: StoreBinding,
  shop: string,
  location: string,
  m: UnitMapping,
) {
  if (
    !binding ||
    binding.verified !== true ||
    !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.myshopify\.com$/.test(shop) ||
    !/^[1-9]\d*$/.test(location) ||
    shop !== binding.shopDomain ||
    location !== binding.locationId ||
    !binding.connectPosLocation?.trim()
  )
    throw new Error("Unverified shop or location mismatch.");
  const ids = [m.caseInventoryItemId, m.baseInventoryItemId];
  if (
    ids.some(
      (id) =>
        typeof id !== "string" ||
        !/^(?:gid:\/\/shopify\/InventoryItem\/)?[1-9]\d*$/.test(id),
    )
  )
    throw new Error("Invalid inventory item ID.");
  if (
    [m.caseSku, m.baseSku].some(
      (s) => typeof s !== "string" || !s.trim() || s !== s.trim(),
    )
  )
    throw new Error("Missing or invalid SKU.");
  const blocked = duplicates(binding.mappings);
  if (
    new Set(identityKeys(m)).size !== 4 ||
    identityKeys(m).some((k) => blocked.has(k))
  )
    throw new Error("Duplicate SKU or inventory item.");
  const allowed = binding.mappings.find((x) => x.caseSku === m.caseSku);
  if (
    !allowed ||
    allowed.enabled === false ||
    m.enabled === false ||
    allowed.baseSku !== m.baseSku ||
    allowed.baseInventoryItemId !== m.baseInventoryItemId ||
    allowed.caseInventoryItemId !== m.caseInventoryItemId ||
    allowed.unitsPerCase !== m.unitsPerCase ||
    allowed.minimumBaseUnits !== m.minimumBaseUnits ||
    allowed.minimumCaseUnits !== m.minimumCaseUnits
  )
    throw new Error("Mapping differs from verified configuration.");
}
