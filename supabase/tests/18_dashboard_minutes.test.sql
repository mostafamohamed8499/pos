-- Dashboard comparison to the minute: today so far against yesterday and last week up to the same moment of their
-- business day, at pinned clocks around the day cutoff (private.dashboard_kpis takes "now" as a parameter).
-- Raw rows in store A2 (empty in the fixtures); amounts are powers of two so every sum names its rows.
begin;
\ir fixtures/tenants.psql
select no_plan();

create function tests.sale(p_receipt text, p_at timestamptz, p_total bigint, p_cost bigint default null) returns void
language plpgsql as $$
declare
  v_order uuid := gen_random_uuid();
begin
  insert into public.orders (id, org_id, store_id, register_id, client_uuid, receipt_number, status, subtotal, total,
                             paid_total, created_by, client_created_at, completed_at)
  values (v_order, 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'a2000000-0000-0000-0000-000000000002',
          'a2e00000-0000-0000-0000-000000000002', gen_random_uuid(), p_receipt, 'completed', p_total, p_total, p_total,
          '11111111-1111-1111-1111-111111111111', p_at, now());
  if p_cost is not null then
    insert into public.order_items (org_id, store_id, order_id, variant_id, name_ar, sell_by, quantity, unit_price,
                                    unit_cost, line_total)
    values ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'a2000000-0000-0000-0000-000000000002', v_order,
            'a5000000-0000-0000-0000-000000000001', 'لوز', 'weight', 1000, p_total, p_cost, p_total);
  end if;
end;
$$;

create function tests.kpi(p_now timestamptz, p_period text, p_key text default 'total') returns bigint language sql as $$
  select (private.dashboard_kpis(array['a2000000-0000-0000-0000-000000000002'::uuid], p_now) -> p_period ->> p_key)::bigint;
$$;

-- ===========================================================================
-- Cutoff 4 (the default). Business day D runs from D 04:00 to D+1 04:00, Cairo time.
-- ===========================================================================
-- Today = 06-10 (business), clock 06-11 02:30.
select tests.sale('T-1', '2026-06-10 05:00 Africa/Cairo', 1);                -- today, a whole hour ago
select tests.sale('T-2', '2026-06-11 02:10 Africa/Cairo', 2, 1500);          -- today, in the current hour, costed
select tests.sale('T-3', '2026-06-11 02:31 Africa/Cairo', 4);                -- today, after the clock
-- Yesterday = 06-09.
select tests.sale('Y-1', '2026-06-09 23:00 Africa/Cairo', 8);                -- earlier hour
select tests.sale('Y-2', '2026-06-10 02:29:59 Africa/Cairo', 16);            -- same hour, before the minute
select tests.sale('Y-3', '2026-06-10 02:30:01 Africa/Cairo', 32);            -- same hour, one second after
select tests.sale('Y-4', '2026-06-10 03:30 Africa/Cairo', 64);               -- a later hour of that day
-- Last week = 06-03.
select tests.sale('W-1', '2026-06-03 04:00 Africa/Cairo', 128);              -- first second of that day
select tests.sale('W-2', '2026-06-04 02:30 Africa/Cairo', 256);              -- exactly the same moment: counts
select tests.sale('W-3', '2026-06-04 02:45 Africa/Cairo', 512);              -- later in the same hour
-- Around the cutoff (used by the 04:00:30 clock below).
select tests.sale('C-1', '2026-06-10 04:00:10 Africa/Cairo', 1024);          -- 06-10, 10 s into the day
select tests.sale('C-2', '2026-06-11 03:59 Africa/Cairo', 2048);             -- 06-10, its last minute
select tests.sale('C-3', '2026-06-11 04:00:20 Africa/Cairo', 4096);          -- 06-11, 20 s into the day
-- A return in yesterday's current hour, before the minute.
insert into public.returns (org_id, store_id, register_id, client_uuid, no_receipt, subtotal, total, created_by,
                            client_created_at)
values ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'a2000000-0000-0000-0000-000000000002', 'a2e00000-0000-0000-0000-000000000002',
        gen_random_uuid(), true, 300, 300, '11111111-1111-1111-1111-111111111111', '2026-06-10 02:15 Africa/Cairo');

select is(tests.kpi('2026-06-11 02:30 Africa/Cairo', 'today'), 1027::bigint,
  '02:30 after midnight: today = its earlier hours (05:00, 04:00:10) + the current hour up to 02:30 (02:10), not 02:31');
select is(tests.kpi('2026-06-11 02:30 Africa/Cairo', 'today', 'orders'), 3::bigint, 'three sales so far today');
select is(tests.kpi('2026-06-11 02:30 Africa/Cairo', 'today', 'cost'), 1500::bigint,
  'cost of a sale in the current hour comes from its lines');
select is(tests.kpi('2026-06-11 02:30 Africa/Cairo', 'yesterday'), 24::bigint,
  'yesterday up to 02:30: 23:00 and 02:29:59; not 02:30:01, not 03:30');
select is(tests.kpi('2026-06-11 02:30 Africa/Cairo', 'yesterday', 'refund_total'), 300::bigint,
  'a return in yesterday''s current hour, before the minute, counts');
select is(tests.kpi('2026-06-11 02:30 Africa/Cairo', 'yesterday_full'), 120::bigint,
  'yesterday in full still holds every sale of 06-09');
select is(tests.kpi('2026-06-11 02:30 Africa/Cairo', 'last_week'), 384::bigint,
  'last week up to 02:30: its first second and exactly 02:30:00; not 02:45');

select is(tests.kpi('2026-06-11 04:00:30 Africa/Cairo', 'today'), 4096::bigint,
  '30 s into a new business day: today is only those 30 s');
select is(tests.kpi('2026-06-11 04:00:30 Africa/Cairo', 'yesterday'), 1024::bigint,
  'yesterday''s first 30 s; its 03:59 sale (after midnight) is not "so far"');
select is(tests.kpi('2026-06-11 04:00:30 Africa/Cairo', 'yesterday_full'), 1027::bigint + 4 + 2048,
  'but it is in yesterday''s full day');
select is(tests.kpi('2026-06-11 04:00:30 Africa/Cairo', 'last_week'), 0::bigint, 'nothing in last week''s first 30 s');

select is(tests.kpi('2026-06-11 03:59:59 Africa/Cairo', 'today'), 1027::bigint + 4 + 2048,
  'one second before the cutoff: still 06-10, the whole day so far');
select is(tests.kpi('2026-06-11 03:59:59 Africa/Cairo', 'yesterday'), 24::bigint + 32 + 64,
  'and yesterday up to its last second');

select is(tests.kpi('2026-06-11 02:00 Africa/Cairo', 'yesterday'), 8::bigint,
  'on the hour (02:00:00): yesterday''s whole earlier hours only, none of its 02:xx sales');
select is(private.dashboard_kpis(array['a2000000-0000-0000-0000-000000000002'::uuid], '2026-06-11 02:30:45 Africa/Cairo')
          ->> 'compared_at', '02:30', 'the comparison time is shown in Cairo time');

-- ===========================================================================
-- Cutoff 0: calendar days.
-- ===========================================================================
update public.stores set day_cutoff_hour = 0 where id = 'a2000000-0000-0000-0000-000000000002';
select tests.sale('Z-1', '2026-06-11 00:04:59 Africa/Cairo', 8192);
select tests.sale('Z-2', '2026-06-10 00:05:00 Africa/Cairo', 16384);
select tests.sale('Z-3', '2026-06-10 00:05:01 Africa/Cairo', 32768);
select is(tests.kpi('2026-06-11 00:05 Africa/Cairo', 'today'), 8192::bigint, 'cutoff 0, 00:05: today = 00:00–00:05');
select is(tests.kpi('2026-06-11 00:05 Africa/Cairo', 'yesterday'), 16384::bigint,
  'yesterday 00:00–00:05 exactly; 00:05:01 is after');
select is(tests.kpi('2026-06-11 02:30 Africa/Cairo', 'today'), 8192::bigint + 2,
  'cutoff 0 at 02:30: the early-morning sales are today''s now');

-- ===========================================================================
-- Matches the hourly rollup on the hour, and the dashboard uses it
-- ===========================================================================
update public.stores set day_cutoff_hour = 4 where id = 'a2000000-0000-0000-0000-000000000002';
select is(tests.kpi('2026-06-11 04:00 Africa/Cairo', 'yesterday'), 0::bigint,
  'at the exact cutoff the new day has nothing yet, so neither has yesterday so far');
select is(tests.kpi('2026-06-11 03:59:59.999 Africa/Cairo', 'today'),
  (select sum(total)::bigint from private.rpt_hourly_v where store_id = 'a2000000-0000-0000-0000-000000000002'
     and bdate = '2026-06-10'), 'the end of a business day = the rollup''s day');
select tests.login_as('11111111-1111-1111-1111-111111111111');
select ok(public.report_dashboard('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa') ? 'compared_at', 'the dashboard says to when');
select ok(public.report_dashboard('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa') -> 'kpis' ? 'yesterday_full',
  'and keeps yesterday''s full day');
select throws_ok($$ select private.dashboard_kpis(array['a2000000-0000-0000-0000-000000000002'::uuid], now()) $$,
  '42501', null, 'users can''t call the unscoped function');
select tests.logout();

select * from finish();
rollback;
