#!/usr/bin/env bash
# Two connections send the same sale (same client_uuid) at the same moment.
# Expect: exactly one order, one set of stock movements; the other call replays it.
# Run: bash supabase/scripts/concurrency-complete-order.sh   (local Supabase must be running)
# Leaves one real sale in the local demo data (and opens the demo shift if none is open).
set -euo pipefail
PSQL=(docker exec -i supabase_db_pos psql -U postgres -At -v ON_ERROR_STOP=1)
KEY=$(uuidgen | tr 'A-Z' 'a-z')
STORE=d3000000-0000-4000-8000-000000000001
OWNER=d0000000-0000-4000-8000-000000000001

REGISTER=$("${PSQL[@]}" -c "select id from registers where store_id = '$STORE' and code = 'R1'")
SHIFT=$("${PSQL[@]}" -c "select set_config('request.jwt.claims', '{\"sub\":\"$OWNER\",\"role\":\"authenticated\"}', false);
  set role authenticated; select public.open_shift('$REGISTER', 0);" | tail -1)
read -r VARIANT PRICE < <("${PSQL[@]}" -F ' ' -c "select id, price from product_variants where sku = 'DRK-WTR-600'")

sale() {
  "${PSQL[@]}" -c "select set_config('request.jwt.claims', '{\"sub\":\"$OWNER\",\"role\":\"authenticated\"}', false);
    set role authenticated;
    select pg_sleep(0.2);
    select public.complete_order('{\"client_uuid\":\"$KEY\",\"store_id\":\"$STORE\",\"register_id\":\"$REGISTER\",
      \"shift_id\":\"$SHIFT\",\"lines\":[{\"variant_id\":\"$VARIANT\",\"quantity\":1,\"unit_price\":$PRICE}],
      \"payments\":[{\"method\":\"cash\",\"amount\":$PRICE}],\"expected_total\":$PRICE}') ->> 'replayed';" | tail -1
}

OUT_A=$(mktemp) OUT_B=$(mktemp)
trap 'rm -f "$OUT_A" "$OUT_B"' EXIT
sale > "$OUT_A" & sale > "$OUT_B" & wait
echo "replayed flags: $(cat "$OUT_A") $(cat "$OUT_B")   (expect one true, one false)"
"${PSQL[@]}" -c "select 'orders: ' || count(*) from orders where client_uuid = '$KEY';
  select 'movements: ' || count(*) from inventory_movements m join orders o on o.id = m.order_id where o.client_uuid = '$KEY';"
