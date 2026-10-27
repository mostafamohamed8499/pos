import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import ar from "@/messages/ar.json";
import en from "@/messages/en.json";
import { formatDateTime, formatNumber } from "@/lib/format";

// Product rule: Western digits (0-9) everywhere, including the Arabic UI.
const ARABIC_INDIC = /[٠-٩۰-۹٫٬]/;

function leaves(obj: unknown, path = ""): Array<[string, string]> {
  if (typeof obj === "string") return [[path, obj]];
  return Object.entries(obj as Record<string, unknown>).flatMap(([k, v]) =>
    leaves(v, path ? `${path}.${k}` : k),
  );
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) return sourceFiles(full);
    return /\.(ts|tsx)$/.test(name) ? [full] : [];
  });
}

describe("Western digits", () => {
  it.each([
    ["ar", ar],
    ["en", en],
  ])("%s messages contain no Arabic-Indic digits", (_locale, messages) => {
    const offenders = leaves(messages).filter(([, text]) => ARABIC_INDIC.test(text));
    expect(offenders).toEqual([]);
  });

  it.each([
    ["ar", ar],
    ["en", en],
  ])("%s messages never format numbers themselves (no ICU '#')", (_locale, messages) => {
    // ICU '#' formats with the runtime's default digits for the locale, which vary by
    // device. Pass a pre-formatted string from formatNumber() instead.
    const offenders = leaves(messages).filter(([, text]) => /plural|selectordinal/.test(text) && text.includes("#"));
    expect(offenders).toEqual([]);
  });

  it("formatters use Western digits in Arabic", () => {
    expect(formatNumber(1234.5, "ar")).toBe("1,234.5");
    expect(formatDateTime("2026-10-27T10:00:00Z", "ar", { dateStyle: "short" })).not.toMatch(ARABIC_INDIC);
  });

  it("no source file calls Intl formatters without intlLocale()", () => {
    const allowed = new Set(["src/i18n/config.ts"]);
    const offenders = sourceFiles("src")
      .filter((f) => !f.startsWith("src/components/ui/") && !allowed.has(f))
      .filter((f) => {
        const src = readFileSync(f, "utf8");
        return /new Intl\.(NumberFormat|DateTimeFormat)\(|toLocale(String|DateString|TimeString)\(/.test(src) &&
          !src.includes("intlLocale(");
      });
    expect(offenders).toEqual([]);
  });
});
