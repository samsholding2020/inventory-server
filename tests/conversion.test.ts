import { describe, expect, it } from "vitest";
import { calculateUnitConversion } from "../src/conversion.js";

describe("calculateUnitConversion", () => {
  it("blocks negative stock pending investigation", () => {
    expect(() =>
      calculateUnitConversion({ caseQty: 5, baseQty: -3, unitsPerCase: 12 }),
    ).toThrow("Negative");
    expect(() =>
      calculateUnitConversion({ caseQty: -1, baseQty: 12, unitsPerCase: 12 }),
    ).toThrow("Negative");
  });
  it("opens multiple cases when the minimum requires it", () => {
    expect(
      calculateUnitConversion({
        caseQty: 10,
        baseQty: 0,
        minimumBaseUnits: 81,
        unitsPerCase: 24,
      }),
    ).toMatchObject({
      action: "CASE_TO_BASE",
      newCaseQty: 6,
      newBaseQty: 96,
      casesConverted: 4,
    });
  });
  for (const size of [4, 6, 12]) {
    it("conserves units in both directions for pack " + size, () => {
      for (const cases of [0, 1, 3])
        for (const units of [0, 1, 7, 24, 75]) {
          const r = calculateUnitConversion({
            caseQty: cases,
            baseQty: units,
            unitsPerCase: size,
          });
          expect(r.newCaseQty * size + r.newBaseQty).toBe(cases * size + units);
        }
    });
  }
  it("leaves zero stock unchanged", () => {
    expect(
      calculateUnitConversion({ caseQty: 0, baseQty: 0, unitsPerCase: 6 })
        .action,
    ).toBe("NO_CONVERSION");
  });

  it("creates cases and retains one base unit", () => {
    expect(
      calculateUnitConversion({ caseQty: 0, baseQty: 100, unitsPerCase: 12 }),
    ).toMatchObject({
      action: "BASE_TO_CASE",
      newCaseQty: 8,
      newBaseQty: 4,
      casesConverted: 8,
    });
  });

  it("does not create cases while case stock exists under spreadsheet mode", () => {
    expect(
      calculateUnitConversion({ caseQty: 1, baseQty: 100, unitsPerCase: 12 }),
    ).toMatchObject({ action: "NO_CONVERSION" });
  });

  it("supports configurable base-to-case conversion when cases exist", () => {
    expect(
      calculateUnitConversion({
        caseQty: 1,
        baseQty: 150,
        unitsPerCase: 50,
        minimumBaseUnits: 1,
        allowBaseToCaseWhenCasesExist: true,
      }),
    ).toMatchObject({
      action: "BASE_TO_CASE",
      newCaseQty: 3,
      newBaseQty: 50,
      casesConverted: 2,
    });
  });

  it("rejects invalid case size", () => {
    expect(() =>
      calculateUnitConversion({ caseQty: 1, baseQty: 1, unitsPerCase: 0 }),
    ).toThrow("unitsPerCase must be greater than zero");
  });
});
