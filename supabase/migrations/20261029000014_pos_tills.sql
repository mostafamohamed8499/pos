-- 0014 Before merging Phase 3:
--   * import/export carries scale PLUs (import_products saves scale_plu; empty keeps the current one)
--   * one throttled PIN check (private.check_approver_pin) for discount approvals and held-order takeovers
--   * approve_held_order: resuming another cashier's held order needs a manager PIN and is audited

-- ---------------------------------------------------------------------------
-- Import: scale_plu (weight items only; the app validates format and uniqueness first,
-- the unique index on (org_id, scale_plu::integer) is the last line of defence).
-- ---------------------------------------------------------------------------
create or replace function public.import_products(p_store_id uuid, p_rows jsonb)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_user_id uuid := auth.uid();
  v_org_id uuid;
  r jsonb;
  v_category_id uuid;
  v_product_id uuid;
  v_variant public.product_variants%rowtype;
  v_variant_id uuid;
  v_key text;
  v_groups jsonb := '{}'::jsonb;
  v_created_products integer := 0;
  v_created_variants integer := 0;
  v_updated_variants integer := 0;
  v_created_categories integer := 0;
  v_stock_rows integer := 0;
begin
  if v_user_id is null then
    raise exception 'Not authenticated' using errcode = '28000';
  end if;
  if jsonb_typeof(p_rows) <> 'array' or jsonb_array_length(p_rows) = 0 then
    raise exception 'No rows to import' using errcode = '22023';
  end if;
  if jsonb_array_length(p_rows) > 5000 then
    raise exception 'Too many rows (max 5000)' using errcode = '22023';
  end if;
  if p_store_id is null or p_store_id not in (select private.user_store_ids('{owner,manager}')) then
    raise exception 'Not allowed to import into this branch' using errcode = '42501';
  end if;

  select s.org_id into v_org_id from public.stores s where s.id = p_store_id;

  for r in select * from jsonb_array_elements(p_rows) loop
    -- Category: match by Arabic or English name (normalized), create if missing.
    v_category_id := null;
    if nullif(btrim(r ->> 'category'), '') is not null then
      select c.id into v_category_id
      from public.categories c
      where c.org_id = v_org_id
        and (private.normalize_search(c.name_ar) = private.normalize_search(btrim(r ->> 'category'))
             or private.normalize_search(c.name_en) = private.normalize_search(btrim(r ->> 'category')))
      order by c.is_active desc, c.created_at
      limit 1;

      if v_category_id is null then
        insert into public.categories (org_id, name_ar, sort_order)
        values (v_org_id, btrim(r ->> 'category'),
                coalesce((select max(sort_order) + 1 from public.categories where org_id = v_org_id), 0))
        returning id into v_category_id;
        v_created_categories := v_created_categories + 1;
      end if;
    end if;

    v_variant := null;
    if nullif(r ->> 'sku', '') is not null then
      select * into v_variant from public.product_variants v
      where v.org_id = v_org_id and v.sku = r ->> 'sku';
    elsif nullif(r ->> 'barcode', '') is not null then
      select * into v_variant from public.product_variants v
      where v.org_id = v_org_id and v.barcode = r ->> 'barcode';
    end if;

    if v_variant.id is not null then
      -- Update existing variant + its product. `active` is per variant (one row = one
      -- variant), so it never archives/restores the whole product.
      perform private.assert_sell_by_unchanged(v_variant.id, (r ->> 'sell_by')::public.sell_by);
      update public.products p set
        name_ar = r ->> 'name_ar',
        name_en = nullif(r ->> 'name_en', ''),
        category_id = v_category_id
      where p.id = v_variant.product_id;

      update public.product_variants v set
        name_ar = nullif(r ->> 'variant_ar', ''),
        name_en = nullif(r ->> 'variant_en', ''),
        sell_by = (r ->> 'sell_by')::public.sell_by,
        price = (r ->> 'price')::bigint,
        price_per_kg = (r ->> 'price_per_kg')::bigint,
        cost = (r ->> 'cost')::bigint,
        barcode = coalesce(nullif(r ->> 'barcode', ''), v.barcode),
        low_stock_threshold = (r ->> 'low_stock')::bigint,
        scale_plu = coalesce(nullif(r ->> 'scale_plu', ''), v.scale_plu),
        is_active = coalesce((r ->> 'active')::boolean, v.is_active)
      where v.id = v_variant.id;
      v_updated_variants := v_updated_variants + 1;
    else
      -- Create: group variant rows into one product.
      v_product_id := null;
      if nullif(r ->> 'variant_ar', '') is not null then
        v_key := private.normalize_search(r ->> 'name_ar') || '|' || coalesce(v_category_id::text, '');
        v_product_id := (v_groups ->> v_key)::uuid;
        -- A new variant row for a product that already exists joins that product.
        if v_product_id is null then
          select p.id into v_product_id
          from public.products p
          where p.org_id = v_org_id
            and p.category_id is not distinct from v_category_id
            and private.normalize_search(p.name_ar) = private.normalize_search(r ->> 'name_ar')
          order by p.is_active desc, p.created_at
          limit 1;
          if v_product_id is not null then
            v_groups := v_groups || jsonb_build_object(v_key, v_product_id);
          end if;
        end if;
      end if;

      if v_product_id is null then
        insert into public.products (org_id, category_id, name_ar, name_en, is_active)
        values (v_org_id, v_category_id, r ->> 'name_ar', nullif(r ->> 'name_en', ''),
                coalesce((r ->> 'active')::boolean, true))
        returning id into v_product_id;
        v_created_products := v_created_products + 1;
        if v_key is not null and nullif(r ->> 'variant_ar', '') is not null then
          v_groups := v_groups || jsonb_build_object(v_key, v_product_id);
        end if;
      end if;
      v_key := null;

      insert into public.product_variants (
        org_id, product_id, name_ar, name_en, sell_by, price, price_per_kg, cost, sku, barcode,
        scale_plu, low_stock_threshold, is_active, sort_order
      ) values (
        v_org_id, v_product_id, nullif(r ->> 'variant_ar', ''), nullif(r ->> 'variant_en', ''),
        (r ->> 'sell_by')::public.sell_by, (r ->> 'price')::bigint, (r ->> 'price_per_kg')::bigint,
        (r ->> 'cost')::bigint, nullif(r ->> 'sku', ''), nullif(r ->> 'barcode', ''),
        nullif(r ->> 'scale_plu', ''), (r ->> 'low_stock')::bigint, coalesce((r ->> 'active')::boolean, true),
        (select count(*) from public.product_variants where product_id = v_product_id)
      )
      returning id into v_variant_id;
      v_created_variants := v_created_variants + 1;

      -- Opening stock only for newly created variants, so re-imports never double stock.
      if coalesce((r ->> 'stock')::bigint, 0) > 0 then
        insert into public.inventory_movements (
          org_id, store_id, variant_id, qty_delta, type, reason_code, unit_cost, reason, created_by
        ) values (
          v_org_id, p_store_id, v_variant_id, (r ->> 'stock')::bigint, 'opening', 'import',
          (r ->> 'cost')::bigint, null, v_user_id
        );
        v_stock_rows := v_stock_rows + 1;
      end if;
    end if;
  end loop;

  return jsonb_build_object(
    'created_products', v_created_products,
    'created_variants', v_created_variants,
    'updated_variants', v_updated_variants,
    'created_categories', v_created_categories,
    'stock_movements', v_stock_rows
  );
end;
$$;


-- ---------------------------------------------------------------------------
-- Approver PIN check shared by every approval. Same rules as 0013: a cashier with 10 wrong
-- PINs in the last hour is refused; every 5th failure locks the PIN 15 min, doubling up to
-- 24 h; only a correct PIN or set_my_pin resets; failures are audited as pin.failed.
-- Returns {ok, reason?, approver_user_id?}. Never raises on a wrong PIN, so failures commit.
-- ---------------------------------------------------------------------------
create function private.check_approver_pin(p_store_id uuid, p_approver_member_id uuid, p_pin text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user_id uuid := auth.uid();
  v_org_id uuid;
  v_approver public.org_members%rowtype;
  v_pin public.member_pins%rowtype;
  v_failures integer;
begin
  if v_user_id is null then
    raise exception 'Not authenticated' using errcode = '28000';
  end if;
  if p_store_id is null or p_store_id not in (select private.user_store_ids()) then
    raise exception 'Not allowed' using errcode = '42501', hint = 'not_allowed';
  end if;
  select s.org_id into v_org_id from public.stores s where s.id = p_store_id and s.is_active;
  if v_org_id is null then
    raise exception 'Not allowed' using errcode = '42501', hint = 'not_allowed';
  end if;

  perform pg_advisory_xact_lock(hashtextextended('pin_attempts:' || v_user_id::text, 0));
  if (select count(*) from public.audit_log a
      where a.actor_id = v_user_id and a.action = 'pin.failed' and a.created_at > now() - interval '1 hour') >= 10 then
    return jsonb_build_object('ok', false, 'reason', 'too_many_attempts');
  end if;

  select * into v_approver from public.org_members m
  where m.id = p_approver_member_id and m.org_id = v_org_id and m.status = 'active'
    and m.role in ('owner', 'manager');
  if not found or not private.member_can_access_store(v_approver.id, p_store_id) then
    return jsonb_build_object('ok', false, 'reason', 'not_approver');
  end if;

  select * into v_pin from public.member_pins where member_id = v_approver.id for update;
  if not found then
    return jsonb_build_object('ok', false, 'reason', 'no_pin');
  end if;
  if v_pin.locked_until is not null and v_pin.locked_until > now() then
    return jsonb_build_object('ok', false, 'reason', 'locked');
  end if;

  if p_pin is null or p_pin !~ '^[0-9]{4,6}$'
     or extensions.crypt(p_pin, v_pin.pin_hash) <> v_pin.pin_hash then
    v_failures := v_pin.failed_attempts + 1;
    update public.member_pins
    set failed_attempts = v_failures,
        locked_until = case
          when v_failures % 5 = 0
            then now() + least(interval '15 minutes' * power(2, v_failures / 5 - 1), interval '24 hours')
          else locked_until
        end
    where member_id = v_approver.id;
    insert into public.audit_log (org_id, actor_id, action, entity, entity_id, new_data)
    values (v_org_id, v_user_id, 'pin.failed', 'member_pins', v_approver.id,
            jsonb_build_object('store_id', p_store_id, 'failed_attempts', v_failures));
    return jsonb_build_object('ok', false, 'reason', case when v_failures % 5 = 0 then 'locked' else 'wrong_pin' end);
  end if;

  update public.member_pins set failed_attempts = 0, locked_until = null where member_id = v_approver.id;
  return jsonb_build_object('ok', true, 'approver_user_id', v_approver.user_id, 'org_id', v_org_id);
end;
$$;

create or replace function public.request_discount_approval(
  p_store_id uuid,
  p_order_client_uuid uuid,
  p_approver_member_id uuid,
  p_pin text,
  p_amount bigint
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_check jsonb;
  v_id uuid;
begin
  if p_order_client_uuid is null or p_amount is null or p_amount <= 0 then
    raise exception 'Invalid request' using errcode = '22023', hint = 'invalid_payload';
  end if;
  v_check := private.check_approver_pin(p_store_id, p_approver_member_id, p_pin);
  if not (v_check ->> 'ok')::boolean then
    return v_check;
  end if;

  insert into public.discount_approvals (
    org_id, store_id, order_client_uuid, requested_by, approved_by, approved_amount, expires_at)
  values ((v_check ->> 'org_id')::uuid, p_store_id, p_order_client_uuid, auth.uid(),
          (v_check ->> 'approver_user_id')::uuid, p_amount, now() + interval '10 minutes')
  returning id into v_id;
  return jsonb_build_object('ok', true, 'approval_id', v_id);
end;
$$;

-- ---------------------------------------------------------------------------
-- Held orders live on the device, so the database can't see whose cart is whose; it records
-- the approval instead. A cashier resuming another member's held order needs an owner or
-- manager PIN, and the takeover is written to audit_log (held_order.resume). The owner must
-- be an active member of the branch's org, so the log always names a real person.
-- ---------------------------------------------------------------------------
create function public.approve_held_order(
  p_store_id uuid,
  p_cart_uuid uuid,
  p_owner_user_id uuid,
  p_approver_member_id uuid,
  p_pin text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_check jsonb;
begin
  if p_cart_uuid is null or p_owner_user_id is null or p_owner_user_id = auth.uid() then
    raise exception 'Invalid request' using errcode = '22023', hint = 'invalid_payload';
  end if;
  if not exists (
    select 1 from public.org_members m join public.stores s on s.org_id = m.org_id
    where s.id = p_store_id and m.user_id = p_owner_user_id
  ) then
    raise exception 'Invalid request' using errcode = '22023', hint = 'invalid_payload';
  end if;

  v_check := private.check_approver_pin(p_store_id, p_approver_member_id, p_pin);
  if not (v_check ->> 'ok')::boolean then
    return v_check;
  end if;

  insert into public.audit_log (org_id, actor_id, action, entity, entity_id, new_data)
  values ((v_check ->> 'org_id')::uuid, auth.uid(), 'held_order.resume', 'held_order', p_cart_uuid,
          jsonb_build_object('store_id', p_store_id, 'owner_id', p_owner_user_id,
                             'approved_by', (v_check ->> 'approver_user_id')::uuid));
  return jsonb_build_object('ok', true);
end;
$$;

revoke all on function public.request_discount_approval(uuid, uuid, uuid, text, bigint) from public, anon;
grant execute on function public.request_discount_approval(uuid, uuid, uuid, text, bigint) to authenticated;
revoke all on function public.approve_held_order(uuid, uuid, uuid, uuid, text) from public, anon;
grant execute on function public.approve_held_order(uuid, uuid, uuid, uuid, text) to authenticated;
revoke all on function public.import_products(uuid, jsonb) from public, anon;
grant execute on function public.import_products(uuid, jsonb) to authenticated;

revoke all on all functions in schema private from public, anon;
grant execute on all functions in schema private to authenticated, service_role;
