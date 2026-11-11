import { z } from "zod";

// Per-register printer settings (registers.print_settings, validated by private.valid_print_settings).
// The database keeps snake_case keys, every one optional; the app works with the filled-in shape.

export type PaperWidth = 58 | 80;

export type PrintSettings = {
  paperWidth: PaperWidth;
  autoCut: boolean;
  /** Sale and return receipts; reports and slips always print once. */
  copies: 1 | 2 | 3;
  drawerEnabled: boolean;
  /** Connector pin the drawer's solenoid is wired to (ESC p m: pin 2 → m=0, pin 5 → m=1). */
  drawerPin: 2 | 5;
  drawerPulseMs: number;
  showLogo: boolean;
  /** A small 1-bit PNG data URL, made in the browser at upload. */
  logo: string | null;
  /** Overrides the branch's receipt footer on this register. */
  footer: string | null;
};

export const DEFAULT_PRINT_SETTINGS: PrintSettings = {
  paperWidth: 80,
  autoCut: true,
  copies: 1,
  drawerEnabled: true,
  drawerPin: 2,
  drawerPulseMs: 100,
  showLogo: true,
  logo: null,
  footer: null,
};

/** Printable dots at 203 dpi: 72 mm of an 80 mm roll, 48 mm of a 58 mm roll. */
export const PRINT_DOTS: Record<PaperWidth, number> = { 80: 576, 58: 384 };
export const PRINT_MM: Record<PaperWidth, number> = { 80: 72, 58: 48 };

export const LOGO_MAX_CHARS = 44000;
export const LOGO_MAX_WIDTH = 384;
export const LOGO_MAX_HEIGHT = 200;

export const printSettingsSchema = z.object({
  paper_width: z.union([z.literal(58), z.literal(80)]),
  auto_cut: z.boolean(),
  copies: z.union([z.literal(1), z.literal(2), z.literal(3)]),
  drawer_enabled: z.boolean(),
  drawer_pin: z.union([z.literal(2), z.literal(5)]),
  drawer_pulse_ms: z.number().int().min(50).max(500),
  show_logo: z.boolean(),
  logo: z
    .string()
    .max(LOGO_MAX_CHARS)
    .regex(/^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/)
    .nullable(),
  footer: z.string().trim().max(300).nullable(),
});

export type PrintSettingsRow = z.infer<typeof printSettingsSchema>;

/** Whatever the database (or an older till cache) holds → a complete settings object. */
export function parsePrintSettings(raw: unknown): PrintSettings {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const d = DEFAULT_PRINT_SETTINGS;
  const bool = (v: unknown, fallback: boolean) => (typeof v === "boolean" ? v : fallback);
  const pulse = typeof r.drawer_pulse_ms === "number" ? Math.round(r.drawer_pulse_ms) : d.drawerPulseMs;
  return {
    paperWidth: r.paper_width === 58 ? 58 : 80,
    autoCut: bool(r.auto_cut, d.autoCut),
    copies: r.copies === 2 || r.copies === 3 ? r.copies : 1,
    drawerEnabled: bool(r.drawer_enabled, d.drawerEnabled),
    drawerPin: r.drawer_pin === 5 ? 5 : 2,
    drawerPulseMs: Math.min(500, Math.max(50, pulse)),
    showLogo: bool(r.show_logo, d.showLogo),
    logo: typeof r.logo === "string" && r.logo.startsWith("data:image/png;base64,") ? r.logo : null,
    footer: typeof r.footer === "string" && r.footer.trim() ? r.footer : null,
  };
}

export function printSettingsToRow(s: PrintSettings): PrintSettingsRow {
  return {
    paper_width: s.paperWidth,
    auto_cut: s.autoCut,
    copies: s.copies,
    drawer_enabled: s.drawerEnabled,
    drawer_pin: s.drawerPin,
    drawer_pulse_ms: s.drawerPulseMs,
    show_logo: s.showLogo,
    logo: s.logo,
    footer: s.footer?.trim() || null,
  };
}
