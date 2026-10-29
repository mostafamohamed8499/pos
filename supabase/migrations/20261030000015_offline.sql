-- 0015 Phase 4: offline-first POS.
--   * delta sync: sync_xid (transaction id) cursor on catalog, customers, stock and held orders; pos_sync_pull
--   * price history so a sale keeps the price it was rung up at (30-day window), flagged when it differs
--   * member keys: a secret per member, stored wrapped by the member's PIN for offline unlock; the device
--     signs sales, approvals and held-order changes, and the server checks the HMAC at sync
--   * complete_order v3: acting member + proof, signed approvals, device receipt numbers (collision suffix),
--     records what happened (archived items, inactive customers, closed shifts) with sync flags
--   * held orders in the database (select-only RLS, written by RPCs that check the owner)
--   * sync flags + failures for managers, device <-> register claim, heartbeat and stale-register alert

-- ===========================================================================
-- Settings
-- ===========================================================================
alter table public.organizations
  add column sync_alert_hours integer not null default 4 check (sync_alert_hours between 1 and 168),
  -- Discounts an owner/manager may approve on a till without the internet (signed there). Above
  -- this, approval needs the server's PIN check (online).
  add column max_offline_approval_bp integer not null default 2000 check (max_offline_approval_bp between 0 and 10000),
  add column max_offline_approval_amount bigint not null default 50000 check (max_offline_approval_amount >= 0);

-- Audit ignores derived columns (search_text, sync_xid).
create or replace function private.audit_row_change()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_old jsonb := case when tg_op in ('UPDATE', 'DELETE') then to_jsonb(old) - 'search_text' - 'sync_xid' end;
  v_new jsonb := case when tg_op in ('INSERT', 'UPDATE') then to_jsonb(new) - 'search_text' - 'sync_xid' end;
  v_row jsonb := coalesce(v_new, v_old);
  v_org_id uuid;
begin
  if tg_op = 'UPDATE' and (v_old - 'updated_at') = (v_new - 'updated_at') then
    return null;
  end if;

  v_org_id := case
    when tg_table_name = 'organizations' then (v_row ->> 'id')::uuid
    else (v_row ->> 'org_id')::uuid
  end;

  insert into public.audit_log (org_id, actor_id, action, entity, entity_id, old_data, new_data)
  values (v_org_id, auth.uid(), lower(tg_op), tg_table_name, (v_row ->> 'id')::uuid, v_old, v_new);

  return null;
end;
$$;

-- ===========================================================================
-- Delta cursor. Every write stamps the writing transaction's id. A pull returns rows with
-- since <= sync_xid < xmin(current snapshot): every transaction below xmin has finished, so a
-- long transaction that commits late is picked up by the next pull instead of being skipped
-- (which an updated_at cursor would do).
-- ===========================================================================
create function private.touch_sync_xid()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.sync_xid := pg_current_xact_id();
  return new;
end;
$$;

do $$
declare
  t text;
begin
  foreach t in array array['categories', 'products', 'product_variants', 'customers', 'inventory_levels'] loop
    execute format('alter table public.%I add column sync_xid xid8 not null default pg_current_xact_id()', t);
    execute format(
      'create trigger touch_sync_xid before insert or update on public.%I
         for each row execute function private.touch_sync_xid()', t);
  end loop;
end;
$$;

create index categories_sync_idx on public.categories (org_id, sync_xid, id);
create index products_sync_idx on public.products (org_id, sync_xid, id);
create index product_variants_sync_idx on public.product_variants (org_id, sync_xid, id);
create index customers_sync_idx on public.customers (org_id, sync_xid, id);
create index inventory_levels_sync_idx on public.inventory_levels (store_id, sync_xid, variant_id);

-- ===========================================================================
-- Price history: what each variant cost, and when. complete_order accepts a device price
-- that was valid in the last 30 days (the device's catalog may be stale while offline).
-- ===========================================================================
create table public.variant_price_history (
  id bigint generated always as identity primary key,
  org_id uuid not null,
  variant_id uuid not null,
  price bigint,
  price_per_kg bigint,
  tax_rate_bp integer not null,
  valid_from timestamptz not null default now(),
  valid_to timestamptz,
  foreign key (variant_id, org_id) references public.product_variants (id, org_id)
);
create index variant_price_history_variant_idx on public.variant_price_history (variant_id, valid_to);
create index variant_price_history_org_id_idx on public.variant_price_history (org_id);

create function private.record_price(p_variant_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v record;
begin
  select pv.org_id, pv.price, pv.price_per_kg, p.tax_rate_bp into v
  from public.product_variants pv join public.products p on p.id = pv.product_id
  where pv.id = p_variant_id;
  if not found then
    return;
  end if;
  if exists (
    select 1 from public.variant_price_history h
    where h.variant_id = p_variant_id and h.valid_to is null
      and h.price is not distinct from v.price and h.price_per_kg is not distinct from v.price_per_kg
      and h.tax_rate_bp = v.tax_rate_bp
  ) then
    return;
  end if;
  update public.variant_price_history set valid_to = now()
  where variant_id = p_variant_id and valid_to is null;
  insert into public.variant_price_history (org_id, variant_id, price, price_per_kg, tax_rate_bp)
  values (v.org_id, p_variant_id, v.price, v.price_per_kg, v.tax_rate_bp);
end;
$$;

create function private.variants_record_price()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform private.record_price(new.id);
  return null;
end;
$$;

create function private.products_record_price()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform private.record_price(v.id) from public.product_variants v where v.product_id = new.id;
  return null;
end;
$$;

create trigger record_price after insert or update of price, price_per_kg on public.product_variants
  for each row execute function private.variants_record_price();
create trigger record_price after update of tax_rate_bp on public.products
  for each row execute function private.products_record_price();

insert into public.variant_price_history (org_id, variant_id, price, price_per_kg, tax_rate_bp)
select pv.org_id, pv.id, pv.price, pv.price_per_kg, p.tax_rate_bp
from public.product_variants pv join public.products p on p.id = pv.product_id;

-- Did the variant have this (price, tax) at some point in the 48 hours up to the sale? A till's
-- catalog is at most as old as its last pull, so a day offline fits; older prices don't.
create function private.price_was_valid(p_variant_id uuid, p_sell_by public.sell_by, p_price bigint, p_tax_rate_bp integer,
                                        p_at timestamptz)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.variant_price_history h
    where h.variant_id = p_variant_id
      and (case p_sell_by when 'unit' then h.price else h.price_per_kg end) = p_price
      and h.tax_rate_bp = p_tax_rate_bp
      and h.valid_from <= coalesce(p_at, now()) + interval '5 minutes'
      and (h.valid_to is null or h.valid_to > coalesce(p_at, now()) - interval '48 hours')
      -- and never older than a week before sync, whatever time the device claims
      and (h.valid_to is null or h.valid_to > now() - interval '7 days')
  );
$$;

-- ===========================================================================
-- Member keys. A random 32-byte secret per member, made in the browser when the member sets
-- a PIN, and stored twice: here in clear (private schema, never exposed), and wrapped by the
-- PIN (PBKDF2 + AES-GCM, done in the browser). Offline, the PIN unwraps the secret on the till,
-- which signs what that member does; the server checks the HMAC at sync. Keys are never deleted,
-- so sales signed before a removal still verify.
--
-- A cashier's own key (set_my_pin) is pulled by every till of the branch. An owner's or manager's
-- never leaves the server: anyone pulling it could brute-force a 4-6 digit PIN and forge
-- approvals. Instead they enroll on a till (enroll_till_key, online, server PIN check): that key
-- lives only on that till and signs only for that register.
-- ===========================================================================
create table private.member_keys (
  key_id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations (id),
  member_id uuid not null,
  user_id uuid not null references auth.users (id),
  secret bytea not null check (length(secret) = 32),
  wrapped jsonb not null,
  -- The member's role when the key was made: an approval signed before they left still counts
  -- only if they could approve then.
  role public.org_role not null,
  -- Set for a key enrolled on one till: valid only for that register.
  register_id uuid,
  device_id uuid,
  created_at timestamptz not null default now(),
  revoked_at timestamptz,
  check ((register_id is null) = (device_id is null))
);
create index member_keys_member_idx on private.member_keys (member_id) where revoked_at is null;
revoke all on private.member_keys from public, anon, authenticated;

-- Members of every role set their own PIN. p_secret / p_wrapped come from the browser
-- (the member's own key; a mismatched blob only locks themself out of offline use). A new PIN
-- revokes every key of the member, till enrollments included: they enroll again with the new one.
drop function public.set_my_pin(uuid, text);
create function public.set_my_pin(p_org_id uuid, p_pin text, p_secret text, p_wrapped jsonb)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_member public.org_members%rowtype;
  v_secret bytea;
  v_key_id uuid;
begin
  if auth.uid() is null then
    raise exception 'Not authenticated' using errcode = '28000';
  end if;
  select * into v_member from public.org_members m
  where m.org_id = p_org_id and m.user_id = auth.uid() and m.status = 'active';
  if not found then
    raise exception 'Not allowed' using errcode = '42501', hint = 'not_allowed';
  end if;
  if p_pin is null or p_pin !~ '^[0-9]{4,6}$'
     or p_pin ~ '^(.)\1+$'
     or position(p_pin in '0123456789') > 0
     or position(p_pin in '9876543210') > 0 then
    raise exception 'PIN too weak' using errcode = '22023', hint = 'weak_pin';
  end if;
  begin
    v_secret := decode(p_secret, 'base64');
  exception when others then
    v_secret := null;
  end;
  if v_secret is null or length(v_secret) <> 32
     or jsonb_typeof(p_wrapped) is distinct from 'object'
     or jsonb_typeof(p_wrapped -> 'salt') is distinct from 'string'
     or jsonb_typeof(p_wrapped -> 'iv') is distinct from 'string'
     or jsonb_typeof(p_wrapped -> 'ct') is distinct from 'string'
     or jsonb_typeof(p_wrapped -> 'iter') is distinct from 'number'
     or length(p_wrapped::text) > 1000 then
    raise exception 'Invalid request' using errcode = '22023', hint = 'invalid_payload';
  end if;

  insert into public.member_pins (member_id, org_id, pin_hash)
  values (v_member.id, p_org_id, extensions.crypt(p_pin, extensions.gen_salt('bf', 8)))
  on conflict (member_id) do update
    set pin_hash = excluded.pin_hash, failed_attempts = 0, locked_until = null;

  update private.member_keys set revoked_at = now() where member_id = v_member.id and revoked_at is null;
  insert into private.member_keys (org_id, member_id, user_id, role, secret, wrapped)
  values (p_org_id, v_member.id, v_member.user_id, v_member.role, v_secret,
          jsonb_build_object('salt', p_wrapped ->> 'salt', 'iv', p_wrapped ->> 'iv', 'ct', p_wrapped ->> 'ct',
                             'iter', (p_wrapped ->> 'iter')::integer))
  returning key_id into v_key_id;
  return v_key_id;
end;
$$;

-- A member's keys are revoked when their role or status changes, and their till keys when they
-- lose a branch. What they signed before still verifies for a week (verify_proof).
create function private.revoke_member_keys()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if tg_table_name = 'org_members' then
    if new.role is distinct from old.role or new.status is distinct from old.status then
      update private.member_keys set revoked_at = now() where member_id = new.id and revoked_at is null;
    end if;
    return null;
  end if;
  -- member_stores delete: till keys on that branch's registers
  update private.member_keys k set revoked_at = now()
  where k.member_id = old.member_id and k.revoked_at is null
    and k.register_id in (select r.id from public.registers r where r.store_id = old.store_id);
  return null;
end;
$$;
create trigger revoke_member_keys after update on public.org_members
  for each row execute function private.revoke_member_keys();
create trigger revoke_member_keys after delete on public.member_stores
  for each row execute function private.revoke_member_keys();

-- Does the caller hold a usable offline key? (The settings screen asks pre-Phase-4 PIN holders to re-enter it.)
create function public.my_offline_key_status(p_org_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'has_pin', exists (select 1 from public.member_pins mp where mp.member_id = m.id),
    'has_key', exists (select 1 from private.member_keys k where k.member_id = m.id and k.revoked_at is null))
  from public.org_members m
  where m.org_id = p_org_id and m.user_id = auth.uid() and m.status = 'active';
$$;

-- Checks a device signature: HMAC-SHA256(secret, message), hex. Returns the key row, or null.
-- A key revoked after p_at still verifies (the device signed before it knew), for a week.
create function private.verify_proof(p_org_id uuid, p_member_id uuid, p_key_id uuid, p_message text,
                                     p_proof text, p_at timestamptz, p_register_id uuid)
returns private.member_keys
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_key private.member_keys%rowtype;
begin
  if p_key_id is null or p_proof is null or p_member_id is null then
    return null;
  end if;
  select * into v_key from private.member_keys k
  where k.key_id = p_key_id and k.org_id = p_org_id and k.member_id = p_member_id;
  -- A revoked key still covers what it signed before revocation, for a week (a till offline that
  -- long syncs late); after that, an owner re-enters the sale by hand.
  if not found or (v_key.revoked_at is not null
                   and (v_key.revoked_at <= p_at or v_key.revoked_at < now() - interval '7 days')) then
    return null;
  end if;
  -- A till-enrolled key signs only for its register; an owner's or manager's own key never signs.
  if (v_key.register_id is not null and v_key.register_id is distinct from p_register_id)
     or (v_key.register_id is null and v_key.role in ('owner', 'manager')) then
    return null;
  end if;
  if encode(extensions.hmac(convert_to(p_message, 'UTF8'), v_key.secret, 'sha256'), 'hex') <> lower(p_proof) then
    return null;
  end if;
  return v_key;
end;
$$;

-- What a sale signature covers besides its key, register, member and total: the lines, the order
-- discount, the payments and the device time, exactly as sent (src/features/pos/offline/keys.ts
-- builds the same string). shift_id and customer_id are left out: the till re-points queued sales
-- at the server's shift / customer before sending them.
create function private.sale_digest(p_order jsonb)
returns text
language sql
immutable
set search_path = ''
as $$
  select concat_ws('|',
    coalesce((select string_agg(concat_ws(':', l ->> 'variant_id', l ->> 'quantity', l ->> 'unit_price',
                                          coalesce(l ->> 'tax_rate_bp', ''), coalesce(l -> 'discount' ->> 'kind', ''),
                                          coalesce(l -> 'discount' ->> 'value', ''), coalesce(l ->> 'scale_barcode', '')),
                                ';' order by i)
              from jsonb_array_elements(p_order -> 'lines') with ordinality as x(l, i)), ''),
    coalesce(p_order -> 'order_discount' ->> 'kind', '') || ':' || coalesce(p_order -> 'order_discount' ->> 'value', ''),
    coalesce((select string_agg(concat_ws(':', p ->> 'method', p ->> 'amount', coalesce(p ->> 'tendered', '')), ';' order by i)
              from jsonb_array_elements(coalesce(p_order -> 'payments', '[]')) with ordinality as y(p, i)), ''),
    coalesce(p_order ->> 'client_created_at', ''));
$$;

-- Device time, kept only when plausible.
create function private.clamp_device_time(p_value text)
returns timestamptz
language plpgsql
stable
set search_path = ''
as $$
declare
  v timestamptz;
begin
  begin
    v := p_value::timestamptz;
  exception when others then
    return null;
  end;
  if v not between now() - interval '30 days' and now() + interval '5 minutes' then
    return null;
  end if;
  return v;
end;
$$;

-- Who did it. Without acting_member_id it is the signed-in user. Another member needs a valid
-- proof over p_message signed with that member's key. Returns {user_id, member_id, role, flags[]}.
create function private.resolve_actor(p_org_id uuid, p_store_id uuid, p_register_id uuid, p_req jsonb, p_message text,
                                      p_at timestamptz)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_member public.org_members%rowtype;
  v_member_id uuid;
  v_self uuid;
  v_key private.member_keys%rowtype;
  v_flags text[] := '{}';
begin
  -- retry_sync_failure re-runs a till's payload: unsigned parts belong to who reported it, not the manager.
  v_self := coalesce(nullif(current_setting('pos.retry_reported_by', true), '')::uuid, auth.uid());
  v_member_id := nullif(p_req ->> 'acting_member_id', '')::uuid;
  if v_member_id is null then
    select * into v_member from public.org_members m
    where m.org_id = p_org_id and m.user_id = v_self and m.status = 'active';
    if not found then
      raise exception 'Not allowed' using errcode = '42501', hint = 'not_allowed';
    end if;
    return jsonb_build_object('user_id', v_member.user_id, 'member_id', v_member.id, 'role', v_member.role,
                              'flags', to_jsonb(v_flags));
  end if;

  select * into v_member from public.org_members m where m.id = v_member_id and m.org_id = p_org_id;
  if found and v_member.user_id = v_self and v_member.status = 'active' then
    return jsonb_build_object('user_id', v_member.user_id, 'member_id', v_member.id, 'role', v_member.role,
                              'flags', to_jsonb(v_flags));
  end if;

  v_key := private.verify_proof(p_org_id, v_member_id, nullif(p_req ->> 'acting_key_id', '')::uuid, p_message,
                                p_req ->> 'member_proof', coalesce(p_at, now()), p_register_id);
  if v_key.key_id is null then
    raise exception 'Invalid signature' using errcode = '42501', hint = 'bad_proof';
  end if;
  if v_key.revoked_at is not null then
    v_flags := array_append(v_flags, 'revoked_key');
  end if;
  if v_member.id is null or v_member.status <> 'active'
     or not private.member_can_access_store(v_member.id, p_store_id) then
    v_flags := array_append(v_flags, 'member_inactive');
  end if;
  return jsonb_build_object(
    'user_id', v_key.user_id, 'member_id', v_member_id,
    -- The lower of the key's role and the member's role now (a removed or disabled member is a
    -- cashier): a key made as cashier never signs with a manager's rights after a promotion.
    'role', case
      when v_member.status is distinct from 'active' or v_key.role = 'cashier' or v_member.role = 'cashier' then 'cashier'
      when v_key.role = 'manager' or v_member.role = 'manager' then 'manager'
      else 'owner' end,
    'flags', to_jsonb(v_flags));
end;
$$;

-- An owner/manager approval signed on the device: {approver_member_id, key_id, amount, proof}
-- over "<p_kind>|<p_subject>". Approver must be an active owner/manager with branch access.
-- Returns the approver's user id, or null.
create function private.verify_approval(p_org_id uuid, p_store_id uuid, p_register_id uuid, p_approval jsonb,
                                        p_message text, p_at timestamptz)
returns uuid
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_member public.org_members%rowtype;
  v_key private.member_keys%rowtype;
begin
  if jsonb_typeof(p_approval) is distinct from 'object' then
    return null;
  end if;
  -- An active approver must be an owner/manager of this branch now. One who has left since still
  -- counts for what they signed before (the till was offline), if their key was made as one.
  select * into v_member from public.org_members m
  where m.id = nullif(p_approval ->> 'approver_member_id', '')::uuid and m.org_id = p_org_id;
  if found and v_member.status = 'active'
     and (v_member.role not in ('owner', 'manager') or not private.member_can_access_store(v_member.id, p_store_id)) then
    return null;
  end if;
  v_key := private.verify_proof(p_org_id, nullif(p_approval ->> 'approver_member_id', '')::uuid,
                                nullif(p_approval ->> 'key_id', '')::uuid, p_message, p_approval ->> 'proof', coalesce(p_at, now()),
                                p_register_id);
  if v_key.key_id is null or v_key.role not in ('owner', 'manager') then
    return null;
  end if;
  return v_key.user_id;
end;
$$;

-- ===========================================================================
-- Sync flags (things a manager should look at after sync) and failures (sales the server
-- refused; the payload is kept here too, so it survives the device).
-- ===========================================================================
create table public.sync_flags (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null,
  store_id uuid not null,
  register_id uuid,
  order_id uuid,
  variant_id uuid,
  kind text not null check (kind in (
    'negative_stock', 'price_differs', 'inactive_item', 'inactive_customer', 'late_shift',
    'receipt_number_conflict', 'offline_approval', 'member_inactive', 'revoked_key', 'approver_inactive')),
  detail jsonb not null default '{}',
  created_at timestamptz not null default now(),
  resolved_at timestamptz,
  resolved_by uuid references auth.users (id),
  resolution_note text check (char_length(resolution_note) <= 500),
  foreign key (store_id, org_id) references public.stores (id, org_id),
  foreign key (register_id, store_id) references public.registers (id, store_id),
  foreign key (order_id, store_id) references public.orders (id, store_id),
  foreign key (variant_id, org_id) references public.product_variants (id, org_id)
);
create index sync_flags_open_idx on public.sync_flags (store_id, created_at desc) where resolved_at is null;
create index sync_flags_org_id_idx on public.sync_flags (org_id);
create index sync_flags_order_idx on public.sync_flags (order_id);

create table public.sync_failures (
  client_uuid uuid primary key,
  org_id uuid not null,
  store_id uuid not null,
  register_id uuid not null,
  kind text not null default 'sale' check (kind in ('sale')),
  payload jsonb not null,
  hint text,
  detail text,
  attempts integer not null default 1,
  reported_by uuid not null references auth.users (id),
  first_at timestamptz not null default now(),
  last_at timestamptz not null default now(),
  resolved_at timestamptz,
  resolved_by uuid references auth.users (id),
  resolution text check (resolution in ('synced', 'dismissed')),
  resolution_note text check (char_length(resolution_note) <= 500),
  foreign key (register_id, store_id) references public.registers (id, store_id),
  foreign key (store_id, org_id) references public.stores (id, org_id)
);
create index sync_failures_open_idx on public.sync_failures (store_id, last_at desc) where resolved_at is null;
create index sync_failures_org_id_idx on public.sync_failures (org_id);

-- ===========================================================================
-- Held orders: carts parked on a register, shared through the database. Read by branch members;
-- written only by the RPCs below, which check the owner (or a manager approval).
-- ===========================================================================
create table public.held_orders (
  cart_uuid uuid primary key,
  org_id uuid not null,
  store_id uuid not null,
  register_id uuid not null,
  owner_member_id uuid not null,
  owner_user_id uuid not null references auth.users (id),
  cart jsonb not null check (length(cart::text) <= 200000),
  status text not null default 'held' check (status in ('held', 'resumed', 'discarded', 'sold')),
  version integer not null default 1,
  parked_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  sync_xid xid8 not null default pg_current_xact_id(),
  foreign key (register_id, store_id) references public.registers (id, store_id),
  foreign key (store_id, org_id) references public.stores (id, org_id)
);
create index held_orders_sync_idx on public.held_orders (register_id, sync_xid, cart_uuid);
create index held_orders_store_idx on public.held_orders (store_id);
create index held_orders_org_id_idx on public.held_orders (org_id);
create trigger touch_sync_xid before insert or update on public.held_orders
  for each row execute function private.touch_sync_xid();
create trigger set_updated_at before update on public.held_orders
  for each row execute function private.set_updated_at();

-- ===========================================================================
-- Devices. One device sells on a register at a time: it owns the receipt sequence.
-- ===========================================================================
create table public.register_devices (
  register_id uuid not null,
  org_id uuid not null,
  store_id uuid not null,
  device_id uuid not null,
  claimed_by uuid not null references auth.users (id),
  claimed_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  pending_count integer not null default 0 check (pending_count >= 0),
  failed_count integer not null default 0 check (failed_count >= 0),
  oldest_pending_at timestamptz,
  app_version text check (char_length(app_version) <= 50),
  -- Set when another device took the register. Its queued sales still sync; it gets no new claim.
  released_at timestamptz,
  primary key (register_id, device_id),
  foreign key (register_id, store_id) references public.registers (id, store_id),
  foreign key (store_id, org_id) references public.stores (id, org_id)
);
create unique index register_devices_current_key on public.register_devices (register_id) where released_at is null;
create index register_devices_store_idx on public.register_devices (store_id);
create index register_devices_org_id_idx on public.register_devices (org_id);

-- ===========================================================================
-- Orders: who synced it, and receipt numbers that collide after a device takeover.
-- ===========================================================================
alter table public.orders
  add column synced_by uuid references auth.users (id),
  add column receipt_dup smallint not null default 0 check (receipt_dup >= 0),
  add column sold_offline boolean not null default false,
  drop constraint orders_register_receipt_seq_key,
  add constraint orders_register_receipt_seq_key unique (register_id, receipt_seq, receipt_dup);

-- ===========================================================================
-- RLS for the new tables: read-only through the API.
-- ===========================================================================
do $$
declare
  t text;
begin
  foreach t in array array['variant_price_history', 'sync_flags', 'sync_failures', 'held_orders', 'register_devices'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('alter table public.%I force row level security', t);
    execute format(
      'create trigger protect_identity_columns before update on public.%I
         for each row execute function private.protect_identity_columns()', t);
    execute format('revoke all on public.%I from anon', t);
    execute format('revoke insert, update, delete, truncate, trigger, references on public.%I from authenticated', t);
  end loop;
end;
$$;

create trigger prevent_delete before delete on public.sync_failures
  for each row execute function private.prevent_delete();
create trigger prevent_delete before delete on public.sync_flags
  for each row execute function private.prevent_delete();

create policy variant_price_history_select on public.variant_price_history for select to authenticated
  using (org_id in (select private.user_org_ids('{owner,manager}')) or (select private.is_super_admin()));
create policy sync_flags_select on public.sync_flags for select to authenticated
  using (store_id in (select private.user_store_ids()) or (select private.is_super_admin()));
create policy sync_failures_select on public.sync_failures for select to authenticated
  using (store_id in (select private.user_store_ids('{owner,manager}'))
         or reported_by = (select auth.uid()) or (select private.is_super_admin()));
create policy held_orders_select on public.held_orders for select to authenticated
  using (store_id in (select private.user_store_ids()) or (select private.is_super_admin()));
-- Device ids are bearer-like (a till proves it holds the register with one): owners/managers only.
create policy register_devices_select on public.register_devices for select to authenticated
  using (store_id in (select private.user_store_ids('{owner,manager}')) or (select private.is_super_admin()));

-- ===========================================================================
-- Shifts can be opened offline: the device picks the id. If another shift is already open
-- on the register, that one is returned and the device moves its queued sales onto it.
-- ===========================================================================
drop function public.open_shift(uuid, bigint, uuid);
create function public.open_shift(p_register_id uuid, p_opening_cash bigint, p_client_uuid uuid default null,
                                  p_shift_id uuid default null)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user_id uuid := auth.uid();
  v_register public.registers%rowtype;
  v_shift public.shifts%rowtype;
  v_id uuid;
begin
  if v_user_id is null then
    raise exception 'Not authenticated' using errcode = '28000';
  end if;

  select r.* into v_register from public.registers r
  join public.stores s on s.id = r.store_id
  where r.id = p_register_id and r.is_active and s.is_active
    and r.store_id in (select private.user_store_ids())
  for update of r;
  if not found then
    raise exception 'Register not available' using errcode = '42501', hint = 'register_unavailable';
  end if;

  if p_opening_cash is null or p_opening_cash < 0 or p_opening_cash > 100000000000 then
    raise exception 'Invalid opening cash' using errcode = '22023', hint = 'invalid_amount';
  end if;

  if p_client_uuid is not null then
    select * into v_shift from public.shifts where client_uuid = p_client_uuid;
    if found then
      if v_shift.register_id <> p_register_id then
        raise exception 'Duplicate request' using errcode = '23505', hint = 'duplicate_request';
      end if;
      return v_shift.id;
    end if;
  end if;
  if p_shift_id is not null then
    select * into v_shift from public.shifts where id = p_shift_id;
    if found then
      if v_shift.register_id <> p_register_id then
        raise exception 'Duplicate request' using errcode = '23505', hint = 'duplicate_request';
      end if;
      return v_shift.id;
    end if;
  end if;

  select id into v_id from public.shifts where register_id = p_register_id and status = 'open';
  if found then
    return v_id;
  end if;

  insert into public.shifts (id, org_id, store_id, register_id, client_uuid, opened_by, opening_cash)
  values (coalesce(p_shift_id, gen_random_uuid()), v_register.org_id, v_register.store_id, v_register.id,
          p_client_uuid, v_user_id, p_opening_cash)
  returning id into v_id;
  return v_id;
end;
$$;

-- ===========================================================================
-- complete_order v3.
-- Device payloads (with device_id) always carry their receipt_seq. A sale is recorded as it
-- happened on the till: archived items, inactive customers and a shift closed meanwhile are
-- flagged, not refused. Prices are the device's when the variant had them in the last 30 days.
-- Optional fields:
--   device_id, offline (sold while offline), acting_member_id + acting_key_id + member_proof
--   (HMAC of "sale|client_uuid|register_id|acting_member_id|expected_total"),
--   approval {approver_member_id, key_id, amount, proof} (HMAC of "approve|client_uuid|amount"),
--   lines[].tax_rate_bp (the tax rate the device priced with).
-- ===========================================================================
create or replace function public.complete_order(p_order jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user_id uuid := auth.uid();
  v_client_uuid uuid;
  v_store public.stores%rowtype;
  v_register public.registers%rowtype;
  v_org public.organizations%rowtype;
  v_existing public.orders%rowtype;
  v_order public.orders%rowtype;
  v_shift public.shifts%rowtype;
  v_customer public.customers%rowtype;
  v_customer_id uuid;
  v_note text;
  v_client_created_at timestamptz;
  v_price_at timestamptz;
  v_device boolean;
  v_actor jsonb;
  v_actor_id uuid;
  v_line jsonb;
  v_idx integer;
  v_variant record;
  v_qty bigint;
  v_unit_price bigint;
  v_tax_rate integer;
  v_gross bigint;
  v_source text;
  v_scale_code text;
  v_plu integer;
  v_value bigint;
  v_lines jsonb := '[]';
  v_pricing_in jsonb := '[]';
  v_pricing jsonb;
  v_total bigint;
  v_discount_total bigint;
  v_subtotal bigint;
  v_approval public.discount_approvals%rowtype;
  v_approved_by uuid;
  v_payment jsonb;
  v_method text;
  v_amount bigint;
  v_tendered bigint;
  v_paid bigint := 0;
  v_change bigint := 0;
  v_seq bigint;
  v_last_seq bigint;
  v_dup smallint := 0;
  v_receipt text;
  v_order_id uuid := gen_random_uuid();
  v_priced jsonb;
  v_flags jsonb := '[]';
  v_flag jsonb;
  i integer;
begin
  if v_user_id is null then
    raise exception 'Not authenticated' using errcode = '28000';
  end if;
  if p_order is null or jsonb_typeof(p_order) is distinct from 'object'
     or jsonb_typeof(p_order -> 'lines') is distinct from 'array'
     or jsonb_typeof(coalesce(p_order -> 'payments', '[]')) is distinct from 'array'
     or jsonb_typeof(p_order -> 'expected_total') is distinct from 'number' then
    raise exception 'Invalid payload' using errcode = '22023', hint = 'invalid_payload';
  end if;
  if not (jsonb_array_length(p_order -> 'lines') between 1 and 200
          and jsonb_array_length(coalesce(p_order -> 'payments', '[]')) <= 10) then
    raise exception 'Invalid payload' using errcode = '22023', hint = 'invalid_payload';
  end if;

  v_client_uuid := (p_order ->> 'client_uuid')::uuid;
  if v_client_uuid is null then
    raise exception 'Invalid payload' using errcode = '22023', hint = 'invalid_payload';
  end if;
  v_device := nullif(p_order ->> 'device_id', '') is not null;

  -- Access: an active branch the caller works in, and an active register of that branch.
  select * into v_store from public.stores s
  where s.id = (p_order ->> 'store_id')::uuid and s.is_active
    and s.id in (select private.user_store_ids());
  if not found then
    raise exception 'Not allowed to sell in this branch' using errcode = '42501', hint = 'not_allowed';
  end if;
  select * into v_register from public.registers r
  where r.id = (p_order ->> 'register_id')::uuid and r.store_id = v_store.id and r.is_active;
  if not found then
    raise exception 'Register not available' using errcode = '42501', hint = 'register_unavailable';
  end if;
  select * into v_org from public.organizations o where o.id = v_store.org_id;
  -- Device mode (record as it happened) is for a till that holds, or held, this register.
  if v_device and not exists (select 1 from public.register_devices d
                              where d.register_id = v_register.id and d.device_id::text = p_order ->> 'device_id') then
    raise exception 'Unknown device' using errcode = '42501', hint = 'unknown_device';
  end if;

  -- Idempotency. The lock serializes concurrent retries of the same key.
  perform pg_advisory_xact_lock(hashtextextended('complete_order:' || v_client_uuid::text, 0));
  select * into v_existing from public.orders o where o.client_uuid = v_client_uuid and o.org_id = v_store.org_id;
  if found then
    if v_existing.store_id <> v_store.id or v_existing.register_id <> v_register.id then
      raise exception 'Duplicate request' using errcode = '23505', hint = 'duplicate_request';
    end if;
    if v_existing.request_hash is distinct from private.order_request_hash(p_order) then
      raise exception 'This key was already used for another sale' using errcode = '23505', hint = 'replay_mismatch',
        detail = jsonb_build_object('order_id', v_existing.id, 'receipt_number', v_existing.receipt_number)::text;
    end if;
    return private.order_result(v_existing, true);
  end if;
  if exists (select 1 from public.orders o where o.client_uuid = v_client_uuid) then
    raise exception 'Duplicate request' using errcode = '23505', hint = 'duplicate_request';
  end if;
  -- A manager closed this refused sale by hand: the till can stop sending it.
  if exists (select 1 from public.sync_failures f where f.client_uuid = v_client_uuid and f.store_id = v_store.id
             and f.resolution = 'dismissed') then
    return jsonb_build_object('order_id', null, 'receipt_number', null, 'replayed', false, 'dismissed', true);
  end if;

  v_client_created_at := private.clamp_device_time(p_order ->> 'client_created_at');
  -- The time old prices are judged at: the device's clock, but never before this device held the
  -- register or a week ago (a backdated sale can't reach a price from long ago).
  v_price_at := greatest(v_client_created_at, now() - interval '7 days',
    (select max(d.claimed_at) from public.register_devices d
     where d.register_id = v_register.id and d.device_id::text = p_order ->> 'device_id'));

  -- Who sold it: the signed-in user, or a member who unlocked the till with their PIN (signed).
  v_actor := private.resolve_actor(v_store.org_id, v_store.id, v_register.id, p_order,
    format('sale|%s|%s|%s|%s|%s', v_client_uuid, v_register.id, p_order ->> 'acting_member_id',
           p_order ->> 'expected_total', private.sale_digest(p_order)),
    v_client_created_at);
  v_actor_id := (v_actor ->> 'user_id')::uuid;
  select coalesce(jsonb_agg(jsonb_build_object('kind', f, 'detail', jsonb_build_object('member_id', v_actor ->> 'member_id'))), '[]')
    into v_flags from jsonb_array_elements_text(v_actor -> 'flags') f;

  -- Shift: a shift of this register. Device sales made before someone closed it are still recorded.
  select * into v_shift from public.shifts s
  where s.id = (p_order ->> 'shift_id')::uuid and s.register_id = v_register.id
  for share;
  if not found or (v_shift.status <> 'open' and not v_device) then
    raise exception 'No open shift on this register' using errcode = 'P0001', hint = 'shift_not_open';
  end if;
  if v_shift.status <> 'open' then
    v_flags := v_flags || jsonb_build_object('kind', 'late_shift', 'detail', jsonb_build_object('shift_id', v_shift.id));
  end if;

  v_customer_id := (p_order ->> 'customer_id')::uuid;
  if v_customer_id is not null then
    select * into v_customer from public.customers c where c.id = v_customer_id and c.org_id = v_store.org_id;
    if not found or (not v_customer.is_active and not v_device) then
      raise exception 'Customer not found' using errcode = 'P0002', hint = 'customer_not_found';
    end if;
    if not v_customer.is_active then
      v_flags := v_flags || jsonb_build_object('kind', 'inactive_customer', 'detail',
                                               jsonb_build_object('customer_id', v_customer_id));
    end if;
  end if;

  v_note := nullif(btrim(p_order ->> 'note'), '');
  if v_note is not null and char_length(v_note) > 500 then
    raise exception 'Note is too long' using errcode = '22001', hint = 'note_too_long';
  end if;

  -- Lines: names and costs come from the catalog. The price is the device's when the variant had
  -- it (with that tax rate) in the last 30 days; anything else is refused.
  for v_line, v_idx in select value, ordinality from jsonb_array_elements(p_order -> 'lines') with ordinality loop
    if jsonb_typeof(v_line) is distinct from 'object' or jsonb_typeof(v_line -> 'quantity') is distinct from 'number'
       or jsonb_typeof(v_line -> 'unit_price') is distinct from 'number'
       or (v_line ? 'tax_rate_bp' and jsonb_typeof(v_line -> 'tax_rate_bp') not in ('number', 'null')) then
      raise exception 'Invalid line' using errcode = '22023', hint = 'invalid_payload';
    end if;

    select v.id, v.sell_by, v.price, v.price_per_kg, v.cost, v.sku, v.scale_plu, v.track_inventory,
           v.is_active and p.is_active as is_active,
           coalesce(nullif(btrim(concat_ws(' - ', p.name_ar, v.name_ar)), ''), p.name_ar) as name_ar,
           case when p.name_en is null then null else concat_ws(' - ', p.name_en, coalesce(v.name_en, v.name_ar)) end as name_en,
           p.tax_rate_bp
      into v_variant
    from public.product_variants v
    join public.products p on p.id = v.product_id
    where v.id = (v_line ->> 'variant_id')::uuid and v.org_id = v_store.org_id;
    if not found or (not v_variant.is_active and not v_device) then
      raise exception 'Product not available' using errcode = 'P0002', hint = 'variant_unavailable';
    end if;
    if not v_variant.is_active then
      v_flags := v_flags || jsonb_build_object('kind', 'inactive_item', 'variant_id', v_variant.id);
    end if;

    v_unit_price := case v_variant.sell_by when 'unit' then v_variant.price else v_variant.price_per_kg end;
    v_tax_rate := v_variant.tax_rate_bp;
    if (v_line ->> 'unit_price')::numeric <> v_unit_price
       or (v_line ->> 'tax_rate_bp') is not null and (v_line ->> 'tax_rate_bp')::numeric <> v_tax_rate then
      if not v_device then
        raise exception 'Price changed' using errcode = 'P0001', hint = 'price_changed',
          detail = jsonb_build_object('variant_id', v_variant.id, 'unit_price', v_unit_price)::text;
      end if;
      if (v_line ->> 'unit_price')::numeric <> trunc((v_line ->> 'unit_price')::numeric)
         or (v_line ->> 'tax_rate_bp') is null
         or (v_line ->> 'tax_rate_bp')::numeric <> trunc((v_line ->> 'tax_rate_bp')::numeric)
         or not private.price_was_valid(v_variant.id, v_variant.sell_by, (v_line ->> 'unit_price')::bigint,
                                        (v_line ->> 'tax_rate_bp')::integer, v_price_at) then
        raise exception 'Unknown price' using errcode = 'P0001', hint = 'price_unknown',
          detail = jsonb_build_object('variant_id', v_variant.id, 'unit_price', v_unit_price)::text;
      end if;
      v_flags := v_flags || jsonb_build_object('kind', 'price_differs', 'variant_id', v_variant.id, 'detail',
        jsonb_build_object('sold_price', (v_line ->> 'unit_price')::bigint, 'current_price', v_unit_price,
                           'sold_tax_rate_bp', (v_line ->> 'tax_rate_bp')::integer, 'current_tax_rate_bp', v_tax_rate));
      v_unit_price := (v_line ->> 'unit_price')::bigint;
      v_tax_rate := (v_line ->> 'tax_rate_bp')::integer;
    end if;

    v_scale_code := nullif(v_line ->> 'scale_barcode', '');
    v_source := 'catalog';
    if (v_line ->> 'quantity')::numeric <> trunc((v_line ->> 'quantity')::numeric) then
      raise exception 'Invalid quantity' using errcode = '22023', hint = 'invalid_quantity';
    end if;
    v_qty := (v_line ->> 'quantity')::numeric;

    if v_scale_code is not null then
      select x.plu, x.value into v_plu, v_value from private.parse_scale_barcode(v_store.scale_barcode, v_scale_code) x;
      if v_plu is null or v_variant.sell_by <> 'weight' or v_variant.scale_plu is null
         or v_variant.scale_plu::integer <> v_plu then
        raise exception 'Scale label does not match the product' using errcode = 'P0001', hint = 'scale_label_invalid';
      end if;
      v_source := 'scale_label';
      if v_store.scale_barcode ->> 'value' = 'weight' then
        v_qty := v_value;
        v_gross := private.div_round(v_qty::numeric * v_unit_price, 1000);
      else
        if v_unit_price = 0 or v_value = 0 then
          raise exception 'Scale label does not match the product' using errcode = 'P0001', hint = 'scale_label_invalid';
        end if;
        v_gross := v_value;
        v_qty := private.div_round(v_value::numeric * 1000, v_unit_price);
      end if;
      if v_qty < 1 or v_qty <> (v_line ->> 'quantity')::numeric then
        raise exception 'Scale label does not match the line' using errcode = 'P0001', hint = 'scale_label_invalid';
      end if;
    elsif v_variant.sell_by = 'unit' then
      if v_qty not between 1 and 100000 then
        raise exception 'Invalid quantity' using errcode = '22023', hint = 'invalid_quantity';
      end if;
      v_gross := v_qty * v_unit_price;
    else
      if v_qty not between 1 and 1000000 then
        raise exception 'Invalid quantity' using errcode = '22023', hint = 'invalid_quantity';
      end if;
      v_gross := private.div_round(v_qty::numeric * v_unit_price, 1000);
    end if;

    v_pricing_in := v_pricing_in || jsonb_build_object(
      'gross', v_gross, 'tax_rate_bp', v_tax_rate, 'discount', v_line -> 'discount');
    v_lines := v_lines || jsonb_build_object(
      'variant_id', v_variant.id, 'name_ar', v_variant.name_ar, 'name_en', v_variant.name_en,
      'sku', v_variant.sku, 'sell_by', v_variant.sell_by, 'quantity', v_qty, 'unit_price', v_unit_price,
      'unit_cost', v_variant.cost, 'tax_rate_bp', v_tax_rate, 'price_source', v_source,
      'scale_barcode', v_scale_code, 'track_inventory', v_variant.track_inventory, 'sort_order', v_idx);
  end loop;

  v_pricing := private.price_order(v_pricing_in, p_order -> 'order_discount', v_org.prices_include_tax);
  v_total := (v_pricing ->> 'total')::bigint;
  v_subtotal := (v_pricing ->> 'subtotal')::bigint;
  v_discount_total := (v_pricing ->> 'discount_total')::bigint;

  if (p_order ->> 'expected_total')::numeric <> v_total then
    raise exception 'Totals do not match' using errcode = 'P0001', hint = 'totals_mismatch',
      detail = jsonb_build_object('total', v_total)::text;
  end if;

  -- Cashier discounts above the org limit need a manager approval for this cart: one given online
  -- (approval_id, within 24 h: the sale may sync late) or signed offline on the device.
  if (v_actor ->> 'role') not in ('owner', 'manager') and v_discount_total > 0
     and v_discount_total::numeric * 10000 > v_subtotal::numeric * v_org.max_cashier_discount_bp then
    if nullif(p_order ->> 'approval_id', '') is not null then
      select * into v_approval from public.discount_approvals a
      where a.id = (p_order ->> 'approval_id')::uuid
        and a.org_id = v_store.org_id and a.store_id = v_store.id
        and a.requested_by in (v_user_id, v_actor_id) and a.order_client_uuid = v_client_uuid
        and a.used_at is null and a.created_at > now() - interval '24 hours'
        and a.approved_amount >= v_discount_total
      for update;
      if not found then
        raise exception 'Discount needs manager approval' using errcode = 'P0001', hint = 'approval_required';
      end if;
      update public.discount_approvals set used_at = now() where id = v_approval.id;
      v_approved_by := v_approval.approved_by;
    else
      -- Signed on the till (no server PIN check): capped. Above the cap the till asks online.
      if jsonb_typeof(p_order -> 'approval' -> 'amount') is distinct from 'number'
         or (p_order -> 'approval' ->> 'amount')::numeric < v_discount_total
         or v_discount_total > v_org.max_offline_approval_amount
         or v_discount_total::numeric * 10000 > v_subtotal::numeric * v_org.max_offline_approval_bp then
        raise exception 'Discount needs manager approval' using errcode = 'P0001', hint = 'approval_required';
      end if;
      v_approved_by := private.verify_approval(v_store.org_id, v_store.id, v_register.id, p_order -> 'approval',
        format('approve|%s|%s', v_client_uuid, p_order -> 'approval' ->> 'amount'), v_client_created_at);
      if v_approved_by is null then
        raise exception 'Discount needs manager approval' using errcode = 'P0001', hint = 'approval_required';
      end if;
      insert into public.discount_approvals (
        org_id, store_id, order_client_uuid, requested_by, approved_by, approved_amount, expires_at, used_at)
      values (v_store.org_id, v_store.id, v_client_uuid, v_actor_id, v_approved_by,
              (p_order -> 'approval' ->> 'amount')::bigint, now(), now());
      v_flags := v_flags || jsonb_build_object('kind', 'offline_approval', 'detail',
        jsonb_build_object('approved_by', v_approved_by, 'amount', v_discount_total));
      if not exists (select 1 from public.org_members m where m.org_id = v_store.org_id and m.user_id = v_approved_by
                     and m.status = 'active' and m.role in ('owner', 'manager')) then
        v_flags := v_flags || jsonb_build_object('kind', 'approver_inactive', 'detail', jsonb_build_object('approved_by', v_approved_by));
      end if;
    end if;
  end if;

  -- Payments: Σ amount = total. Only cash may be over-tendered (change).
  for v_payment in select value from jsonb_array_elements(coalesce(p_order -> 'payments', '[]')) loop
    v_method := v_payment ->> 'method';
    if v_method is null or v_method not in ('cash', 'card', 'instapay', 'wallet')
       or jsonb_typeof(v_payment -> 'amount') is distinct from 'number' then
      raise exception 'Invalid payment' using errcode = '22023', hint = 'invalid_payment';
    end if;
    v_amount := (v_payment ->> 'amount')::numeric;
    if v_amount <= 0 or v_amount::numeric <> (v_payment ->> 'amount')::numeric then
      raise exception 'Invalid payment' using errcode = '22023', hint = 'invalid_payment';
    end if;
    if v_method = 'cash' then
      v_tendered := coalesce((v_payment ->> 'tendered')::numeric, v_amount);
      if v_tendered < v_amount or v_tendered > 100000000000 then
        raise exception 'Invalid payment' using errcode = '22023', hint = 'invalid_payment';
      end if;
      v_change := v_change + (v_tendered - v_amount);
    elsif v_payment ? 'tendered' and jsonb_typeof(v_payment -> 'tendered') is distinct from 'null' then
      raise exception 'Invalid payment' using errcode = '22023', hint = 'invalid_payment';
    end if;
    if char_length(coalesce(v_payment ->> 'reference', '')) > 100 then
      raise exception 'Invalid payment' using errcode = '22023', hint = 'invalid_payment';
    end if;
    v_paid := v_paid + v_amount;
  end loop;
  if v_paid <> v_total then
    raise exception 'Payments do not match the total' using errcode = 'P0001', hint = 'payment_mismatch';
  end if;

  -- Receipt number: per-register sequence, owned by the device that sells on the register.
  insert into public.register_counters (register_id, store_id, org_id)
  values (v_register.id, v_store.id, v_store.org_id)
  on conflict do nothing;
  select c.last_seq into v_last_seq from public.register_counters c where c.register_id = v_register.id for update;
  if v_device and (p_order -> 'receipt_seq' is null or jsonb_typeof(p_order -> 'receipt_seq') = 'null') then
    raise exception 'Invalid receipt number' using errcode = '22023', hint = 'invalid_payload';
  end if;
  if p_order ? 'receipt_seq' and jsonb_typeof(p_order -> 'receipt_seq') is distinct from 'null' then
    if jsonb_typeof(p_order -> 'receipt_seq') is distinct from 'number'
       or (p_order ->> 'receipt_seq')::numeric <> trunc((p_order ->> 'receipt_seq')::numeric)
       or (p_order ->> 'receipt_seq')::numeric not between 1 and v_last_seq + 10000 then
      raise exception 'Invalid receipt number' using errcode = '22023', hint = 'invalid_payload';
    end if;
    v_seq := (p_order ->> 'receipt_seq')::numeric;
  else
    v_seq := v_last_seq + 1;
  end if;
  v_receipt := private.receipt_number(v_store.code, v_register.code, v_seq);
  if exists (select 1 from public.orders o where o.register_id = v_register.id and o.receipt_seq = v_seq)
     or exists (select 1 from public.orders o where o.store_id = v_store.id and o.receipt_number = v_receipt) then
    if not v_device then
      raise exception 'Receipt number already used' using errcode = '23505', hint = 'receipt_number_taken';
    end if;
    -- Two devices printed the same number (after a forced takeover): keep both sales, suffix this one.
    loop
      v_dup := v_dup + 1;
      v_receipt := private.receipt_number(v_store.code, v_register.code, v_seq) || '/' || (v_dup + 1);
      exit when not exists (select 1 from public.orders o
                            where (o.register_id = v_register.id and o.receipt_seq = v_seq and o.receipt_dup = v_dup)
                               or (o.store_id = v_store.id and o.receipt_number = v_receipt));
    end loop;
    v_flags := v_flags || jsonb_build_object('kind', 'receipt_number_conflict', 'detail',
      jsonb_build_object('printed', private.receipt_number(v_store.code, v_register.code, v_seq), 'stored', v_receipt));
  end if;
  update public.register_counters set last_seq = greatest(last_seq, v_seq) where register_id = v_register.id;

  insert into public.orders (
    id, org_id, store_id, register_id, shift_id, customer_id, client_uuid, receipt_number, receipt_seq, receipt_dup,
    status, subtotal, discount_total, order_discount_amount, tax_total, total, paid_total, change_due,
    note, created_by, client_created_at, completed_at, discount_approved_by, request_hash, synced_by, sold_offline)
  values (
    v_order_id, v_store.org_id, v_store.id, v_register.id, v_shift.id, v_customer_id, v_client_uuid,
    v_receipt, v_seq, v_dup,
    'completed', v_subtotal, v_discount_total, (v_pricing ->> 'order_discount')::bigint,
    (v_pricing ->> 'tax_total')::bigint, v_total, v_total, v_change,
    v_note, v_actor_id, v_client_created_at, now(), v_approved_by, private.order_request_hash(p_order),
    v_user_id, coalesce((p_order ->> 'offline')::boolean, false))
  returning * into v_order;

  for i in 0 .. jsonb_array_length(v_lines) - 1 loop
    v_line := v_lines -> i;
    v_priced := v_pricing -> 'lines' -> i;
    insert into public.order_items (
      org_id, store_id, order_id, variant_id, name_ar, name_en, sku, sell_by, quantity, unit_price, unit_cost,
      tax_rate_bp, discount_amount, order_discount_share, tax_amount, line_total, sort_order,
      price_source, scale_barcode)
    values (
      v_store.org_id, v_store.id, v_order_id, (v_line ->> 'variant_id')::uuid, v_line ->> 'name_ar',
      v_line ->> 'name_en', v_line ->> 'sku', (v_line ->> 'sell_by')::public.sell_by,
      (v_line ->> 'quantity')::bigint, (v_line ->> 'unit_price')::bigint, (v_line ->> 'unit_cost')::bigint,
      (v_line ->> 'tax_rate_bp')::integer,
      (v_priced ->> 'line_discount')::bigint + (v_priced ->> 'order_discount_share')::bigint,
      (v_priced ->> 'order_discount_share')::bigint, (v_priced ->> 'tax')::bigint,
      (v_priced ->> 'line_total')::bigint, (v_line ->> 'sort_order')::integer,
      v_line ->> 'price_source', v_line ->> 'scale_barcode');
  end loop;

  insert into public.payments (
    org_id, store_id, shift_id, client_uuid, kind, order_id, method, amount, tendered_amount, change_amount,
    reference, created_by)
  select v_store.org_id, v_store.id, v_shift.id, (p ->> 'client_uuid')::uuid, 'sale', v_order_id,
         (p ->> 'method')::public.payment_method, (p ->> 'amount')::bigint,
         case when p ->> 'method' = 'cash' then coalesce((p ->> 'tendered')::bigint, (p ->> 'amount')::bigint) end,
         case when p ->> 'method' = 'cash'
              then coalesce((p ->> 'tendered')::bigint, (p ->> 'amount')::bigint) - (p ->> 'amount')::bigint end,
         nullif(btrim(p ->> 'reference'), ''), v_actor_id
  from jsonb_array_elements(coalesce(p_order -> 'payments', '[]')) p;

  -- Stock: one sale movement per variant, level rows locked in variant order. Negative stock is allowed.
  insert into public.inventory_levels (store_id, variant_id, org_id, on_hand)
  select distinct v_store.id, (l ->> 'variant_id')::uuid, v_store.org_id, 0
  from jsonb_array_elements(v_lines) l
  where (l ->> 'track_inventory')::boolean
  order by 2
  on conflict do nothing;
  perform 1 from public.inventory_levels lv
  where lv.store_id = v_store.id
    and lv.variant_id in (select (l ->> 'variant_id')::uuid from jsonb_array_elements(v_lines) l
                          where (l ->> 'track_inventory')::boolean)
  order by lv.variant_id
  for update;

  insert into public.inventory_movements (org_id, store_id, variant_id, qty_delta, type, unit_cost, order_id, created_by)
  select v_store.org_id, v_store.id, x.variant_id, -x.qty, 'sale', x.unit_cost, v_order_id, v_actor_id
  from (
    select (l ->> 'variant_id')::uuid as variant_id, sum((l ->> 'quantity')::bigint) as qty,
           max((l ->> 'unit_cost')::bigint) as unit_cost
    from jsonb_array_elements(v_lines) l
    where (l ->> 'track_inventory')::boolean
    group by 1
  ) x
  order by x.variant_id;

  -- Sold while offline: items now below zero go to the manager's review.
  if v_order.sold_offline then
    select v_flags || coalesce(jsonb_agg(jsonb_build_object('kind', 'negative_stock', 'variant_id', lv.variant_id,
                                                            'detail', jsonb_build_object('on_hand', lv.on_hand))), '[]')
      into v_flags
    from public.inventory_levels lv
    where lv.store_id = v_store.id and lv.on_hand < 0
      and lv.variant_id in (select (l ->> 'variant_id')::uuid from jsonb_array_elements(v_lines) l
                            where (l ->> 'track_inventory')::boolean);
  end if;

  for v_flag in select value from jsonb_array_elements(v_flags) loop
    insert into public.sync_flags (org_id, store_id, register_id, order_id, variant_id, kind, detail)
    values (v_store.org_id, v_store.id, v_register.id, v_order_id, (v_flag ->> 'variant_id')::uuid,
            v_flag ->> 'kind', coalesce(v_flag -> 'detail', '{}'));
  end loop;

  -- The cart was held at some point: it is sold now. A failure reported earlier is settled.
  update public.held_orders set status = 'sold', version = version + 1
  where cart_uuid = v_client_uuid and org_id = v_store.org_id and status <> 'sold';
  update public.sync_failures set resolved_at = now(), resolved_by = v_user_id, resolution = 'synced'
  where client_uuid = v_client_uuid and resolved_at is null;

  return private.order_result(v_order, false) || jsonb_build_object('flags', jsonb_array_length(v_flags));
end;
$$;

-- ===========================================================================
-- Held orders. Proof messages: "hold|cart|member|base_version", "resume|cart|member",
-- "discard|cart|member"; an approval for someone else "takeover|resume or discard|cart|member".
-- p_req: {cart_uuid, store_id, register_id, acting_member_id?, acting_key_id?, member_proof?, at?, ...}
-- Returns {ok: true, version} or {ok: false, reason: conflict | not_owner | approval_required | gone}.
-- ===========================================================================
create function private.held_order_context(p_req jsonb)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_store public.stores%rowtype;
  v_register public.registers%rowtype;
begin
  if jsonb_typeof(p_req) is distinct from 'object' or nullif(p_req ->> 'cart_uuid', '') is null then
    raise exception 'Invalid request' using errcode = '22023', hint = 'invalid_payload';
  end if;
  select * into v_store from public.stores s
  where s.id = (p_req ->> 'store_id')::uuid and s.id in (select private.user_store_ids());
  if not found then
    raise exception 'Not allowed' using errcode = '42501', hint = 'not_allowed';
  end if;
  select * into v_register from public.registers r
  where r.id = (p_req ->> 'register_id')::uuid and r.store_id = v_store.id;
  if not found then
    raise exception 'Register not available' using errcode = '42501', hint = 'register_unavailable';
  end if;
  return jsonb_build_object('org_id', v_store.org_id, 'store_id', v_store.id, 'register_id', v_register.id);
end;
$$;

create function public.save_held_order(p_req jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ctx jsonb := private.held_order_context(p_req);
  v_cart_uuid uuid := (p_req ->> 'cart_uuid')::uuid;
  v_base integer := coalesce((p_req ->> 'base_version')::integer, 0);
  v_at timestamptz := private.clamp_device_time(p_req ->> 'at');
  v_actor jsonb;
  v_row public.held_orders%rowtype;
begin
  if jsonb_typeof(p_req -> 'cart') is distinct from 'object' or length((p_req -> 'cart')::text) > 200000 then
    raise exception 'Invalid request' using errcode = '22023', hint = 'invalid_payload';
  end if;
  v_actor := private.resolve_actor((v_ctx ->> 'org_id')::uuid, (v_ctx ->> 'store_id')::uuid,
    (v_ctx ->> 'register_id')::uuid, p_req,
    format('hold|%s|%s|%s', v_cart_uuid, p_req ->> 'acting_member_id', v_base), v_at);

  perform pg_advisory_xact_lock(hashtextextended('held_order:' || v_cart_uuid::text, 0));
  select * into v_row from public.held_orders where cart_uuid = v_cart_uuid for update;
  if not found then
    if exists (select 1 from public.orders o where o.client_uuid = v_cart_uuid) then
      return jsonb_build_object('ok', false, 'reason', 'gone');
    end if;
    if (select count(*) from public.held_orders h
        where h.register_id = (v_ctx ->> 'register_id')::uuid and h.status = 'held') >= 200 then
      return jsonb_build_object('ok', false, 'reason', 'too_many');
    end if;
    insert into public.held_orders (cart_uuid, org_id, store_id, register_id, owner_member_id, owner_user_id, cart, parked_at)
    values (v_cart_uuid, (v_ctx ->> 'org_id')::uuid, (v_ctx ->> 'store_id')::uuid, (v_ctx ->> 'register_id')::uuid,
            (v_actor ->> 'member_id')::uuid, (v_actor ->> 'user_id')::uuid, p_req -> 'cart', coalesce(v_at, now()))
    returning * into v_row;
    return jsonb_build_object('ok', true, 'version', v_row.version);
  end if;

  if v_row.org_id <> (v_ctx ->> 'org_id')::uuid or v_row.store_id <> (v_ctx ->> 'store_id')::uuid then
    raise exception 'Duplicate request' using errcode = '23505', hint = 'duplicate_request';
  end if;
  if v_row.status in ('sold', 'discarded') then
    return jsonb_build_object('ok', false, 'reason', 'gone', 'version', v_row.version);
  end if;
  if v_row.owner_member_id <> (v_actor ->> 'member_id')::uuid then
    return jsonb_build_object('ok', false, 'reason', 'not_owner', 'version', v_row.version);
  end if;
  -- The same write sent again (version already moved past it) is fine.
  if v_row.version = v_base + 1 and v_row.cart = p_req -> 'cart' and v_row.status = 'held' then
    return jsonb_build_object('ok', true, 'version', v_row.version);
  end if;
  if v_row.version <> v_base then
    return jsonb_build_object('ok', false, 'reason', 'conflict', 'version', v_row.version);
  end if;
  update public.held_orders
  set cart = p_req -> 'cart', status = 'held', version = version + 1, parked_at = coalesce(v_at, now()),
      register_id = (v_ctx ->> 'register_id')::uuid
  where cart_uuid = v_cart_uuid
  returning * into v_row;
  return jsonb_build_object('ok', true, 'version', v_row.version);
end;
$$;

-- Resume (p_action = 'resume') or discard ('discard'). Someone other than the owner needs an
-- owner/manager approval ({approver_member_id, key_id, proof} over "takeover|cart|new_member");
-- a resume then makes them the owner, audited as held_order.resume.
create function public.update_held_order(p_req jsonb, p_action text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ctx jsonb := private.held_order_context(p_req);
  v_cart_uuid uuid := (p_req ->> 'cart_uuid')::uuid;
  v_at timestamptz := private.clamp_device_time(p_req ->> 'at');
  v_actor jsonb;
  v_row public.held_orders%rowtype;
  v_approver uuid;
begin
  if p_action is null or p_action not in ('resume', 'discard') then
    raise exception 'Invalid request' using errcode = '22023', hint = 'invalid_payload';
  end if;
  v_actor := private.resolve_actor((v_ctx ->> 'org_id')::uuid, (v_ctx ->> 'store_id')::uuid,
    (v_ctx ->> 'register_id')::uuid, p_req,
    format('%s|%s|%s', p_action, v_cart_uuid, p_req ->> 'acting_member_id'), v_at);

  perform pg_advisory_xact_lock(hashtextextended('held_order:' || v_cart_uuid::text, 0));
  select * into v_row from public.held_orders
  where cart_uuid = v_cart_uuid and org_id = (v_ctx ->> 'org_id')::uuid and store_id = (v_ctx ->> 'store_id')::uuid
  for update;
  if found and v_row.status = 'discarded' and p_action = 'discard' and v_row.owner_member_id = (v_actor ->> 'member_id')::uuid then
    return jsonb_build_object('ok', true, 'version', v_row.version); -- sent again
  end if;
  if not found or v_row.status in ('sold', 'discarded') then
    return jsonb_build_object('ok', false, 'reason', 'gone');
  end if;
  if v_row.status = 'resumed' and p_action = 'resume' and v_row.owner_member_id = (v_actor ->> 'member_id')::uuid then
    return jsonb_build_object('ok', true, 'version', v_row.version); -- sent again
  end if;
  if v_row.status <> 'held' then
    return jsonb_build_object('ok', false, 'reason', 'conflict', 'version', v_row.version);
  end if;

  if v_row.owner_member_id <> (v_actor ->> 'member_id')::uuid then
    v_approver := private.verify_approval((v_ctx ->> 'org_id')::uuid, (v_ctx ->> 'store_id')::uuid,
      (v_ctx ->> 'register_id')::uuid, p_req -> 'approval', format('takeover|%s|%s|%s', p_action, v_cart_uuid, v_actor ->> 'member_id'), v_at);
    if v_approver is null then
      return jsonb_build_object('ok', false, 'reason', 'approval_required');
    end if;
    insert into public.audit_log (org_id, actor_id, action, entity, entity_id, new_data)
    values (v_row.org_id, (v_actor ->> 'user_id')::uuid, 'held_order.' || p_action, 'held_order', v_cart_uuid,
            jsonb_build_object('store_id', v_row.store_id, 'owner_id', v_row.owner_user_id, 'approved_by', v_approver));
  end if;

  update public.held_orders
  set status = case p_action when 'resume' then 'resumed' else 'discarded' end,
      owner_member_id = (v_actor ->> 'member_id')::uuid, owner_user_id = (v_actor ->> 'user_id')::uuid,
      version = version + 1
  where cart_uuid = v_cart_uuid
  returning * into v_row;
  return jsonb_build_object('ok', true, 'version', v_row.version);
end;
$$;

-- owner_member_id / owner_user_id change on a takeover; they're not identity columns of the tenant.

-- ===========================================================================
-- Devices and registers
-- ===========================================================================
create function private.register_last_seq(p_register_id uuid)
returns bigint
language sql
stable
security definer
set search_path = ''
as $$
  select greatest(
    coalesce((select c.last_seq from public.register_counters c where c.register_id = p_register_id), 0),
    coalesce((select max(o.receipt_seq) from public.orders o where o.register_id = p_register_id), 0));
$$;

-- Claims a register for this device. Another device seen in the last 7 days keeps it unless
-- an owner/manager forces the move. Returns {ok, last_seq} or {ok: false, reason: in_use, ...}.
create function public.claim_register(p_register_id uuid, p_device_id uuid, p_force boolean default false)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_register public.registers%rowtype;
  v_row public.register_devices%rowtype;
begin
  if auth.uid() is null then
    raise exception 'Not authenticated' using errcode = '28000';
  end if;
  select r.* into v_register from public.registers r join public.stores s on s.id = r.store_id
  where r.id = p_register_id and r.is_active and s.is_active and r.store_id in (select private.user_store_ids())
  for update of r;
  if not found or p_device_id is null then
    raise exception 'Register not available' using errcode = '42501', hint = 'register_unavailable';
  end if;

  select * into v_row from public.register_devices where register_id = p_register_id and released_at is null;
  if found and v_row.device_id <> p_device_id and v_row.last_seen_at > now() - interval '7 days' then
    if not coalesce(p_force, false) then
      return jsonb_build_object('ok', false, 'reason', 'in_use', 'last_seen_at', v_row.last_seen_at,
                                'pending_count', v_row.pending_count);
    end if;
    if v_register.store_id not in (select private.user_store_ids('{owner,manager}')) then
      raise exception 'Not allowed' using errcode = '42501', hint = 'not_allowed';
    end if;
    insert into public.audit_log (org_id, actor_id, action, entity, entity_id, old_data, new_data)
    values (v_register.org_id, auth.uid(), 'register.takeover', 'registers', p_register_id,
            jsonb_build_object('device_id', v_row.device_id, 'pending_count', v_row.pending_count),
            jsonb_build_object('device_id', p_device_id));
  end if;

  -- A device released earlier (taken over) can't come back on its own: that needs the same force.
  if not coalesce(p_force, false) and exists (
    select 1 from public.register_devices d
    where d.register_id = p_register_id and d.device_id = p_device_id and d.released_at is not null
  ) and (v_row.device_id is null or v_row.device_id <> p_device_id) then
    return jsonb_build_object('ok', false, 'reason', 'in_use', 'last_seen_at', v_row.last_seen_at,
                              'pending_count', coalesce(v_row.pending_count, 0));
  end if;
  if coalesce(p_force, false) and v_register.store_id not in (select private.user_store_ids('{owner,manager}')) then
    raise exception 'Not allowed' using errcode = '42501', hint = 'not_allowed';
  end if;
  update public.register_devices set released_at = now()
  where register_id = p_register_id and released_at is null and device_id <> p_device_id;
  -- Approver keys enrolled on a device that no longer holds the register stop working.
  update private.member_keys set revoked_at = now()
  where register_id = p_register_id and device_id <> p_device_id and revoked_at is null;
  insert into public.register_devices (register_id, org_id, store_id, device_id, claimed_by)
  values (p_register_id, v_register.org_id, v_register.store_id, p_device_id, auth.uid())
  on conflict (register_id, device_id) do update
    set claimed_by = excluded.claimed_by,
        claimed_at = case when register_devices.released_at is null then register_devices.claimed_at else now() end,
        released_at = null, last_seen_at = now();
  return jsonb_build_object('ok', true, 'last_seq', private.register_last_seq(p_register_id));
end;
$$;

-- Every sync cycle. {ok: false, reason: evicted} when another device has taken the register.
create function public.register_heartbeat(p_register_id uuid, p_device_id uuid, p_pending integer,
                                          p_failed integer, p_oldest_pending timestamptz, p_app_version text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.register_devices%rowtype;
begin
  if p_register_id is null or p_register_id not in (
    select r.id from public.registers r where r.store_id in (select private.user_store_ids())
  ) then
    raise exception 'Not allowed' using errcode = '42501', hint = 'not_allowed';
  end if;
  select * into v_row from public.register_devices
  where register_id = p_register_id and device_id = p_device_id for update;
  if not found or v_row.released_at is not null then
    return jsonb_build_object('ok', false, 'reason', 'evicted');
  end if;
  update public.register_devices
  set last_seen_at = now(), pending_count = greatest(coalesce(p_pending, 0), 0),
      failed_count = greatest(coalesce(p_failed, 0), 0),
      oldest_pending_at = private.clamp_device_time(p_oldest_pending::text),
      app_version = left(p_app_version, 50)
  where register_id = p_register_id and device_id = p_device_id;
  return jsonb_build_object('ok', true);
end;
$$;

-- Registers of the caller's branches with their sync health (owners/managers).
-- stale: not seen for sync_alert_hours while a shift is open, or holding sales that old.
create function public.register_sync_status(p_org_id uuid)
returns table (register_id uuid, store_id uuid, store_name text, register_name text, register_code text,
               last_seen_at timestamptz, pending_count integer, failed_count integer,
               oldest_pending_at timestamptz, open_failures bigint, open_flags bigint, stale boolean)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_hours integer;
begin
  if p_org_id is null or p_org_id not in (select private.user_org_ids('{owner,manager}')) then
    raise exception 'Not allowed' using errcode = '42501', hint = 'not_allowed';
  end if;
  select o.sync_alert_hours into v_hours from public.organizations o where o.id = p_org_id;
  return query
  select r.id, s.id, s.name, r.name, r.code, d.last_seen_at, coalesce(d.pending_count, 0), coalesce(d.failed_count, 0),
         d.oldest_pending_at,
         (select count(*) from public.sync_failures f where f.register_id = r.id and f.resolved_at is null),
         (select count(*) from public.sync_flags g where g.register_id = r.id and g.resolved_at is null),
         d.register_id is not null and (
           (d.last_seen_at < now() - make_interval(hours => v_hours)
            and exists (select 1 from public.shifts sh where sh.register_id = r.id and sh.status = 'open'))
           or d.oldest_pending_at < now() - make_interval(hours => v_hours)
           or (d.last_seen_at < now() - make_interval(hours => v_hours) and d.pending_count > 0))
  from public.registers r
  join public.stores s on s.id = r.store_id
  left join public.register_devices d on d.register_id = r.id and d.released_at is null
  where r.org_id = p_org_id and r.is_active and s.is_active
    and s.id in (select private.user_store_ids('{owner,manager}'))
  order by s.name, r.code;
end;
$$;

-- ===========================================================================
-- Failures and flags
-- ===========================================================================
-- The device reports a sale the server refused (kept until a manager settles it).
create function public.report_sync_failure(p_payload jsonb, p_hint text, p_detail text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_client_uuid uuid;
  v_register public.registers%rowtype;
begin
  if jsonb_typeof(p_payload) is distinct from 'object' or length(p_payload::text) > 200000 then
    raise exception 'Invalid request' using errcode = '22023', hint = 'invalid_payload';
  end if;
  v_client_uuid := (p_payload ->> 'client_uuid')::uuid;
  select r.* into v_register from public.registers r
  where r.id = (p_payload ->> 'register_id')::uuid and r.store_id = (p_payload ->> 'store_id')::uuid
    and r.store_id in (select private.user_store_ids());
  if not found or v_client_uuid is null then
    raise exception 'Not allowed' using errcode = '42501', hint = 'not_allowed';
  end if;
  if exists (select 1 from public.orders o where o.client_uuid = v_client_uuid) then
    return; -- it landed after all
  end if;
  if (select count(*) from public.sync_failures f where f.register_id = v_register.id and f.resolved_at is null) >= 1000 then
    raise exception 'Too many open failures' using errcode = '54000', hint = 'too_many';
  end if;
  insert into public.sync_failures (client_uuid, org_id, store_id, register_id, payload, hint, detail, reported_by)
  values (v_client_uuid, v_register.org_id, v_register.store_id, v_register.id, p_payload, left(p_hint, 100),
          left(p_detail, 2000), auth.uid())
  on conflict (client_uuid) do update
    set payload = excluded.payload, hint = excluded.hint, detail = excluded.detail,
        attempts = sync_failures.attempts + 1, last_at = now(), resolved_at = null, resolved_by = null,
        resolution = null
    where sync_failures.store_id = excluded.store_id and sync_failures.reported_by = excluded.reported_by
      and sync_failures.resolution is distinct from 'dismissed';
end;
$$;

-- An owner/manager re-runs a failed sale from the stored payload. Same client_uuid, so it
-- can't land twice. Returns {ok: true, receipt_number} or {ok: false, hint, detail}.
create function public.retry_sync_failure(p_client_uuid uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.sync_failures%rowtype;
  v_result jsonb;
  v_hint text;
  v_detail text;
begin
  select * into v_row from public.sync_failures f
  where f.client_uuid = p_client_uuid and f.store_id in (select private.user_store_ids('{owner,manager}'))
  for update;
  if not found then
    raise exception 'Not allowed' using errcode = '42501', hint = 'not_allowed';
  end if;
  begin
    perform set_config('pos.retry_reported_by', v_row.reported_by::text, true);
    v_result := public.complete_order(v_row.payload);
    perform set_config('pos.retry_reported_by', '', true);
  exception when others then
    perform set_config('pos.retry_reported_by', '', true);
    get stacked diagnostics v_hint = pg_exception_hint, v_detail = pg_exception_detail;
    update public.sync_failures
    set attempts = attempts + 1, last_at = now(), hint = coalesce(nullif(v_hint, ''), 'unknown'), detail = v_detail
    where client_uuid = p_client_uuid;
    return jsonb_build_object('ok', false, 'hint', coalesce(nullif(v_hint, ''), 'unknown'), 'detail', v_detail);
  end;
  update public.sync_failures set resolved_at = now(), resolved_by = auth.uid(), resolution = 'synced'
  where client_uuid = p_client_uuid;
  return jsonb_build_object('ok', true, 'receipt_number', v_result ->> 'receipt_number');
end;
$$;

-- Settles a failure (dismissed with a note) or a flag (seen). Owners/managers of the branch.
create function public.resolve_sync_item(p_kind text, p_id uuid, p_note text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if char_length(coalesce(p_note, '')) > 500 then
    raise exception 'Note is too long' using errcode = '22001', hint = 'note_too_long';
  end if;
  if p_kind = 'flag' then
    update public.sync_flags set resolved_at = now(), resolved_by = auth.uid(), resolution_note = nullif(btrim(p_note), '')
    where id = p_id and resolved_at is null and store_id in (select private.user_store_ids('{owner,manager}'));
  elsif p_kind = 'failure' then
    if nullif(btrim(p_note), '') is null then
      raise exception 'A note is required' using errcode = '22023', hint = 'note_required';
    end if;
    update public.sync_failures
    set resolved_at = now(), resolved_by = auth.uid(), resolution = 'dismissed', resolution_note = btrim(p_note)
    where client_uuid = p_id and resolved_at is null and store_id in (select private.user_store_ids('{owner,manager}'));
  else
    raise exception 'Invalid request' using errcode = '22023', hint = 'invalid_payload';
  end if;
  if not found then
    raise exception 'Not allowed' using errcode = '42501', hint = 'not_allowed';
  end if;
end;
$$;

-- ===========================================================================
-- Till enrollment of an owner/manager: their PIN is checked here (same throttle and audit as every
-- approval), on the register's current device. The browser made the key and keeps it on that till,
-- wrapped by the PIN; it signs only for this register. A new enrollment replaces their previous
-- key on this till. Returns {ok, key_id} or {ok: false, reason} like the approval checks.
-- ===========================================================================
create function public.enroll_till_key(p_register_id uuid, p_device_id uuid, p_member_id uuid, p_pin text,
                                       p_secret text, p_wrapped jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_register public.registers%rowtype;
  v_member public.org_members%rowtype;
  v_check jsonb;
  v_secret bytea;
  v_key_id uuid;
begin
  select r.* into v_register from public.registers r
  where r.id = p_register_id and r.is_active and r.store_id in (select private.user_store_ids());
  if not found then
    raise exception 'Register not available' using errcode = '42501', hint = 'register_unavailable';
  end if;
  if not exists (select 1 from public.register_devices d where d.register_id = p_register_id
                 and d.device_id = p_device_id and d.released_at is null) then
    raise exception 'Unknown device' using errcode = '42501', hint = 'unknown_device';
  end if;
  begin
    v_secret := decode(p_secret, 'base64');
  exception when others then
    v_secret := null;
  end;
  if v_secret is null or length(v_secret) <> 32 or jsonb_typeof(p_wrapped) is distinct from 'object'
     or length(p_wrapped::text) > 1000 then
    raise exception 'Invalid request' using errcode = '22023', hint = 'invalid_payload';
  end if;

  -- The till keeps this key wrapped by the PIN (and bound to that browser): 6 digits, not 4.
  if p_pin is null or p_pin !~ '^[0-9]{6}$' then
    return jsonb_build_object('ok', false, 'reason', 'pin_too_short');
  end if;
  v_check := private.check_approver_pin(v_register.store_id, p_member_id, p_pin);
  if not (v_check ->> 'ok')::boolean then
    return v_check;
  end if;
  select * into v_member from public.org_members where id = p_member_id;

  update private.member_keys set revoked_at = now()
  where member_id = p_member_id and register_id = p_register_id and revoked_at is null;
  insert into private.member_keys (org_id, member_id, user_id, role, secret, wrapped, register_id, device_id)
  values (v_register.org_id, p_member_id, v_member.user_id, v_member.role, v_secret, p_wrapped, p_register_id, p_device_id)
  returning key_id into v_key_id;
  insert into public.audit_log (org_id, actor_id, action, entity, entity_id, new_data)
  values (v_register.org_id, auth.uid(), 'till_key.enroll', 'registers', p_register_id,
          jsonb_build_object('member_id', p_member_id, 'device_id', p_device_id, 'key_id', v_key_id));
  return jsonb_build_object('ok', true, 'key_id', v_key_id);
end;
$$;

revoke all on function public.enroll_till_key(uuid, uuid, uuid, text, text, jsonb) from public, anon;
grant execute on function public.enroll_till_key(uuid, uuid, uuid, text, text, jsonb) to authenticated;

-- ===========================================================================
-- Pull: everything a register needs to sell offline.
-- p_since: committed cursor ('0' first time). p_upper: null on the first page of a pass, then the
-- value returned. p_after: {table: [xid, id]} positions within the pass. Loop until has_more = false,
-- then store upper as the new cursor. Settings, members and keys come in full on every page.
-- ===========================================================================
create function public.pos_sync_pull(p_register_id uuid, p_since text, p_upper text, p_after jsonb,
                                     p_limit integer default 1000)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_register public.registers%rowtype;
  v_store public.stores%rowtype;
  v_org public.organizations%rowtype;
  v_since xid8 := coalesce(nullif(p_since, ''), '0')::xid8;
  v_upper xid8 := coalesce(nullif(p_upper, '')::xid8, pg_snapshot_xmin(pg_current_snapshot()));
  v_limit integer := least(greatest(coalesce(p_limit, 1000), 1), 2000);
  v_after jsonb := coalesce(p_after, '{}');
  v_more boolean := false;
  v_rows jsonb;
  v_result jsonb := '{}';
  v_last jsonb;
  t text;
  v_ax xid8;
  v_aid uuid;
begin
  select * into v_register from public.registers r
  where r.id = p_register_id and r.store_id in (select private.user_store_ids());
  if not found then
    raise exception 'Register not available' using errcode = '42501', hint = 'register_unavailable';
  end if;
  select * into v_store from public.stores where id = v_register.store_id;
  select * into v_org from public.organizations where id = v_register.org_id;

  foreach t in array array['categories', 'products', 'variants', 'customers', 'stock', 'held'] loop
    v_ax := coalesce(v_after -> t ->> 0, '0')::xid8;
    v_aid := coalesce(v_after -> t ->> 1, '00000000-0000-0000-0000-000000000000')::uuid;
    if t = 'categories' then
      select coalesce(jsonb_agg(x.j order by x.sx, x.id), '[]'), (array_agg(jsonb_build_array(x.sx::text, x.id) order by x.sx desc, x.id desc))[1]
        into v_rows, v_last
      from (select c.sync_xid sx, c.id, jsonb_build_object('id', c.id, 'parent_id', c.parent_id, 'name_ar', c.name_ar,
                     'name_en', c.name_en, 'sort_order', c.sort_order, 'is_active', c.is_active) j
            from public.categories c
            where c.org_id = v_org.id and c.sync_xid >= v_since and c.sync_xid < v_upper and (c.sync_xid, c.id) > (v_ax, v_aid)
            order by c.sync_xid, c.id limit v_limit) x;
    elsif t = 'products' then
      select coalesce(jsonb_agg(x.j order by x.sx, x.id), '[]'), (array_agg(jsonb_build_array(x.sx::text, x.id) order by x.sx desc, x.id desc))[1]
        into v_rows, v_last
      from (select p.sync_xid sx, p.id, jsonb_build_object('id', p.id, 'category_id', p.category_id, 'name_ar', p.name_ar,
                     'name_en', p.name_en, 'tax_rate_bp', p.tax_rate_bp, 'image_path', p.image_path,
                     'search_text', p.search_text, 'is_active', p.is_active) j
            from public.products p
            where p.org_id = v_org.id and p.sync_xid >= v_since and p.sync_xid < v_upper and (p.sync_xid, p.id) > (v_ax, v_aid)
            order by p.sync_xid, p.id limit v_limit) x;
    elsif t = 'variants' then
      select coalesce(jsonb_agg(x.j order by x.sx, x.id), '[]'), (array_agg(jsonb_build_array(x.sx::text, x.id) order by x.sx desc, x.id desc))[1]
        into v_rows, v_last
      from (select v.sync_xid sx, v.id, jsonb_build_object('id', v.id, 'product_id', v.product_id, 'name_ar', v.name_ar,
                     'name_en', v.name_en, 'sell_by', v.sell_by, 'price', v.price, 'price_per_kg', v.price_per_kg,
                     'sku', v.sku, 'barcode', v.barcode, 'scale_plu', v.scale_plu,
                     'track_inventory', v.track_inventory, 'low_stock_threshold', v.low_stock_threshold,
                     'sort_order', v.sort_order, 'is_active', v.is_active) j
            from public.product_variants v
            where v.org_id = v_org.id and v.sync_xid >= v_since and v.sync_xid < v_upper and (v.sync_xid, v.id) > (v_ax, v_aid)
            order by v.sync_xid, v.id limit v_limit) x;
    elsif t = 'customers' then
      select coalesce(jsonb_agg(x.j order by x.sx, x.id), '[]'), (array_agg(jsonb_build_array(x.sx::text, x.id) order by x.sx desc, x.id desc))[1]
        into v_rows, v_last
      from (select c.sync_xid sx, c.id, jsonb_build_object('id', c.id, 'name', c.name, 'phone', c.phone,
                     'is_active', c.is_active) j
            from public.customers c
            where c.org_id = v_org.id and c.sync_xid >= v_since and c.sync_xid < v_upper and (c.sync_xid, c.id) > (v_ax, v_aid)
            order by c.sync_xid, c.id limit v_limit) x;
    elsif t = 'stock' then
      select coalesce(jsonb_agg(x.j order by x.sx, x.id), '[]'), (array_agg(jsonb_build_array(x.sx::text, x.id) order by x.sx desc, x.id desc))[1]
        into v_rows, v_last
      from (select l.sync_xid sx, l.variant_id id, jsonb_build_object('variant_id', l.variant_id, 'on_hand', l.on_hand) j
            from public.inventory_levels l
            where l.store_id = v_store.id and l.sync_xid >= v_since and l.sync_xid < v_upper
              and (l.sync_xid, l.variant_id) > (v_ax, v_aid)
            order by l.sync_xid, l.variant_id limit v_limit) x;
    else
      select coalesce(jsonb_agg(x.j order by x.sx, x.id), '[]'), (array_agg(jsonb_build_array(x.sx::text, x.id) order by x.sx desc, x.id desc))[1]
        into v_rows, v_last
      from (select h.sync_xid sx, h.cart_uuid id, jsonb_build_object('cart_uuid', h.cart_uuid,
                     'owner_member_id', h.owner_member_id, 'owner_user_id', h.owner_user_id, 'cart', h.cart,
                     'status', h.status, 'version', h.version, 'parked_at', h.parked_at) j
            from public.held_orders h
            where h.register_id = v_register.id and h.sync_xid >= v_since and h.sync_xid < v_upper
              and (h.sync_xid, h.cart_uuid) > (v_ax, v_aid)
            order by h.sync_xid, h.cart_uuid limit v_limit) x;
    end if;
    v_result := v_result || jsonb_build_object(t, v_rows);
    if jsonb_array_length(v_rows) = v_limit then
      v_more := true;
    end if;
    if v_last is not null then
      v_after := v_after || jsonb_build_object(t, v_last);
    end if;
  end loop;

  return v_result || jsonb_build_object(
    'upper', v_upper::text,
    'after', v_after,
    'has_more', v_more,
    'org', jsonb_build_object('id', v_org.id, 'name', v_org.name, 'max_cashier_discount_bp', v_org.max_cashier_discount_bp,
                              'prices_include_tax', v_org.prices_include_tax, 'sync_alert_hours', v_org.sync_alert_hours,
                              'max_offline_approval_bp', v_org.max_offline_approval_bp,
                              'max_offline_approval_amount', v_org.max_offline_approval_amount),
    'store', jsonb_build_object('id', v_store.id, 'name', v_store.name, 'code', v_store.code, 'phone', v_store.phone,
                                'address', v_store.address, 'receipt_header', v_store.receipt_header,
                                'receipt_footer', v_store.receipt_footer, 'scale_barcode', v_store.scale_barcode,
                                'is_active', v_store.is_active),
    'register', jsonb_build_object('id', v_register.id, 'name', v_register.name, 'code', v_register.code,
                                   'is_active', v_register.is_active),
    'last_seq', private.register_last_seq(v_register.id),
    'shift', (select jsonb_build_object('id', sh.id, 'opened_at', sh.opened_at,
                                        'opened_by_name', nullif(btrim(pr.full_name), ''))
              from public.shifts sh left join public.profiles pr on pr.id = sh.opened_by
              where sh.register_id = v_register.id and sh.status = 'open'),
    'members', (select coalesce(jsonb_agg(jsonb_build_object(
                  'member_id', m.id, 'user_id', m.user_id, 'name', nullif(btrim(pr.full_name), ''), 'role', m.role,
                  'key_id', k.key_id, 'wrapped', k.wrapped) order by m.role, pr.full_name), '[]')
                from public.org_members m
                left join public.profiles pr on pr.id = m.user_id
                -- Only cashiers' own keys travel: never an owner's or manager's (see member_keys).
                left join private.member_keys k on k.member_id = m.id and k.revoked_at is null
                  and k.register_id is null and m.role = 'cashier'
                where m.org_id = v_org.id and m.status = 'active'
                  and private.member_can_access_store(m.id, v_store.id)),
    -- Keys enrolled on this register that still work; the till drops any other it holds.
    'till_keys', (select coalesce(jsonb_agg(jsonb_build_object('key_id', k.key_id, 'member_id', k.member_id)), '[]')
                  from private.member_keys k join public.org_members m on m.id = k.member_id
                  where k.register_id = v_register.id and k.revoked_at is null and m.status = 'active'
                    and m.role in ('owner', 'manager') and private.member_can_access_store(m.id, v_store.id)));
end;
$$;

-- ===========================================================================
-- Grants
-- ===========================================================================
revoke all on function public.set_my_pin(uuid, text, text, jsonb) from public, anon;
revoke all on function public.my_offline_key_status(uuid) from public, anon;
revoke all on function public.open_shift(uuid, bigint, uuid, uuid) from public, anon;
revoke all on function public.save_held_order(jsonb) from public, anon;
revoke all on function public.update_held_order(jsonb, text) from public, anon;
revoke all on function public.claim_register(uuid, uuid, boolean) from public, anon;
revoke all on function public.register_heartbeat(uuid, uuid, integer, integer, timestamptz, text) from public, anon;
revoke all on function public.register_sync_status(uuid) from public, anon;
revoke all on function public.report_sync_failure(jsonb, text, text) from public, anon;
revoke all on function public.retry_sync_failure(uuid) from public, anon;
revoke all on function public.resolve_sync_item(text, uuid, text) from public, anon;
revoke all on function public.pos_sync_pull(uuid, text, text, jsonb, integer) from public, anon;
grant execute on function public.set_my_pin(uuid, text, text, jsonb) to authenticated;
grant execute on function public.my_offline_key_status(uuid) to authenticated;
grant execute on function public.open_shift(uuid, bigint, uuid, uuid) to authenticated;
grant execute on function public.save_held_order(jsonb) to authenticated;
grant execute on function public.update_held_order(jsonb, text) to authenticated;
grant execute on function public.claim_register(uuid, uuid, boolean) to authenticated;
grant execute on function public.register_heartbeat(uuid, uuid, integer, integer, timestamptz, text) to authenticated;
grant execute on function public.register_sync_status(uuid) to authenticated;
grant execute on function public.report_sync_failure(jsonb, text, text) to authenticated;
grant execute on function public.retry_sync_failure(uuid) to authenticated;
grant execute on function public.resolve_sync_item(text, uuid, text) to authenticated;
grant execute on function public.pos_sync_pull(uuid, text, text, jsonb, integer) to authenticated;

revoke all on all functions in schema private from public, anon;
grant execute on all functions in schema private to authenticated, service_role;
