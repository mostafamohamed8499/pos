"use client";

import { mergeBilling } from "@/lib/billing";
import type { Cart } from "../cart/cart-reducer";
import { getMeta, setMeta, type HeldRow, type PosDb, type RegisterConfig } from "./db";
import type { Outcome, PullAnswer, Transport } from "./transport";

// Pull: catalog, customers, stock and held orders changed since the cursor, plus the register's
// settings, open shift and members in full. A pass pages until has_more is false and only then
// stores the new cursor, so an interrupted pass simply starts over from the old one.

export async function pullAll(
  db: PosDb,
  transport: Pick<Transport, "pull"> & Partial<Pick<Transport, "printLogo">>,
  registerId: string,
): Promise<Outcome<null>> {
  const since = (await getMeta<string>(db, "pullCursor")) ?? "0";
  let upper: string | null = null;
  let after: Record<string, unknown> | null = null;
  let changed = 0;
  for (let page = 0; page < 500; page++) {
    const res = await transport.pull(registerId, since, upper, after);
    if (!res.ok) return res;
    await applyPage(db, res.data);
    changed += res.data.categories.length + res.data.products.length + res.data.variants.length + res.data.stock.length;
    upper = res.data.upper;
    after = res.data.after;
    if (!res.data.has_more) {
      await setMeta(db, "pullCursor", upper);
      await setMeta(db, "lastPullAt", new Date().toISOString());
      if (changed) await setMeta(db, "catalogChangedAt", new Date().toISOString());
      await syncPrintLogo(db, transport, registerId);
      return { ok: true, data: null };
    }
  }
  return { ok: false, kind: "transient", hint: null, detail: "too many pages" };
}

/** The receipt logo is fetched only when the server's md5 for it changes; a failed fetch is tried again next pull. */
async function syncPrintLogo(db: PosDb, transport: Partial<Pick<Transport, "printLogo">>, registerId: string) {
  const settings = (await db.config.get("register"))?.register.printSettings as { logo_md5?: string | null } | undefined;
  if (!settings || !("logo_md5" in settings)) return;
  const want = settings.logo_md5 ?? null;
  if (want === ((await getMeta<string | null>(db, "printLogoMd5")) ?? null)) return;
  let logo: string | null = null;
  if (want) {
    const res = await transport.printLogo?.(registerId);
    if (!res?.ok) return;
    logo = res.data;
  }
  await setMeta(db, "printLogo", logo);
  await setMeta(db, "printLogoMd5", want);
}

export async function applyPage(db: PosDb, a: PullAnswer) {
  await db.transaction(
    "rw",
    [db.config, db.counter, db.categories, db.products, db.variants, db.stock, db.customers, db.members, db.tillKeys, db.held, db.outbox, db.returned],
    async () => {
      const current = await db.config.get("register");
      // A shift closed here whose close hasn't landed (or was refused) stays closed on this till.
      const closing = new Set(
        (await db.outbox.where("kind").equals("close_shift").toArray())
          .filter((o) => o.status !== "done")
          .map((o) => o.payload.shift_id as string),
      );
      // A shift opened on this till and not synced yet stays until its open_shift lands.
      const shift: RegisterConfig["shift"] = current?.shift?.pending
        ? current.shift
        : a.shift && !closing.has(a.shift.id)
          ? {
              id: a.shift.id,
              openedAt: a.shift.opened_at,
              openedByName: a.shift.opened_by_name,
              pending: false,
              cashierMemberId: a.shift.cashier_member_id,
              openingCash: a.shift.opening_cash,
            }
          : null;
      await db.config.put({
        key: "register",
        org: {
          id: a.org.id,
          name: a.org.name,
          pricesIncludeTax: a.org.prices_include_tax,
          syncAlertHours: a.org.sync_alert_hours,
          maxOfflineApprovalBp: a.org.max_offline_approval_bp,
          maxOfflineApprovalAmount: a.org.max_offline_approval_amount,
          shiftVarianceThreshold: a.org.shift_variance_threshold,
          returnWindowDays: a.org.return_window_days,
        },
        permissions: a.permissions,
        store: {
          id: a.store.id,
          name: a.store.name,
          code: a.store.code,
          phone: a.store.phone,
          address: a.store.address,
          receiptHeader: a.store.receipt_header,
          receiptFooter: a.store.receipt_footer,
          scaleFormat: a.store.scale_barcode,
          isActive: a.store.is_active,
        },
        register: {
          id: a.register.id,
          name: a.register.name,
          code: a.register.code,
          isActive: a.register.is_active,
          // An older server answer keeps what the till already has.
          printSettings: a.register.print_settings ?? current?.register.printSettings,
        },
        shift,
        billing: mergeBilling(current?.billing, a.billing),
        updatedAt: new Date().toISOString(),
      });

      // Never reuse a number the server already has for this register (e.g. after a takeover).
      const counter = await db.counter.get("seq");
      if (!counter || counter.nextSeq <= a.last_seq) await db.counter.put({ key: "seq", nextSeq: a.last_seq + 1 });
      const zCounter = await db.counter.get("zSeq");
      if (!zCounter || zCounter.nextSeq <= a.last_z_seq) await db.counter.put({ key: "zSeq", nextSeq: a.last_z_seq + 1 });
      const returnCounter = await db.counter.get("returnSeq");
      if (!returnCounter || returnCounter.nextSeq <= a.last_return_seq) {
        await db.counter.put({ key: "returnSeq", nextSeq: a.last_return_seq + 1 });
      }
      await db.returned.bulkPut(
        a.returned.map((r) => ({
          id: r.id,
          returnClientUuid: r.return_client_uuid,
          orderClientUuid: r.order_client_uuid,
          line: r.line,
          quantity: r.quantity,
          amount: r.amount,
          taxAmount: r.tax_amount,
        })),
      );

      await db.categories.bulkPut(
        a.categories.map((c) => ({
          id: c.id,
          parentId: c.parent_id,
          nameAr: c.name_ar,
          nameEn: c.name_en,
          sortOrder: c.sort_order,
          isActive: c.is_active,
        })),
      );
      await db.products.bulkPut(
        a.products.map((p) => ({
          id: p.id,
          categoryId: p.category_id,
          nameAr: p.name_ar,
          nameEn: p.name_en,
          taxRateBp: p.tax_rate_bp,
          imagePath: p.image_path,
          searchText: p.search_text,
          isActive: p.is_active,
        })),
      );
      await db.variants.bulkPut(
        a.variants.map((v) => ({
          id: v.id,
          productId: v.product_id,
          nameAr: v.name_ar,
          nameEn: v.name_en,
          sellBy: v.sell_by,
          price: v.price,
          pricePerKg: v.price_per_kg,
          sku: v.sku,
          barcode: v.barcode,
          scalePlu: v.scale_plu === null ? null : Number(v.scale_plu),
          trackInventory: v.track_inventory,
          lowStockThreshold: v.low_stock_threshold,
          sortOrder: v.sort_order,
          isActive: v.is_active,
        })),
      );
      await db.stock.bulkPut(a.stock.map((s) => ({ variantId: s.variant_id, onHand: s.on_hand })));
      await db.customers.bulkPut(a.customers.map((c) => ({ id: c.id, name: c.name, phone: c.phone, isActive: c.is_active })));

      // Members and their wrapped keys come in full: anyone missing lost access to this branch.
      await db.members.clear();
      await db.members.bulkPut(
        a.members.map((m) => ({
          memberId: m.member_id,
          userId: m.user_id,
          name: m.name,
          role: m.role,
          keyId: m.key_id,
          wrapped: m.wrapped,
          mustChange: m.must_change ?? false,
        })),
      );

      // Till keys revoked on the server (new PIN, role or status change, branch removed, register moved) leave this till.
      const live = new Set(a.till_keys.map((k) => k.key_id));
      await db.tillKeys.filter((k) => !live.has(k.keyId)).delete();

      // Held orders: a cart with changes still queued on this till keeps the local copy.
      const queued = new Set(
        (await db.outbox.where("status").anyOf("pending", "syncing").toArray())
          .filter((o) => o.kind === "held_save" || o.kind === "held_update" || o.kind === "sale")
          .map((o) => o.ref),
      );
      const owners = new Map(a.members.map((m) => [m.member_id, m]));
      const rows: HeldRow[] = a.held
        .filter((h) => !queued.has(h.cart_uuid))
        .map((h) => {
          const cart = h.cart as Cart;
          const owner = owners.get(h.owner_member_id);
          return {
            cartUuid: h.cart_uuid,
            cart: { ...cart, owner: { id: h.owner_user_id, memberId: h.owner_member_id, name: owner?.name ?? cart.owner?.name ?? null } },
            ownerMemberId: h.owner_member_id,
            status: h.status,
            version: h.version,
            parkedAt: h.parked_at,
          };
        });
      await db.held.bulkPut(rows);
    },
  );
}

