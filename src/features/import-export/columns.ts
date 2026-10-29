// One definition for the import template, import parsing and product export, so
// export → edit in Excel → import always round-trips.
// Header keys are stable English identifiers (not translated) so files work in either UI language.

export const PRODUCT_COLUMNS = [
  "name_ar",
  "name_en",
  "variant_ar",
  "variant_en",
  "category",
  "sell_by",
  "price",
  "price_per_kg",
  "cost",
  "sku",
  "barcode",
  "scale_plu",
  "low_stock",
  "stock",
  "active",
] as const;

export type ProductColumn = (typeof PRODUCT_COLUMNS)[number];
export const REQUIRED_COLUMNS: ProductColumn[] = ["name_ar", "sell_by"];
export const MAX_IMPORT_ROWS = 5000;

/** CSV cells Excel would run as a formula: = + @ tab CR, or "-" not followed by a digit. */
export const CSV_FORMULA = /^(?:[=+@\t\r]|-(?!\d))/;

/** Raw cells of one data row, keyed by column, plus its 1-based spreadsheet row number. */
export type RawRow = {
  row: number;
  cells: Partial<Record<ProductColumn, string>>;
  /** Code columns Excel stored as numbers (leading zeros may already be lost). */
  numeric?: Array<"barcode" | "sku">;
};

export const TEMPLATE_EXAMPLES: Array<Partial<Record<ProductColumn, string>>> = [
  {
    name_ar: "لوز محمص",
    name_en: "Roasted almonds",
    category: "مكسرات",
    sell_by: "weight",
    price_per_kg: "480",
    cost: "380",
    sku: "NUT-ALM",
    scale_plu: "101",
    low_stock: "2",
    stock: "25",
    active: "yes",
  },
  {
    name_ar: "مياه معدنية 600 مل",
    name_en: "Mineral water 600 ml",
    category: "مشروبات",
    sell_by: "unit",
    price: "7",
    cost: "4.5",
    sku: "DRK-WTR-600",
    barcode: "6224000000011",
    low_stock: "24",
    stock: "120",
    active: "yes",
  },
];

/** Column help for the template's "instructions" sheet: [column, Arabic, English]. */
export const COLUMN_HELP: Array<[ProductColumn, string, string]> = [
  ["name_ar", "اسم المنتج بالعربي (مطلوب)", "Product name in Arabic (required)"],
  ["name_en", "اسم المنتج بالإنجليزي", "Product name in English"],
  ["variant_ar", "اسم النوع/الحجم. الصفوف بنفس الاسم والصنف ولها نوع تصبح منتجًا واحدًا بعدة أنواع", "Variant name. Rows with the same name + category and a variant become one product"],
  ["variant_en", "اسم النوع بالإنجليزي", "Variant name in English"],
  ["category", "اسم الصنف (عربي أو إنجليزي). الأصناف غير الموجودة تُنشأ تلقائيًا", "Category name (Arabic or English). Missing categories are created"],
  ["sell_by", "unit أو weight (أو قطعة / وزن) — مطلوب", "unit or weight (or قطعة / وزن) — required"],
  ["price", "سعر القطعة بالجنيه (للبيع بالقطعة)", "Price per piece in EGP (unit items)"],
  ["price_per_kg", "سعر الكيلو بالجنيه (للبيع بالوزن)", "Price per kg in EGP (weight items)"],
  ["cost", "التكلفة بالجنيه للقطعة أو للكيلو", "Cost in EGP per piece or per kg"],
  ["sku", "كود داخلي فريد. لو موجود مسبقًا يتم تحديث المنتج", "Unique internal code. Existing SKUs are updated"],
  ["barcode", "الباركود. يُولَّد تلقائيًا لو فارغ. بدون SKU: لو الباركود موجود يتم تحديث المنتج", "Barcode. Generated if empty. Without a SKU, an existing barcode updates that product"],
  ["scale_plu", "رقم الميزان (PLU) للأصناف بالوزن فقط، فريد في المتجر. لو فارغ لا يتغير الرقم الحالي", "Scale code (PLU), weight items only, unique in the shop. Empty keeps the current code"],
  ["low_stock", "حد النواقص: قطع، أو كجم للبيع بالوزن", "Low-stock alert: pieces, or kg for weight items"],
  ["stock", "كمية افتتاحية للفرع الحالي (للمنتجات الجديدة فقط): قطع أو كجم", "Opening stock for the current branch (new products only): pieces or kg"],
  ["active", "yes/no أو نعم/لا (افتراضي: نعم)", "yes/no or نعم/لا (default: yes)"],
];
