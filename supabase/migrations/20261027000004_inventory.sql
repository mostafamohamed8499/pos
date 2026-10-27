-- 0004 Inventory: append-only ledger (source of truth) + cached balance maintained by trigger.
-- Quantities are base units: pieces for sell_by = 'unit', grams for sell_by = 'weight'.

create table public.inventory_movements (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  store_id uuid not null,
  variant_id uuid not null,
  qty_delta bigint not null check (qty_delta <> 0),
  type public.movement_type not null,
  unit_cost bigint check (unit_cost >= 0), -- piasters per unit (or per kg)
  order_id uuid,   -- FK added in 0005
  return_id uuid,  -- FK added in 0005
  reason text,
  client_uuid uuid unique, -- idempotency key for offline sync
  created_by uuid references auth.users (id) default auth.uid(),
  created_at timestamptz not null default now(),
  foreign key (store_id, org_id) references public.stores (id, org_id),
  foreign key (variant_id, org_id) references public.product_variants (id, org_id)
);
create index inventory_movements_store_variant_idx
  on public.inventory_movements (store_id, variant_id, created_at);
create index inventory_movements_org_id_idx on public.inventory_movements (org_id, created_at desc);
create index inventory_movements_variant_id_idx on public.inventory_movements (variant_id);

create table public.inventory_levels (
  store_id uuid not null,
  variant_id uuid not null,
  org_id uuid not null,
  on_hand bigint not null default 0, -- negative allowed: a sale is never blocked by stock
  updated_at timestamptz not null default now(),
  primary key (store_id, variant_id),
  foreign key (store_id, org_id) references public.stores (id, org_id),
  foreign key (variant_id, org_id) references public.product_variants (id, org_id)
);
create index inventory_levels_org_id_idx on public.inventory_levels (org_id);
create index inventory_levels_variant_id_idx on public.inventory_levels (variant_id);

-- Keeps inventory_levels in sync. security definer: clients have no write access
-- to inventory_levels at all.
create function private.apply_inventory_movement()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.inventory_levels as l (store_id, variant_id, org_id, on_hand, updated_at)
  values (new.store_id, new.variant_id, new.org_id, new.qty_delta, now())
  on conflict (store_id, variant_id)
  do update set on_hand = l.on_hand + excluded.on_hand, updated_at = now();
  return null;
end;
$$;

create trigger apply_inventory_movement
  after insert on public.inventory_movements
  for each row execute function private.apply_inventory_movement();

create trigger prevent_update before update on public.inventory_movements
  for each row execute function private.prevent_update();
create trigger prevent_delete before delete on public.inventory_movements
  for each row execute function private.prevent_delete();
