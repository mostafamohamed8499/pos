-- complete_order timing: a 50-line sale (25 unit + 25 weight lines) as the demo owner,
-- 20 times, on the demo register's open shift (opened here if needed). Rolled back.
-- Run: docker exec -i supabase_db_pos psql -U postgres < supabase/scripts/perf-complete-order.sql
begin;
\timing off
select set_config('request.jwt.claims', '{"sub":"d0000000-0000-4000-8000-000000000001","role":"authenticated"}', true);
set local role authenticated;

create temp table ctx as
select r.store_id, r.id as register_id,
       public.open_shift(r.id, 0) as shift_id
from public.registers r where r.store_id = 'd3000000-0000-4000-8000-000000000001' and r.code = 'R1';

create temp table lines as
select jsonb_agg(jsonb_build_object(
         'variant_id', v.id,
         'quantity', case when v.sell_by = 'unit' then 2 else 333 end,
         'unit_price', case when v.sell_by = 'unit' then v.price else v.price_per_kg end)) as l,
       sum(case when v.sell_by = 'unit' then 2 * v.price else (333 * v.price_per_kg * 2 + 1000) / 2000 end) as total
from (select v.*, row_number() over (order by v.id) n from public.product_variants v
      join public.products p on p.id = v.product_id
      where v.org_id = 'd1000000-0000-4000-8000-000000000001' and v.is_active and p.is_active) v,
     generate_series(1, 5) g
where v.n <= 10;

select jsonb_array_length(l) as lines_per_sale, total from lines;

\timing on
do $$
declare
  c record;
  x record;
  t0 timestamptz;
  times numeric[] := '{}';
begin
  select * into c from ctx;
  select * into x from lines;
  for i in 1..20 loop
    t0 := clock_timestamp();
    perform public.complete_order(jsonb_build_object(
      'client_uuid', gen_random_uuid(), 'store_id', c.store_id, 'register_id', c.register_id,
      'shift_id', c.shift_id, 'lines', x.l, 'payments', jsonb_build_array(jsonb_build_object('method', 'cash', 'amount', x.total)),
      'expected_total', x.total));
    times := times || extract(epoch from clock_timestamp() - t0) * 1000;
  end loop;
  raise notice 'complete_order 50 lines: min % ms, median % ms, max % ms',
    round((select min(t) from unnest(times) t), 1),
    round((select percentile_cont(0.5) within group (order by t) from unnest(times) t)::numeric, 1),
    round((select max(t) from unnest(times) t), 1);
end;
$$;
rollback;
