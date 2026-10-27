-- 0003 Catalog: categories, products, product_variants (org-level, shared by all branches).

create table public.categories (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations (id),
  parent_id uuid,
  name_ar text not null check (char_length(btrim(name_ar)) between 1 and 100),
  name_en text check (name_en is null or char_length(btrim(name_en)) between 1 and 100),
  sort_order integer not null default 0,
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id, org_id),
  foreign key (parent_id, org_id) references public.categories (id, org_id),
  check (parent_id is null or parent_id <> id)
);
create index categories_org_id_idx on public.categories (org_id);
create index categories_parent_id_idx on public.categories (parent_id);

create table public.products (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations (id),
  category_id uuid,
  name_ar text not null check (char_length(btrim(name_ar)) between 1 and 200),
  name_en text check (name_en is null or char_length(btrim(name_en)) between 1 and 200),
  description text,
  image_url text,
  -- basis points: 1400 = 14% VAT. 0 until the shop enables tax.
  tax_rate_bp integer not null default 0 check (tax_rate_bp between 0 and 10000),
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id, org_id),
  foreign key (category_id, org_id) references public.categories (id, org_id)
);
create index products_org_id_idx on public.products (org_id);
create index products_category_id_idx on public.products (category_id);
create index products_name_ar_trgm_idx on public.products using gin (name_ar extensions.gin_trgm_ops);
create index products_name_en_trgm_idx on public.products using gin (name_en extensions.gin_trgm_ops);

-- Every product has at least one variant; a simple product has one default variant.
-- Money in piasters. For sell_by = 'weight', quantities are grams and prices are per kg.
create table public.product_variants (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  product_id uuid not null,
  name_ar text check (name_ar is null or char_length(btrim(name_ar)) between 1 and 100),
  name_en text check (name_en is null or char_length(btrim(name_en)) between 1 and 100),
  sell_by public.sell_by not null default 'unit',
  price bigint check (price >= 0),               -- piasters per unit
  price_per_kg bigint check (price_per_kg >= 0), -- piasters per kilogram
  cost bigint check (cost >= 0),                 -- piasters per unit, or per kg when sold by weight
  sku text check (sku is null or char_length(btrim(sku)) between 1 and 64),
  barcode text check (barcode is null or barcode ~ '^[0-9A-Za-z-]{4,32}$'),
  scale_plu text check (scale_plu is null or scale_plu ~ '^[0-9]{1,6}$'),
  track_inventory boolean not null default true,
  is_active boolean not null default true,
  sort_order integer not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id, org_id),
  foreign key (product_id, org_id) references public.products (id, org_id),
  check (
    (sell_by = 'unit' and price is not null)
    or (sell_by = 'weight' and price_per_kg is not null)
  )
);
create index product_variants_org_id_idx on public.product_variants (org_id);
create index product_variants_product_id_idx on public.product_variants (product_id);
create unique index product_variants_org_sku_key on public.product_variants (org_id, sku) where sku is not null;
create unique index product_variants_org_barcode_key on public.product_variants (org_id, barcode) where barcode is not null;
create unique index product_variants_org_scale_plu_key on public.product_variants (org_id, scale_plu) where scale_plu is not null;

create trigger set_updated_at before update on public.categories
  for each row execute function private.set_updated_at();
create trigger set_updated_at before update on public.products
  for each row execute function private.set_updated_at();
create trigger set_updated_at before update on public.product_variants
  for each row execute function private.set_updated_at();
