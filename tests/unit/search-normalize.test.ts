import { describe, expect, it } from "vitest";
import { normalizeSearch } from "@/lib/search-normalize";

// Same cases as the database function private.normalize_search (see 08_catalog_inventory tests).
describe("normalizeSearch", () => {
  it("unifies Arabic letter forms and strips diacritics", () => {
    expect(normalizeSearch("أمريكي")).toBe(normalizeSearch("امريكي"));
    expect(normalizeSearch("إسكندرية")).toBe("اسكندريه");
    expect(normalizeSearch("مُكَسَّرات")).toBe("مكسرات");
    expect(normalizeSearch("مـــكسرات")).toBe("مكسرات");
    expect(normalizeSearch("حلوى")).toBe("حلوي");
    expect(normalizeSearch("مسؤول")).toBe("مسوول");
  });

  it("lowercases Latin and maps Arabic-Indic digits", () => {
    expect(normalizeSearch("Nuts ٢٥٠")).toBe("nuts 250");
  });
});
