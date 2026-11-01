#!/usr/bin/env bash
# Ten different returns (ten client_uuids, as from ten tills) each try to return the whole of the
# same 1-piece line at the same moment. The order row lock serializes them: expect exactly one
# return and nine over_return refusals, and Σ returned never above what was sold.
# Run: bash supabase/scripts/concurrency-complete-return.sh   (local Supabase must be running)
# Leaves one sale and its return in the local demo data (and opens the demo shift if none is open).
set -euo pipefail
PSQL=(docker exec -i supabase_db_pos psql -U postgres -At -v ON_ERROR_STOP=1)
SALE=$(uuidgen | tr 'A-Z' 'a-z')
DEVICE=$(uuidgen | tr 'A-Z' 'a-z')
STORE=d3000000-0000-4000-8000-000000000001
OWNER=d0000000-0000-4000-8000-000000000001
N=${N:-10}
AS_OWNER="select set_config('request.jwt.claims', '{\"sub\":\"$OWNER\",\"role\":\"authenticated\"}', false); set role authenticated;"

REGISTER=$("${PSQL[@]}" -c "select id from registers where store_id = '$STORE' and code = 'R1'")
SHIFT=$("${PSQL[@]}" -c "$AS_OWNER select public.open_shift('$REGISTER', 0);" | tail -1)
"${PSQL[@]}" -c "$AS_OWNER select public.claim_register('$REGISTER', '$DEVICE', true);" > /dev/null
SEQ=$("${PSQL[@]}" -c "select private.register_last_seq('$REGISTER') + 1")
RSEQ=$("${PSQL[@]}" -c "select coalesce((select last_return_seq from register_counters where register_id = '$REGISTER'), 0)")
read -r VARIANT PRICE < <("${PSQL[@]}" -F ' ' -c "select id, price from product_variants where sku = 'DRK-WTR-600'")

"${PSQL[@]}" -c "$AS_OWNER select public.complete_order('{\"client_uuid\":\"$SALE\",\"device_id\":\"$DEVICE\",\"receipt_seq\":$SEQ,
  \"store_id\":\"$STORE\",\"register_id\":\"$REGISTER\",\"shift_id\":\"$SHIFT\",
  \"lines\":[{\"variant_id\":\"$VARIANT\",\"quantity\":1,\"unit_price\":$PRICE,\"tax_rate_bp\":0}],
  \"payments\":[{\"method\":\"cash\",\"amount\":$PRICE}],\"expected_total\":$PRICE}');" > /dev/null
ITEM=$("${PSQL[@]}" -c "select i.id from order_items i join orders o on o.id = i.order_id where o.client_uuid = '$SALE'")

ret() {
  local key seq
  key=$(uuidgen | tr 'A-Z' 'a-z')
  seq=$((RSEQ + $1))
  "${PSQL[@]}" -c "$AS_OWNER
    select pg_sleep(0.2);
    do \$\$ begin
      perform public.complete_return('{\"client_uuid\":\"$key\",\"device_id\":\"$DEVICE\",\"receipt_seq\":$seq,
        \"store_id\":\"$STORE\",\"register_id\":\"$REGISTER\",\"shift_id\":\"$SHIFT\",\"order_client_uuid\":\"$SALE\",
        \"lines\":[{\"order_item_id\":\"$ITEM\",\"quantity\":1}],\"refund_mode\":\"cash\",
        \"refunds\":[{\"method\":\"cash\",\"amount\":$PRICE}],\"expected_total\":$PRICE}');
      raise notice 'returned';
    exception when others then
      raise notice '%', sqlerrm;
    end \$\$;" 2>&1 | grep -o 'returned\|More than was sold' | tail -1
}

DIR=$(mktemp -d)
trap 'rm -rf "$DIR"' EXIT
for i in $(seq 1 "$N"); do ret "$i" > "$DIR/$i" & done
wait
echo "returned: $(grep -l returned "$DIR"/* | wc -l | tr -d ' ')   over_return: $(grep -l 'More than' "$DIR"/* | wc -l | tr -d ' ')   (expect 1 and $((N - 1)))"
"${PSQL[@]}" -c "select 'returned qty: ' || coalesce(sum(ri.quantity), 0) || ' of 1 sold' from return_items ri where ri.order_item_id = '$ITEM';"
