import Papa from "papaparse";
import { describe, expect, it } from "vitest";
import { CSV_FORMULA } from "@/features/import-export/columns";

// Round-trip one row through the export's CSV writer and back.
const roundTrip = (cells: string[]) =>
  Papa.parse<string[]>(Papa.unparse([cells], { escapeFormulae: CSV_FORMULA })).data[0];

describe("CSV export formula escaping", () => {
  it("neutralises cells Excel would execute", () => {
    expect(roundTrip(['=HYPERLINK("https://x","y")', "+cmd", "@SUM(A1)", "-cmd"])).toEqual([
      `'=HYPERLINK("https://x","y")`,
      "'+cmd",
      "'@SUM(A1)",
      "'-cmd",
    ]);
  });

  it("keeps negative numbers and ordinary text intact so the file re-imports", () => {
    const cells = ["-3", "-0.5", "لوز", "NUT-ALM", "480.5"];
    expect(roundTrip(cells)).toEqual(cells);
  });
});
