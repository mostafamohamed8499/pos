-- Dashboard comparison to the minute: today so far against yesterday and the same weekday last week up to the
-- same moment of their business day (not the whole current hour, which made every morning look worse).
-- Whole hours before the current one come from private.rpt_sales_hourly; the current hour is read from the raw
-- sales and returns between its start and the same elapsed time, through indexes on each row's till time.

create index orders_store_sold_at_idx on public.orders (store_id, (coalesce(client_created_at, completed_at, created_at)));
create index returns_store_returned_at_idx on public.returns (store_id, (coalesce(client_created_at, created_at)));

-- Sales and returns of one store whose till time is in [p_from, p_to], summed like the hourly rollup.
create function private.rpt_window(p_store_id uuid, p_from timestamptz, p_to timestamptz)
returns table (orders bigint, total bigint, tax_total bigint, discount_total bigint, cost bigint,
               cost_missing_lines bigint, returns bigint, refund_total bigint, refund_tax bigint, returned_cost bigint)
language sql
stable
security definer
set search_path = ''
as $$
  with o as (
    select o.id, o.total, o.tax_total, o.discount_total
    from public.orders o
    where o.store_id = p_store_id and o.status = 'completed'
      and coalesce(o.client_created_at, o.completed_at, o.created_at) between p_from and p_to
  ),
  l as (
    select private.line_cost(i.sell_by, i.quantity, i.unit_cost) as cost
    from public.order_items i where i.order_id in (select o.id from o)
  ),
  r as (
    select r.id, r.total, r.tax_total
    from public.returns r
    where r.store_id = p_store_id and r.status = 'completed'
      and coalesce(r.client_created_at, r.created_at) between p_from and p_to
  ),
  rc as (
    select private.line_cost(coalesce(ri.sell_by, oi.sell_by, v.sell_by), ri.quantity, ri.unit_cost) as cost
    from public.return_items ri
    join public.product_variants v on v.id = ri.variant_id
    left join public.order_items oi on oi.id = ri.order_item_id
    where ri.return_id in (select r.id from r) and ri.disposition = 'restock'
  )
  select (select count(*) from o), (select coalesce(sum(total), 0)::bigint from o),
         (select coalesce(sum(tax_total), 0)::bigint from o), (select coalesce(sum(discount_total), 0)::bigint from o),
         (select coalesce(sum(cost), 0)::bigint from l), (select count(*) from l where cost is null),
         (select count(*) from r), (select coalesce(sum(total), 0)::bigint from r),
         (select coalesce(sum(tax_total), 0)::bigint from r), (select coalesce(sum(cost), 0)::bigint from rc);
$$;

-- Today / yesterday / last week up to the same moment of the business day as p_now, and yesterday in full.
-- Each store uses its own cutoff and business date. Separate from report_dashboard so tests can pin the clock.
create function private.dashboard_kpis(p_stores uuid[], p_now timestamptz)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  with st as (
    select s.id, s.day_cutoff_hour as cutoff,
           private.business_date(p_now, s.day_cutoff_hour) as today,
           extract(hour from private.rpt_local(p_now))::integer as cur_hour,
           (extract(hour from private.rpt_local(p_now))::integer - s.day_cutoff_hour + 24) % 24 as pos,
           private.rpt_local(p_now) - date_trunc('hour', private.rpt_local(p_now)) as elapsed
    from public.stores s where s.id = any (p_stores)
  ),
  periods (period, ago, so_far) as (
    values ('today', 0, true), ('yesterday', 1, true), ('last_week', 7, true), ('yesterday_full', 1, false)
  ),
  -- Whole hours: before the current hour (so far), or all of them (yesterday_full).
  hours as (
    select p.period, h.orders, h.total, h.tax_total, h.discount_total, h.cost, h.cost_missing_lines, h.returns,
           h.refund_total, h.refund_tax, h.returned_cost
    from periods p
    join st on true
    join private.rpt_hourly_v h on h.store_id = st.id
      and h.local_date between st.today - p.ago and st.today - p.ago + 1 and h.bdate = st.today - p.ago
    where not p.so_far or (h.hour - st.cutoff + 24) % 24 < st.pos
  ),
  -- The current hour of that business day, from its start to the same elapsed time.
  partial as (
    select p.period, w.*
    from periods p
    join st on p.so_far
    cross join lateral (
      select ((st.today - p.ago + (st.cur_hour < st.cutoff)::integer) + make_interval(hours => st.cur_hour))
               as local_start
    ) b
    cross join lateral private.rpt_window(st.id, b.local_start at time zone 'Africa/Cairo',
                                          (b.local_start + st.elapsed) at time zone 'Africa/Cairo') w
  ),
  k as (
    select p.period,
           coalesce(sum(x.orders), 0) as orders, coalesce(sum(x.total), 0) as total,
           coalesce(sum(x.tax_total), 0) as tax_total, coalesce(sum(x.discount_total), 0) as discount_total,
           coalesce(sum(x.cost), 0) as cost, coalesce(sum(x.cost_missing_lines), 0) as cost_missing_lines,
           coalesce(sum(x.returns), 0) as returns, coalesce(sum(x.refund_total), 0) as refund_total,
           coalesce(sum(x.refund_tax), 0) as refund_tax, coalesce(sum(x.returned_cost), 0) as returned_cost
    from periods p
    left join (select * from hours union all select * from partial) x on x.period = p.period
    group by p.period
  )
  select jsonb_object_agg(k.period, to_jsonb(k) - 'period')
         || jsonb_build_object('compared_at', to_char(private.rpt_local(p_now), 'HH24:MI'))
  from k;
$$;

-- Same as 0023, but the KPIs come from private.dashboard_kpis (to the minute).
create or replace function public.report_dashboard(p_org_id uuid, p_store_id uuid default null)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_stores uuid[] := private.report_scope(p_org_id, p_store_id);
  v_kpis jsonb := private.dashboard_kpis(v_stores, now());
begin
  return (
    with st as (
      select s.id, s.name, s.day_cutoff_hour as cutoff,
             private.business_date(now(), s.day_cutoff_hour) as today
      from public.stores s where s.id = any (v_stores)
    ),
    h as (
      select st.id as store_id, st.name, st.today - h.bdate as ago, h.hour,
             h.orders, h.total, h.tax_total, h.discount_total, h.cost, h.cost_missing_lines, h.returns,
             h.refund_total, h.refund_tax, h.returned_cost
      from private.rpt_hourly_v h
      join st on st.id = h.store_id
      where h.local_date between st.today - 1 and st.today + 1 and h.bdate in (st.today, st.today - 1)
    )
    select jsonb_build_object(
      'now', now(),
      'compared_at', v_kpis ->> 'compared_at',
      'stores', (select jsonb_agg(jsonb_build_object('id', st.id, 'name', st.name, 'today', st.today,
                                                    'cutoff', st.cutoff) order by st.name) from st),
      'kpis', v_kpis - 'compared_at',
      'hourly', coalesce((select jsonb_agg(jsonb_build_object('hour', x.hour, 'today', x.today, 'yesterday', x.yesterday,
                                                             'today_orders', x.today_orders)
                                           order by x.hour)
                          from (select h.hour, coalesce(sum(h.total) filter (where h.ago = 0), 0) as today,
                                       coalesce(sum(h.total) filter (where h.ago = 1), 0) as yesterday,
                                       coalesce(sum(h.orders) filter (where h.ago = 0), 0) as today_orders
                                from h group by h.hour) x), '[]'),
      'by_store', coalesce((select jsonb_agg(to_jsonb(b) order by b.name) from (
                     select st.id as store_id, st.name,
                            coalesce(sum(h.orders), 0) as orders, coalesce(sum(h.total), 0) as total,
                            coalesce(sum(h.tax_total), 0) as tax_total, coalesce(sum(h.cost), 0) as cost,
                            coalesce(sum(h.returns), 0) as returns, coalesce(sum(h.refund_total), 0) as refund_total,
                            coalesce(sum(h.refund_tax), 0) as refund_tax, coalesce(sum(h.returned_cost), 0) as returned_cost
                     from st left join h on h.store_id = st.id and h.ago = 0
                     group by st.id, st.name) b), '[]'),
      'low_stock', (select jsonb_build_object(
                      'count', count(*),
                      'top', coalesce((select jsonb_agg(to_jsonb(y)) from (
                         select st.name as store_name, v.id as variant_id, v.sell_by, l.on_hand, v.low_stock_threshold,
                                pr.name_ar || coalesce(' - ' || v.name_ar, '') as name_ar,
                                coalesce(pr.name_en, pr.name_ar) || coalesce(' - ' || coalesce(v.name_en, v.name_ar), '') as name_en
                         from public.inventory_levels l
                         join st on st.id = l.store_id
                         join public.product_variants v on v.id = l.variant_id
                         join public.products pr on pr.id = v.product_id
                         where v.is_active and v.track_inventory and v.low_stock_threshold is not null
                           and l.on_hand <= v.low_stock_threshold
                         order by l.on_hand - v.low_stock_threshold, pr.name_ar
                         limit 10) y), '[]'))
                    from public.inventory_levels l
                    join st on st.id = l.store_id
                    join public.product_variants v on v.id = l.variant_id
                    where v.is_active and v.track_inventory and v.low_stock_threshold is not null
                      and l.on_hand <= v.low_stock_threshold))
  );
end;
$$;

-- Internal: they take any store; only the dashboard (security definer) calls them.
revoke execute on function private.rpt_window(uuid, timestamptz, timestamptz), private.dashboard_kpis(uuid[], timestamptz)
  from public, anon, authenticated, service_role;
