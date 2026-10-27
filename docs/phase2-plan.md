# Phase 2 Plan — Products & Inventory Management (for approval)

Status: **Approved and implemented (2026-10-27).** Deviations from this draft:
- Added `save_product()`: product + variants save in one transaction, with a client-chosen product id so images can upload before the first save.
- Import matches existing variants by SKU, **else by barcode**, so exported files of products without a SKU re-import as updates, not duplicates.
- `inventory_movements.seq` (identity) orders the ledger; rows in one transaction share `created_at`.
- `search_products` / `search_inventory` are plpgsql (pattern computed once, JSON built only for the page). Measured with 10,000 products / 12,000 variants: 5–85 ms.
- Sidebar defaults to an icon rail below 1024 px when the user hasn't chosen a state.
- After independent security + code review:
  - `sell_by` is locked once a variant has stock history.
  - Import `active` is per variant.
  - Negative stock in files is accepted on update rows.
  - Numeric Excel barcodes are checked for lost leading zeros.
  - Windows-1256 CSVs are decoded.
  - CSV formula escaping.
  - Products export is owners/managers only.
  - Image paths are validated in the DB.
  - Idempotency keys are scoped to the org.
  - History uses keyset paging.

Decisions (2026-10-27): imports are blocked until every row is valid (all-or-nothing) · existing SKUs are updated · one low-stock threshold per variant for all branches · product images use public URLs (writes restricted).
Out of scope: anything from Phase 3+ (sell screen, cart, scale-barcode parsing, receipts, offline sync).

---

## 1. Screens

Arabic RTL first (sidebar on the right), Western digits, tablet-first (768–1280 px, portrait + landscape),
usable on phones. Everything below is visible to cashiers **read-only**: no create/edit/adjust/import controls.

### 1.0 App shell (changes to the Phase 1 shell)
```
┌──────────────────────────────────────────────────────────────┐
│ [فرع المعادي ▾]  (store switcher)        محمصة النخبة   ☰   │  header
├────────────────────────────────────────────────┬─────────────┤
│                                                │ الرئيسية     │
│                page content                    │ المنتجات     │  sidebar (start side)
│                                                │ الأصناف      │  collapses to an icon
│                                                │ المخزون      │  rail on tablet portrait,
│                                                │ نواقص المخزون│  sheet on phones
└────────────────────────────────────────────────┴─────────────┘
```
- The **store switcher** (owners: all branches, others: their assigned ones) sets the `active_store` cookie. Inventory screens follow it.

### 1.1 Categories — `/categories`
```
 الأصناف                                         [+ صنف جديد]
 ┌──────────────────────────────────────────────────────────┐
 │ ⠿  مكسرات    Nuts      12 منتج     [تعديل] [أرشفة]       │  drag handle + ↑/↓ buttons
 │ ⠿  توابل     Spices     8 منتج     [تعديل] [أرشفة]       │  (keyboard/touch friendly)
 │ ...                                                      │
 └──────────────────────────────────────────────────────────┘
 [عرض المؤرشف]                                    (toggle)
```
- Create/edit in a dialog: `name_ar` (required), `name_en`.
- **Archive** sets `is_active=false`. Archived categories disappear from pickers, and their products keep the category. **Restore** is available from the archived view.
- Reorder by drag-and-drop (dnd-kit) or ↑/↓. The list saves the full order in one atomic call.
- **Flat list** in the UI. The schema's `parent_id` stays unused for now.

### 1.2 Products list — `/products`
```
 المنتجات                         [استيراد] [تصدير] [+ منتج جديد]
 [🔍 اسم / باركود / SKU ......]  [الصنف ▾] [حالة المخزون ▾] [نشط/مؤرشف ▾]
 ┌──────────────────────────────────────────────────────────────────┐
 │ 🖼  لوز محمص          مكسرات   480.00 ج.م/كجم   25 كجم   ● متوفر │
 │ 🖼  بن برازيلي محوج    بن       520.00–540.00   35 كجم   ● متوفر │  2 variants
 │ 🖼  علبة شوكولاتة      حلويات   85.00           3        ● منخفض │
 │ ...                                                   50 per page │
 └──────────────────────────────────────────────────────────────────┘
                     ‹ السابق   1–50 من 5,214   التالي ›
```
- The stock column and the stock-status filter refer to the **active store**. A product's status is its worst variant (out < low < ok).
- Search: a debounced (250 ms) match on Arabic or English name, with **Arabic normalisation** so أ/إ/آ→ا, ة→ه, ى→ي and tashkeel are ignored. An exact SKU or barcode match is also found, so a scanner gun works in the search box.
- Filters and page live in the URL (`?q=&category=&stock=&status=&page=`), so back/forward and links work.
- Tablet portrait hides the category and image columns. Phones show cards.

### 1.3 Product form — `/products/new`, `/products/[id]`
```
 منتج جديد                                              [حفظ] [إلغاء]
 ┌─ البيانات ───────────────────────┐ ┌─ الصورة ───────────┐
 │ الاسم بالعربي*  [............]   │ │   [ اختر صورة ]     │  resized in the browser
 │ الاسم بالإنجليزي [............]  │ │   (JPG/PNG/WebP)    │  (max 800 px, WebP)
 │ الصنف          [مكسرات ▾]        │ └─────────────────────┘
 │ نشط            [✓]               │
 └──────────────────────────────────┘
 ┌─ الأنواع / الأحجام ─────────────────────────────────────────────┐
 │ اسم النوع   البيع بـ      السعر         التكلفة   SKU   باركود     حد النواقص │
 │ —          (•)وزن ( )قطعة  480.00 /كجم   380.00   ...   [توليد]   2 كجم      │
 │ [+ إضافة نوع]                                                  [أرشفة]     │
 └─────────────────────────────────────────────────────────────────────────┘
```
- `sell_by` switches the price field: **price per piece** or **price per kg**. Money is typed in EGP (`480.5`) and stored as piasters. Low-stock threshold is in pieces or **kg** (stored as grams).
- **Barcode:** if left empty, the database assigns one on save (see 3.4). A "توليد" (generate) button previews it immediately.
- Variants are archived, never deleted (sales history will reference them).
- Archive/restore the whole product from the list or the form.
- The product page includes **stock per branch** (read-only) and a link to each variant's history.

### 1.4 Inventory — `/inventory`
```
 المخزون — فرع المعادي                                   [تصدير]
 [🔍 ...] [الصنف ▾] [الحالة: الكل/منخفض/نفد ▾]
 ┌──────────────────────────────────────────────────────────────────┐
 │ لوز محمص              25.000 كجم   حد: 2 كجم   ● متوفر  [تعديل] [السجل] │
 │ بن برازيلي — غامق      15.000 كجم   حد: 3 كجم   ● متوفر  [تعديل] [السجل] │
 │ علبة شوكولاتة          3            حد: 5       ● منخفض  [تعديل] [السجل] │
 └──────────────────────────────────────────────────────────────────┘
```
**Adjust stock** (dialog, owner/manager):
```
 تعديل مخزون: لوز محمص (فرع المعادي) — الحالي 25.000 كجم
 السبب:  (•) استلام بضاعة   ( ) تالف   ( ) جرد (عدّ فعلي)   ( ) تصحيح
 الكمية: [ 5.250 ] كجم          ← for "جرد": the counted quantity, not the difference
 تكلفة الوحدة: [ 380.00 ] ج.م/كجم   (received only, optional)
 ملاحظة: [..............]
 النتيجة: 25.000 → 30.250 كجم                         [حفظ]
```
| Reason | Movement `type` | Quantity entered | Delta written |
|---|---|---|---|
| received (استلام) | `purchase` | positive amount | `+qty` |
| damaged (تالف) | `waste` | positive amount | `−qty` |
| stock count (جرد) | `adjustment` | the **counted** total | `counted − on_hand`, computed in the DB under a row lock |
| correction (تصحيح) | `adjustment` | signed amount | `±qty` |

**Movement history** (side sheet per variant + store): date/time, reason, signed change, balance after,
user, note, and a link to the order/return when there is one (from Phase 3). Newest first, paginated.

### 1.5 Low stock — `/inventory/low-stock`
- Variants in the active store with `on_hand ≤ threshold`, out-of-stock first. Columns: product, variant, on hand, threshold, shortfall, category.
- Export to CSV/XLSX (a simple purchase list). The home page gets a small "N items low" card linking here.

### 1.6 Import / export — `/products/import`
```
 1 تنزيل القالب  →  2 رفع الملف  →  3 المراجعة  →  4 التأكيد
```
1. **Template** (`.xlsx`): a `products` sheet with the header row and two example rows (one by-weight, one by-unit), plus an `instructions` sheet in Arabic and English.
2. **Upload** `.xlsx` or `.csv` (UTF-8, Arabic-safe). It is parsed **in the browser**, so nothing is uploaded until you confirm. Limit: 5,000 rows per file.
3. **Review:** a summary ("4,980 جديد · 15 تحديث · 5 أخطاء"), a table with the row number and per-cell errors highlighted, and a filter for "errors only". **Download error report** (the original rows plus an `errors` column) to fix in Excel and re-upload.
4. **Confirm:** disabled while any row has errors. One atomic database call. Either every row is applied or none is. The result screen shows the counts.

**Export** (`/products/export?format=xlsx|csv&<current filters>`) uses the **same columns as the template**, so export → edit in Excel → import round-trips.

Template columns (one row = one variant):
| column | required | notes |
|---|---|---|
| `name_ar` | ✓ | product name |
| `name_en` | | |
| `variant_ar` / `variant_en` | | rows with the same `name_ar` + `category` + a `variant_ar` become variants of one product |
| `category` | | Arabic or English category name; unknown names are **created** (listed in the review step) |
| `sell_by` | ✓ | `unit`/`weight` or `قطعة`/`وزن` |
| `price` | unit items | EGP, e.g. `85` or `85.50` |
| `price_per_kg` | weight items | EGP per kg |
| `cost` | | EGP per piece or per kg |
| `sku` | | unique per org; **the match key for updates** |
| `barcode` | | auto-generated when empty; validated if it looks like EAN-13 |
| `low_stock` | | pieces, or kg for weight items |
| `stock` | | pieces/kg **received into the active store** (new rows only; existing products ignore it so re-imports never double stock) |
| `active` | | `yes/no`, `نعم/لا`; default yes |

## 2. Data flow

```
                Browser (Client Components)                         Server                      Postgres (RLS)
 ┌────────────────────────────────────────────┐   ┌───────────────────────────────────┐   ┌──────────────────────────┐
 │ list/search: URL params ─────────────────────┼──▶│ Server Component page             │──▶│ rpc search_products()     │
 │                                            │   │  (createClient, user session)     │   │ rpc search_inventory()    │ security invoker:
 │                                            │◀──┼── rows + total                    │◀──│  RLS filters org/branch   │ RLS applies
 │ forms (useActionState) ─────────────────────┼──▶│ Server Action: zod parse →         │──▶│ insert/update products,  │
 │                                            │   │  supabase.from(...) / rpc          │   │ variants, categories     │
 │ adjust dialog ──────────────────────────────┼──▶│ Server Action ────────────────────┼──▶│ rpc adjust_stock()        │ locks level row,
 │                                            │   │                                   │   │  → inventory_movements   │ writes ledger;
 │                                            │   │                                   │   │  → trigger → levels      │ trigger updates cache
 │ image: resize → upload with user session ───┼───┼───────────────────────────────────┼──▶│ storage.objects (RLS:    │
 │        then Server Action saves image_path  │   │                                   │   │  {org_id}/... folder)    │
 │ import: parse xlsx/csv → validateRows()     │   │                                   │   │                          │
 │   (shared pure TS, instant feedback) ───────┼──▶│ Action previewImport(): validate   │──▶│ read existing SKUs,      │
 │                                            │◀──┼──  again + DB checks → report      │   │  barcodes, categories    │
 │   confirm ──────────────────────────────────┼──▶│ Action commitImport() ────────────┼──▶│ rpc import_products()     │ one transaction,
 │                                            │   │                                   │   │  (all-or-nothing)        │ re-checks uniques
 │ export link ────────────────────────────────┼──▶│ Route Handler → xlsx/csv stream    │──▶│ same search RPC, no page │
 └────────────────────────────────────────────┘   └───────────────────────────────────┘   └──────────────────────────┘
```
Principles: authorisation stays in Postgres (RLS + role checks inside RPCs). Server Actions re-validate everything the browser validated. Every stock change becomes an `inventory_movements` row (the ledger rule). Nothing writes `inventory_levels` directly.

## 3. Database changes (migration `0011_catalog_inventory`, plus tests)

1. **Arabic search:**
   - `private.normalize_search(text)`: lowercase, strip tashkeel/tatweel, unify أإآ→ا, ة→ه, ى→ي, and Arabic-Indic digits→0-9 (immutable).
   - `products.search_text`: a generated column holding the normalised `name_ar` + `name_en`, plus the variant names kept by trigger.
   - A GIN trigram index on it. Existing btree uniques cover exact SKU/barcode.
2. **`search_products(...)` / `search_inventory(...)`** RPCs (security invoker, so RLS applies):
   - Filters: query, category, stock status, active/archived, active store. Each takes limit/offset.
   - `search_products` returns one row per product, with its price range, stock in the active store and worst status, plus a total count.
   - `search_inventory` returns one row per variant, with on-hand, threshold and status.
   - Target: < 100 ms at 10,000 variants (checked with a generated dataset + `EXPLAIN ANALYZE`).
3. **Low-stock threshold:** `product_variants.low_stock_threshold bigint` (pieces or grams; null = no alert), applied to every branch.
4. **Barcodes:**
   - `org_barcode_counters` table, plus a `BEFORE INSERT` trigger on `product_variants`.
   - When `barcode` is null, it assigns an internal **EAN-13**: `29` + a 10-digit per-org sequence + check digit.
   - Prefix `29` is reserved for generated codes. Scale-printed labels (Phase 3) will use `20`–`28`, so the two never collide.
   - A user-provided barcode is kept as-is (still unique per org).
5. **`adjust_stock(p_store_id, p_variant_id, p_reason, p_quantity, p_unit_cost, p_note, p_client_uuid)`:**
   - Security definer, with an explicit owner/manager-of-branch check.
   - `select … for update` on the level row, so stock counts are race-free.
   - Idempotent on `client_uuid`. A count equal to the current stock writes nothing and returns "no change".
   - Adds the `inventory_movements.reason_code` column (`received | damaged | count | correction | opening | import`). The existing `reason` column stays as the free-text note.
6. **`reorder_categories(p_ids uuid[])`:** sets `sort_order` from the array order, atomically (owner/manager).
7. **`import_products(p_store_id, p_rows jsonb)`:**
   - Security invoker, so RLS and the uniqueness constraints apply. Runs as one transaction.
   - Creates missing categories, creates products/variants, updates existing ones matched by SKU, and writes `opening`-type movements tagged `import` for the `stock` column.
   - Returns per-row results. Any failure rolls back everything.
   - Server Action body limit raised to **10 MB** for this route.
8. **Images:**
   - `products.image_url` is replaced by `image_path`.
   - Storage bucket `product-images`, path `{org_id}/{product_id}/{uuid}.webp`, 2 MB limit, image MIME types only.
   - `storage.objects` policies: write/update/delete only for owner/manager of the `{org_id}` folder. Read access is a **public bucket** with unguessable paths, so images are CDN-cacheable and ready for offline caching in Phase 4.
   - Replacing an image deletes the old object.
9. **pgTAP coverage** for every item above (see section 5). New tables get added to the isolation fixture.

## 4. Code layout

```
src/features/
  catalog/        categories + products: actions.ts, schemas.ts, queries.ts, components/
  inventory/      actions.ts (adjustStock), queries.ts, components/ (levels table, adjust dialog, history sheet)
  import-export/  template.ts, parse.ts (xlsx/csv → raw rows), validate.ts (pure, unit-tested),
                  actions.ts (previewImport, commitImport), export route helper
src/lib/
  barcode.ts      EAN-13 check digit + validation (shared with Phase 3)
  quantity.ts     kg⇄grams parsing/formatting for inputs
src/app/(app)/
  products/page.tsx, products/new, products/[id], products/import, products/export/route.ts
  categories/page.tsx, inventory/page.tsx, inventory/low-stock/page.tsx
```
New dependencies:
- `read-excel-file` + `write-excel-file` + `papaparse`. These are small and maintained. The npm `xlsx` package is stale and has known vulnerabilities, so I'm avoiding it.
- `@dnd-kit/sortable`.
- shadcn components: table, dialog, sheet, tabs, checkbox, radio-group, pagination, skeleton, sidebar.

## 5. Tests

- **Unit (Vitest):**
  - Import validation: required fields, `sell_by` (English and Arabic values), EGP → piasters, kg → grams (max 3 decimals), unit items must not have kg decimals, a price is required for the right `sell_by`, duplicate SKU/barcode inside the file, EAN-13 check digits, variant grouping, unknown columns, empty rows, the 5,000-row limit.
  - The error-report round trip.
  - EAN-13 generation and validation.
  - Stock status.
- **pgTAP:**
  - `adjust_stock` for each reason:
    - The count computes the delta from current stock, and concurrent counts are serialised.
    - Idempotent on `client_uuid`.
    - Cashier denied; another branch denied; another org denied.
    - Ledger sum equals the cached level.
  - `import_products`:
    - Atomic rollback on one bad row.
    - Matches existing products by SKU.
    - Cannot touch or reference org B categories/SKUs.
    - Opening stock goes only into an allowed branch.
  - Barcode trigger: unique per org, valid check digit, and a user-provided code is never overwritten.
  - Search RPCs: org B rows never returned; a cashier only sees their branch's levels.
  - Storage policies: a cashier can't upload, and nobody can write another org's folder.
  - Coverage test updated for the new table.
- **Browser run-through** in Arabic and English at tablet size:
  - CRUD, adjust, history, low-stock, import with errors → fix → commit, export.
  - A cashier account sees everything read-only.
- **Performance:** a script that seeds 10,000 variants and checks search latency.

## 6. Build order (after approval)

1. Migration 0011 + pgTAP → green.
2. App shell (sidebar, store switcher) + categories.
3. Products list/search + product form + images.
4. Inventory levels, adjust, history, low stock.
5. Import/export.
6. Tests, browser run-through (AR/EN, tablet, cashier), performance check, CLAUDE.md update, independent review.
