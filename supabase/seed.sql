-- Local development seed. Runs after migrations on `supabase db reset`. NEVER run in production.
--
-- Demo logins (local only; password for all: Demo-1234):
--   owner@demo.test    owner of "محمصة النخبة"
--   cashier@demo.test  cashier, Maadi branch only
--   owner-b@demo.test  owner of a second org (to eyeball tenant isolation)
--   admin@demo.test    platform super admin
-- PINs (till unlock, user switch and approvals, offline too): owner@demo.test 258046 (owners/managers need
-- 6 digits to set up a till), cashier@demo.test 147036

-- ---------------------------------------------------------------------------
-- Auth users (+ email identities so password sign-in works)
-- ---------------------------------------------------------------------------
create function pg_temp.seed_user(p_id uuid, p_email text, p_full_name text) returns void
language sql as $$
  insert into auth.users (
    instance_id, id, aud, role, email, encrypted_password, email_confirmed_at,
    raw_app_meta_data, raw_user_meta_data, created_at, updated_at,
    confirmation_token, recovery_token, email_change_token_new, email_change
  ) values (
    '00000000-0000-0000-0000-000000000000', p_id, 'authenticated', 'authenticated', p_email,
    extensions.crypt('Demo-1234', extensions.gen_salt('bf')), now(),
    '{"provider":"email","providers":["email"]}',
    jsonb_build_object('full_name', p_full_name, 'locale', 'ar'),
    now(), now(), '', '', '', ''
  );
  insert into auth.identities (id, user_id, provider_id, provider, identity_data, last_sign_in_at, created_at, updated_at)
  values (
    gen_random_uuid(), p_id, p_id::text, 'email',
    jsonb_build_object('sub', p_id::text, 'email', p_email, 'email_verified', true),
    now(), now(), now()
  );
$$;

select pg_temp.seed_user('d0000000-0000-4000-8000-000000000001', 'owner@demo.test', 'أحمد صاحب المحل');
select pg_temp.seed_user('d0000000-0000-4000-8000-000000000002', 'cashier@demo.test', 'منى الكاشير');
select pg_temp.seed_user('d0000000-0000-4000-8000-000000000003', 'owner-b@demo.test', 'Owner B');
select pg_temp.seed_user('d0000000-0000-4000-8000-000000000004', 'admin@demo.test', 'Platform Admin');

insert into public.platform_admins (user_id) values ('d0000000-0000-4000-8000-000000000004');

-- ---------------------------------------------------------------------------
-- Demo org: محمصة النخبة / Al-Nokhba Roastery
-- ---------------------------------------------------------------------------
insert into public.organizations (id, name, slug, created_by) values
  ('d1000000-0000-4000-8000-000000000001', 'محمصة النخبة', 'al-nokhba', 'd0000000-0000-4000-8000-000000000001');

insert into public.org_members (id, org_id, user_id, role) values
  ('d2000000-0000-4000-8000-000000000001', 'd1000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-000000000001', 'owner'),
  ('d2000000-0000-4000-8000-000000000002', 'd1000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-000000000002', 'cashier');

insert into public.stores (id, org_id, name, code, phone, address, receipt_footer) values
  ('d3000000-0000-4000-8000-000000000001', 'd1000000-0000-4000-8000-000000000001', 'فرع المعادي', 'MAADI',
   '0225250000', 'شارع 9، المعادي، القاهرة', 'شكرًا لزيارتكم');

insert into public.member_stores (member_id, store_id, org_id) values
  ('d2000000-0000-4000-8000-000000000002', 'd3000000-0000-4000-8000-000000000001', 'd1000000-0000-4000-8000-000000000001');

insert into public.registers (org_id, store_id, name, code) values
  ('d1000000-0000-4000-8000-000000000001', 'd3000000-0000-4000-8000-000000000001', 'كاشير 1', 'R1');

insert into public.subscriptions (org_id, plan_id, status, trial_ends_at)
select 'd1000000-0000-4000-8000-000000000001', id, 'trialing', now() + make_interval(days => trial_days)
from public.plans where is_default;

-- Categories
insert into public.categories (id, org_id, name_ar, name_en, sort_order) values
  ('d4000000-0000-4000-8000-000000000001', 'd1000000-0000-4000-8000-000000000001', 'مكسرات', 'Nuts', 1),
  ('d4000000-0000-4000-8000-000000000002', 'd1000000-0000-4000-8000-000000000001', 'توابل', 'Spices', 2),
  ('d4000000-0000-4000-8000-000000000003', 'd1000000-0000-4000-8000-000000000001', 'بن', 'Coffee', 3),
  ('d4000000-0000-4000-8000-000000000004', 'd1000000-0000-4000-8000-000000000001', 'حلويات', 'Sweets', 4),
  ('d4000000-0000-4000-8000-000000000005', 'd1000000-0000-4000-8000-000000000001', 'مشروبات', 'Drinks', 5);

-- Products + variants. Prices in piasters; by-weight prices are per kg.
-- Opening stock: grams for weight items, pieces for unit items.
create function pg_temp.seed_product(
  p_category uuid, p_name_ar text, p_name_en text,
  p_variants jsonb -- [{name_ar, name_en, sell_by, price, price_per_kg, cost, sku, barcode, plu, stock}]
) returns void language plpgsql as $$
declare
  v_org uuid := 'd1000000-0000-4000-8000-000000000001';
  v_store uuid := 'd3000000-0000-4000-8000-000000000001';
  v_product uuid;
  v_variant uuid;
  v jsonb;
  i int := 0;
begin
  insert into public.products (org_id, category_id, name_ar, name_en)
  values (v_org, p_category, p_name_ar, p_name_en)
  returning id into v_product;

  for v in select * from jsonb_array_elements(p_variants) loop
    insert into public.product_variants (
      org_id, product_id, name_ar, name_en, sell_by, price, price_per_kg, cost, sku, barcode, scale_plu, sort_order
    ) values (
      v_org, v_product, v ->> 'name_ar', v ->> 'name_en', (v ->> 'sell_by')::public.sell_by,
      (v ->> 'price')::bigint, (v ->> 'price_per_kg')::bigint, (v ->> 'cost')::bigint,
      v ->> 'sku', v ->> 'barcode', v ->> 'plu', i
    ) returning id into v_variant;

    insert into public.inventory_movements (org_id, store_id, variant_id, qty_delta, type, unit_cost, reason, created_by)
    values (v_org, v_store, v_variant, (v ->> 'stock')::bigint, 'opening', (v ->> 'cost')::bigint,
            'Opening stock (seed)', 'd0000000-0000-4000-8000-000000000001');
    i := i + 1;
  end loop;
end;
$$;

-- By weight
select pg_temp.seed_product('d4000000-0000-4000-8000-000000000001', 'لوز محمص', 'Roasted almonds',
  '[{"sell_by":"weight","price_per_kg":48000,"cost":38000,"sku":"NUT-ALM","plu":"101","stock":25000}]');
select pg_temp.seed_product('d4000000-0000-4000-8000-000000000001', 'كاجو', 'Cashews',
  '[{"sell_by":"weight","price_per_kg":62000,"cost":50000,"sku":"NUT-CSH","plu":"102","stock":18000}]');
select pg_temp.seed_product('d4000000-0000-4000-8000-000000000001', 'فستق حلبي', 'Pistachios',
  '[{"sell_by":"weight","price_per_kg":95000,"cost":80000,"sku":"NUT-PIS","plu":"103","stock":10000}]');
select pg_temp.seed_product('d4000000-0000-4000-8000-000000000002', 'كمون', 'Cumin',
  '[{"sell_by":"weight","price_per_kg":30000,"cost":22000,"sku":"SPC-CUM","plu":"201","stock":8000}]');
select pg_temp.seed_product('d4000000-0000-4000-8000-000000000002', 'فلفل أسود', 'Black pepper',
  '[{"sell_by":"weight","price_per_kg":40000,"cost":30000,"sku":"SPC-BPP","plu":"202","stock":6000}]');
select pg_temp.seed_product('d4000000-0000-4000-8000-000000000003', 'بن برازيلي محوج', 'Brazilian coffee with cardamom',
  '[{"name_ar":"فاتح","name_en":"Light roast","sell_by":"weight","price_per_kg":52000,"cost":40000,"sku":"COF-BR-L","plu":"301","stock":20000},
    {"name_ar":"غامق","name_en":"Dark roast","sell_by":"weight","price_per_kg":54000,"cost":41000,"sku":"COF-BR-D","plu":"302","stock":15000}]');
select pg_temp.seed_product('d4000000-0000-4000-8000-000000000004', 'ملبن', 'Malban',
  '[{"sell_by":"weight","price_per_kg":16000,"cost":11000,"sku":"SWT-MLB","plu":"401","stock":12000}]');

-- By unit
select pg_temp.seed_product('d4000000-0000-4000-8000-000000000005', 'مياه معدنية 600 مل', 'Mineral water 600 ml',
  '[{"sell_by":"unit","price":700,"cost":450,"sku":"DRK-WTR-600","barcode":"6224000000011","stock":120}]');
select pg_temp.seed_product('d4000000-0000-4000-8000-000000000004', 'علبة شوكولاتة', 'Chocolate box',
  '[{"sell_by":"unit","price":8500,"cost":6000,"sku":"SWT-CHOC-BOX","barcode":"6224000000028","stock":30}]');
select pg_temp.seed_product('d4000000-0000-4000-8000-000000000003', 'بن مطحون عبوة 250 جم', 'Ground coffee 250 g pack',
  '[{"sell_by":"unit","price":15000,"cost":11000,"sku":"COF-PK-250","barcode":"6224000000035","stock":40}]');

insert into public.customers (org_id, name, phone) values
  ('d1000000-0000-4000-8000-000000000001', 'محمد علي', '01001234567');

-- PINs for the demo owner (258046) and cashier (147036), local only, with their member keys (made by the
-- browser in real use: a random secret, wrapped by the PIN, see offline/keys.ts). The owner's own key
-- never reaches a till: the owner enrolls on each till from its lock screen (enroll_till_key).
insert into public.member_pins (member_id, org_id, pin_hash, pin_length) values
  ('d2000000-0000-4000-8000-000000000001', 'd1000000-0000-4000-8000-000000000001',
   extensions.crypt('258046', extensions.gen_salt('bf', 8)), 6),
  ('d2000000-0000-4000-8000-000000000002', 'd1000000-0000-4000-8000-000000000001',
   extensions.crypt('147036', extensions.gen_salt('bf', 8)), 6);
insert into private.member_keys (org_id, member_id, user_id, role, secret, wrapped) values
  ('d1000000-0000-4000-8000-000000000001', 'd2000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-000000000001', 'owner',
   decode('Lesluug4PSmRRO0lgZL+Hrea/k6euFbI+l8z5pvyCI4=', 'base64'),
   '{"salt":"VDMFvMMhMCoDzX1T3JiNBg==","iv":"SN50h/PB2Oo9q6IX","ct":"9DGBbehbEp3XUGhvYSlsXc8ZtZ/tkZikj0RkqKXojHIqZ8Jp1NYdjZKuE9VlIMKs","iter":600000}'),
  ('d1000000-0000-4000-8000-000000000001', 'd2000000-0000-4000-8000-000000000002', 'd0000000-0000-4000-8000-000000000002', 'cashier',
   decode('kLuHPtU/mPZV+qNYd8C/Jsz1jR07YwrD3osEy4yJAcE=', 'base64'),
   '{"salt":"ABPQgbiKklwZ8SrlXfLZQQ==","iv":"tGVDM5LZFQUZkuHC","ct":"t5lWJ4nU6W3kiJoTebsXytTJGvbwlc2BUmJ/raADovoG9WfgEoh4UR5ymUEf4zMX","iter":600000}');

-- ---------------------------------------------------------------------------
-- Second org, to check isolation by hand
-- ---------------------------------------------------------------------------
insert into public.organizations (id, name, slug, created_by) values
  ('d1000000-0000-4000-8000-000000000002', 'عطارة الشرق', 'east-spices', 'd0000000-0000-4000-8000-000000000003');
insert into public.org_members (org_id, user_id, role) values
  ('d1000000-0000-4000-8000-000000000002', 'd0000000-0000-4000-8000-000000000003', 'owner');
insert into public.stores (id, org_id, name, code) values
  ('d3000000-0000-4000-8000-000000000002', 'd1000000-0000-4000-8000-000000000002', 'الفرع الرئيسي', 'MAIN');
insert into public.registers (org_id, store_id, name, code) values
  ('d1000000-0000-4000-8000-000000000002', 'd3000000-0000-4000-8000-000000000002', 'كاشير 1', 'R1');
insert into public.subscriptions (org_id, plan_id, status, trial_ends_at)
select 'd1000000-0000-4000-8000-000000000002', id, 'trialing', now() + make_interval(days => trial_days)
from public.plans where is_default;
insert into public.products (org_id, name_ar, name_en) values
  ('d1000000-0000-4000-8000-000000000002', 'كركديه', 'Hibiscus');
insert into public.product_variants (org_id, product_id, sell_by, price_per_kg)
select org_id, id, 'weight', 20000 from public.products where org_id = 'd1000000-0000-4000-8000-000000000002';
