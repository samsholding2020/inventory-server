import {
  previewConversion,
  type ConversionPreview,
  type PreviewRequest,
} from "./conversion-service.js";
import type { UnitMapping } from "./conversion.js";
import { duplicates, identityKeys } from "./safety.js";

export interface BatchSafetyPolicy {
  maxMappingsPerRun?: number;
  maxCasesConvertedPerItem?: number;
  maxAbsoluteUnitDeltaPerItem?: number;
}
export interface BatchPreviewResult {
  previews: ConversionPreview[];
  blocked: Array<{ caseSku: string; reason: string }>;
  summary: {
    mappings: number;
    actionable: number;
    noConversion: number;
    blocked: number;
    caseToBase: number;
    baseToCase: number;
  };
}
export async function previewBatchConversions(
  args: Omit<PreviewRequest, "mapping" | "policy"> & {
    mappings: UnitMapping[];
    policy?: BatchSafetyPolicy;
  },
): Promise<BatchPreviewResult> {
  const maxMappings = args.policy?.maxMappingsPerRun ?? 5000;
  if (
    !Number.isSafeInteger(maxMappings) ||
    maxMappings < 0 ||
    args.mappings.length > maxMappings
  )
    throw new Error(
      `Batch contains ${args.mappings.length} mappings; maximum is ${maxMappings}.`,
    );
  const previews: ConversionPreview[] = [];
  const blocked: BatchPreviewResult["blocked"] = [];
  const repeated = duplicates(args.mappings);
  for (const mapping of args.mappings) {
    try {
      if (identityKeys(mapping).some((key) => repeated.has(key)))
        throw new Error("Duplicate SKU or inventory item in batch.");
      previews.push(await previewConversion({ ...args, mapping }));
    } catch (error) {
      blocked.push({
        caseSku: mapping.caseSku,
        reason: error instanceof Error ? error.message : "Preview failed.",
      });
    }
  }
  return {
    previews,
    blocked,
    summary: {
      mappings: args.mappings.length,
      actionable: previews.filter((p) => p.action !== "NO_CONVERSION").length,
      noConversion: previews.filter((p) => p.action === "NO_CONVERSION").length,
      blocked: blocked.length,
      caseToBase: previews.filter((p) => p.action === "CASE_TO_BASE").length,
      baseToCase: previews.filter((p) => p.action === "BASE_TO_CASE").length,
    },
  };
}
