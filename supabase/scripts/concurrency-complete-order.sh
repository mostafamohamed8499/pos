#!/usr/bin/env bash
# Ten connections send the same device sale (same client_uuid, same receipt_seq) at the same moment:
# a till retrying after lost answers. Expect exactly one order, one set of stock movements and one
# receipt number; the other nine calls replay it.
# Run: bash supabase/scripts/concurrency-complete-order.sh   (local Supabase must be running)
# Leaves one real sale in the local demo data (and opens the demo shift if none is open).
set -euo pipefail
PSQL=(docker exec -i supabase_db_pos psql -U postgres -At -v ON_ERROR_STOP=1)
KEY=$(uuidgen | tr 'A-Z' 'a-z')
DEVICE=$(uuidgen | tr 'A-Z' 'a-z')
STORE=d3000000-0000-4000-8000-000000000001
OWNER=d0000000-0000-4000-8000-000000000001
N=${N:-10}

REGISTER=$("${PSQL[@]}" -c "select id from registers where store_id = '$STORE' and code = 'R1'")
SHIFT=$("${PSQL[@]}" -c "select set_config('request.jwt.claims', '{\"sub\":\"$OWNER\",\"role\":\"authenticated\"}', false);
  set role authenticated; select public.open_shift('$REGISTER', 0);" | tail -1)
# The till claims the register first: device mode needs a device that holds it (moves it here, as an owner).
"${PSQL[@]}" -c "select set_config('request.jwt.claims', '{\"sub\":\"$OWNER\",\"role\":\"authenticated\"}', false);
  set role authenticated; select public.claim_register('$REGISTER', '$DEVICE', true);" > /dev/null
SEQ=$("${PSQL[@]}" -c "select private.register_last_seq('$REGISTER') + 1")
read -r VARIANT PRICE < <("${PSQL[@]}" -F ' ' -c "select id, price from product_variants where sku = 'DRK-WTR-600'")

sale() {
  "${PSQL[@]}" -c "select set_config('request.jwt.claims', '{\"sub\":\"$OWNER\",\"role\":\"authenticated\"}', false);
    set role authenticated;
    select pg_sleep(0.2);
    select public.complete_order('{\"client_uuid\":\"$KEY\",\"device_id\":\"$DEVICE\",\"receipt_seq\":$SEQ,
      \"store_id\":\"$STORE\",\"register_id\":\"$REGISTER\",\"shift_id\":\"$SHIFT\",
      \"lines\":[{\"variant_id\":\"$VARIANT\",\"quantity\":1,\"unit_price\":$PRICE,\"tax_rate_bp\":0}],
      \"payments\":[{\"method\":\"cash\",\"amount\":$PRICE}],\"expected_total\":$PRICE}') ->> 'replayed';" | tail -1
}

DIR=$(mktemp -d)
trap 'rm -rf "$DIR"' EXIT
for i in $(seq 1 "$N"); do sale > "$DIR/$i" & done
wait
echo "first sends: $(grep -l false "$DIR"/* | wc -l | tr -d ' ')   replays: $(grep -l true "$DIR"/* | wc -l | tr -d ' ')   (expect 1 and $((N - 1)))"
"${PSQL[@]}" -c "select 'orders: ' || count(*) || '  receipt: ' || max(receipt_number) from orders where client_uuid = '$KEY';
  select 'movements: ' || count(*) from inventory_movements m join orders o on o.id = m.order_id where o.client_uuid = '$KEY';"
