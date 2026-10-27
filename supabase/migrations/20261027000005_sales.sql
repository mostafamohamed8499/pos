-- 0005 Sales: customers, shifts, orders, order_items, payments, returns, return_items.
-- Money in piasters. Line quantities in base units (pieces or grams, per snapshotted sell_by).
-- Branch tables carry store_id; composite FKs guarantee every row stays inside one org/branch.

-- ---------------------------------------------------------------------------
-- customers (org-level)
-- ---------------------------------------------------------------------------
create table public.customers (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations (id),
  name text not null check (char_length(btrim(name)) between 1 and 200),
  phone text check (phone is null or phone ~ '^\+?[0-9]{6,15}$'),
  email text,
  notes text,
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id, org_id)
);
create unique index customers_org_phone_key on public.customers (org_id, phone) where phone is not null;
create index customers_name_trgm_idx on public.customers using gin (name extensions.gin_trgm_ops);

-- ---------------------------------------------------------------------------
-- shifts (cash sessions per register)
-- ---------------------------------------------------------------------------
create table public.shifts (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  store_id uuid not null,
  register_id uuid not null,
  client_uuid uuid unique,
  status public.shift_status not null default 'open',
  opened_by uuid not null references auth.users (id) default auth.uid(),
  opened_at timestamptz not null default now(),
  opening_cash bigint not null default 0 check (opening_cash >= 0),
  closed_by uuid references auth.users (id),
  closed_at timestamptz,
  expected_cash bigint check (expected_cash >= 0),
  counted_cash bigint check (counted_cash >= 0),
  cash_difference bigint generated always as (counted_cash - expected_cash) stored,
  notes text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  foreign key (store_id, org_id) references public.stores (id, org_id),
  foreign key (register_id, store_id) references public.registers (id, store_id),
  unique (id, store_id),
  check (status = 'open' or (closed_at is not null and closed_by is not null and counted_cash is not null))
);
create unique index shifts_one_open_per_register on public.shifts (register_id) where status = 'open';
create index shifts_store_id_idx on public.shifts (store_id, opened_at desc);
create index shifts_org_id_idx on public.shifts (org_id);

-- ---------------------------------------------------------------------------
-- orders
-- ---------------------------------------------------------------------------
create table public.orders (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  store_id uuid not null,
  register_id uuid not null,
  shift_id uuid,
  customer_id uuid,
  client_uuid uuid not null unique, -- offline idempotency key generated on the device
  receipt_number text not null,     -- {STORE}-{REGISTER}-{seq}, generated on the device
  status public.order_status not null default 'open',
  subtotal bigint not null default 0 check (subtotal >= 0),
  discount_total bigint not null default 0 check (discount_total >= 0),
  tax_total bigint not null default 0 check (tax_total >= 0),
  total bigint not null default 0 check (total >= 0),
  paid_total bigint not null default 0 check (paid_total >= 0),
  change_due bigint not null default 0 check (change_due >= 0),
  returned_total bigint not null default 0 check (returned_total >= 0),
  note text,
  created_by uuid not null references auth.users (id) default auth.uid(),
  client_created_at timestamptz,
  completed_at timestamptz,
  voided_at timestamptz,
  voided_by uuid references auth.users (id),
  void_reason text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  foreign key (store_id, org_id) references public.stores (id, org_id),
  foreign key (register_id, store_id) references public.registers (id, store_id),
  foreign key (shift_id, store_id) references public.shifts (id, store_id),
  foreign key (customer_id, org_id) references public.customers (id, org_id),
  unique (store_id, receipt_number),
  unique (id, org_id),
  unique (id, store_id),
  check (status <> 'completed' or completed_at is not null),
  check (status <> 'voided' or (voided_at is not null and voided_by is not null))
);
create index orders_store_created_idx on public.orders (store_id, created_at desc);
create index orders_org_created_idx on public.orders (org_id, created_at desc);
create index orders_shift_id_idx on public.orders (shift_id);
create index orders_customer_id_idx on public.orders (customer_id);
create index orders_register_id_idx on public.orders (register_id);

-- ---------------------------------------------------------------------------
-- order_items (name/price/sell_by snapshotted at sale time)
-- ---------------------------------------------------------------------------
create table public.order_items (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  store_id uuid not null,
  order_id uuid not null,
  variant_id uuid not null,
  name_ar text not null,
  name_en text,
  sku text,
  sell_by public.sell_by not null,
  quantity bigint not null check (quantity > 0), -- pieces, or grams when sell_by = 'weight'
  unit_price bigint not null check (unit_price >= 0), -- per piece, or per kg
  unit_cost bigint check (unit_cost >= 0),
  tax_rate_bp integer not null default 0 check (tax_rate_bp between 0 and 10000),
  discount_amount bigint not null default 0 check (discount_amount >= 0),
  tax_amount bigint not null default 0 check (tax_amount >= 0),
  line_total bigint not null check (line_total >= 0),
  sort_order integer not null default 0,
  created_at timestamptz not null default now(),
  foreign key (store_id, org_id) references public.stores (id, org_id),
  foreign key (order_id, store_id) references public.orders (id, store_id),
  foreign key (variant_id, org_id) references public.product_variants (id, org_id),
  unique (id, org_id)
);
create index order_items_order_id_idx on public.order_items (order_id);
create index order_items_variant_id_idx on public.order_items (variant_id);
create index order_items_org_id_idx on public.order_items (org_id);
create index order_items_store_id_idx on public.order_items (store_id);

-- ---------------------------------------------------------------------------
-- returns (may be processed at a different branch than the original sale)
-- ---------------------------------------------------------------------------
create table public.returns (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  store_id uuid not null,
  register_id uuid,
  shift_id uuid,
  order_id uuid not null,
  client_uuid uuid not null unique,
  status public.return_status not null default 'completed',
  reason text,
  subtotal bigint not null default 0 check (subtotal >= 0),
  tax_total bigint not null default 0 check (tax_total >= 0),
  total bigint not null default 0 check (total >= 0),
  created_by uuid not null references auth.users (id) default auth.uid(),
  approved_by uuid references auth.users (id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  foreign key (store_id, org_id) references public.stores (id, org_id),
  foreign key (register_id, store_id) references public.registers (id, store_id),
  foreign key (shift_id, store_id) references public.shifts (id, store_id),
  foreign key (order_id, org_id) references public.orders (id, org_id),
  unique (id, org_id),
  unique (id, store_id)
);
create index returns_order_id_idx on public.returns (order_id);
create index returns_store_created_idx on public.returns (store_id, created_at desc);
create index returns_org_id_idx on public.returns (org_id);
create index returns_shift_id_idx on public.returns (shift_id);

create table public.return_items (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  store_id uuid not null,
  return_id uuid not null,
  order_item_id uuid not null,
  variant_id uuid not null,
  quantity bigint not null check (quantity > 0),
  amount bigint not null check (amount >= 0),
  restock boolean not null default true,
  created_at timestamptz not null default now(),
  foreign key (store_id, org_id) references public.stores (id, org_id),
  foreign key (return_id, store_id) references public.returns (id, store_id),
  foreign key (order_item_id, org_id) references public.order_items (id, org_id),
  foreign key (variant_id, org_id) references public.product_variants (id, org_id)
);
create index return_items_return_id_idx on public.return_items (return_id);
create index return_items_order_item_id_idx on public.return_items (order_item_id);
create index return_items_org_id_idx on public.return_items (org_id);
create index return_items_store_id_idx on public.return_items (store_id);
create index return_items_variant_id_idx on public.return_items (variant_id);

-- ---------------------------------------------------------------------------
-- payments (split tender; refunds are payments with kind = 'refund')
-- ---------------------------------------------------------------------------
create table public.payments (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  store_id uuid not null,
  shift_id uuid,
  client_uuid uuid unique,
  kind public.payment_kind not null default 'sale',
  order_id uuid,
  return_id uuid,
  method public.payment_method not null,
  amount bigint not null check (amount > 0),
  tendered_amount bigint check (tendered_amount >= 0),
  change_amount bigint check (change_amount >= 0),
  reference text,
  status public.payment_status not null default 'completed',
  created_by uuid not null references auth.users (id) default auth.uid(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  foreign key (store_id, org_id) references public.stores (id, org_id),
  foreign key (shift_id, store_id) references public.shifts (id, store_id),
  foreign key (order_id, store_id) references public.orders (id, store_id),
  foreign key (return_id, store_id) references public.returns (id, store_id),
  check (
    (kind = 'sale' and order_id is not null and return_id is null)
    or (kind = 'refund' and return_id is not null and order_id is null)
  )
);
create index payments_order_id_idx on public.payments (order_id);
create index payments_return_id_idx on public.payments (return_id);
create index payments_shift_id_idx on public.payments (shift_id);
create index payments_store_created_idx on public.payments (store_id, created_at desc);
create index payments_org_id_idx on public.payments (org_id);

-- ---------------------------------------------------------------------------
-- Link inventory ledger to sales documents
-- ---------------------------------------------------------------------------
alter table public.inventory_movements
  add foreign key (order_id, org_id) references public.orders (id, org_id),
  add foreign key (return_id, org_id) references public.returns (id, org_id);
create index inventory_movements_order_id_idx on public.inventory_movements (order_id);
create index inventory_movements_return_id_idx on public.inventory_movements (return_id);

-- ---------------------------------------------------------------------------
-- Triggers
-- ---------------------------------------------------------------------------
create trigger set_updated_at before update on public.customers
  for each row execute function private.set_updated_at();
create trigger set_updated_at before update on public.shifts
  for each row execute function private.set_updated_at();
create trigger set_updated_at before update on public.orders
  for each row execute function private.set_updated_at();
create trigger set_updated_at before update on public.returns
  for each row execute function private.set_updated_at();
create trigger set_updated_at before update on public.payments
  for each row execute function private.set_updated_at();

create trigger prevent_delete before delete on public.shifts
  for each row execute function private.prevent_delete();
create trigger prevent_delete before delete on public.orders
  for each row execute function private.prevent_delete();
create trigger prevent_delete before delete on public.order_items
  for each row execute function private.prevent_delete();
create trigger prevent_delete before delete on public.payments
  for each row execute function private.prevent_delete();
create trigger prevent_delete before delete on public.returns
  for each row execute function private.prevent_delete();
create trigger prevent_delete before delete on public.return_items
  for each row execute function private.prevent_delete();
