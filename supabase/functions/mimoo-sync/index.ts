// mimoo-sync — copies Avara's mimoo orders from Shopify, and each parcel's status and charge
// from Shipmozo, into the database. The app calls it when it opens and when you press refresh.
//
// Secrets (Supabase → Edge Functions → Secrets):
//   SHOPIFY_STORE           e.g. avara-aesthetic.myshopify.com
//   SHOPIFY_CLIENT_ID       from the app you create in Shopify's Dev Dashboard
//   SHOPIFY_CLIENT_SECRET   (same place)
//   — or, if Avara already has an older custom app: SHOPIFY_ADMIN_TOKEN (shpat_…)
//   SHIPMOZO_PUBLIC_KEY     Shipmozo panel → Profile → API keys
//   SHIPMOZO_PRIVATE_KEY
//   SHIPMOZO_ORDER_PREFIX   the part Shipmozo puts before the Shopify number, e.g. 29233XT
// Optional: SHOPIFY_API_VERSION (default 2026-10), MIMOO_VENDOR (default mimoo)

import { createClient } from "jsr:@supabase/supabase-js@2";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const env = (k: string, d = "") => Deno.env.get(k) ?? d;
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });

const STORE = env("SHOPIFY_STORE").replace(/^https?:\/\//, "").replace(/\/.*$/, "");
const API = env("SHOPIFY_API_VERSION", "2026-10");
const VENDOR = env("MIMOO_VENDOR", "mimoo").toLowerCase();
const SM_BASE = env("SHIPMOZO_BASE", "https://shipping-api.com/app/api/v1");

let cachedToken: { token: string; until: number } | null = null;
async function shopifyToken(): Promise<string> {
  const fixed = env("SHOPIFY_ADMIN_TOKEN");
  if (fixed) return fixed;
  if (cachedToken && cachedToken.until > Date.now()) return cachedToken.token;
  const r = await fetch(`https://${STORE}/admin/oauth/access_token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: new URLSearchParams({
      grant_type: "client_credentials",
      client_id: env("SHOPIFY_CLIENT_ID").trim(),
      client_secret: env("SHOPIFY_CLIENT_SECRET").trim(),
    }),
  });
  const text = await r.text();
  // deno-lint-ignore no-explicit-any
  let j: any = {};
  try { j = JSON.parse(text); } catch (_) { /* not JSON */ }
  if (!r.ok || !j.access_token) {
    const why = j.error_description || j.error || (j.errors ? JSON.stringify(j.errors) : text.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 160));
    throw new Error(`Shopify sign-in failed (${r.status}) at ${STORE}: ${why}`);
  }
  cachedToken = { token: j.access_token, until: Date.now() + ((j.expires_in || 86400) - 600) * 1000 };
  return cachedToken.token;
}

async function gql(query: string, variables: Record<string, unknown>) {
  const r = await fetch(`https://${STORE}/admin/api/${API}/graphql.json`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Shopify-Access-Token": await shopifyToken() },
    body: JSON.stringify({ query, variables }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.data) throw new Error("Shopify: " + ((j.errors && (j.errors[0]?.message || j.errors)) || r.status));
  return j.data;
}

const ORDERS = `query($after:String,$q:String){ orders(first:100, after:$after, sortKey:CREATED_AT, reverse:true, query:$q){
  nodes{ id name createdAt cancelledAt displayFinancialStatus displayFulfillmentStatus paymentGatewayNames
    subtotalPriceSet{ shopMoney{ amount } } totalShippingPriceSet{ shopMoney{ amount } }
    shippingAddress{ city }
    lineItems(first:30){ nodes{ id title variantTitle quantity discountedTotalSet{ shopMoney{ amount } } originalTotalSet{ shopMoney{ amount } } discountAllocations{ allocatedAmountSet{ shopMoney{ amount } } } variant{ id title price } customAttributes{ key value } product{ id vendor } } } }
  pageInfo{ hasNextPage endCursor } } }`;
const PRODUCTS = `query($after:String,$q:String){ products(first:100, after:$after, query:$q){
  nodes{ id title status priceRangeV2{ minVariantPrice{ amount } } } pageInfo{ hasNextPage endCursor } } }`;

const tail = (g: string) => String(g || "").split("/").pop() || "";

// Shipmozo: pick a value from its answer under any of several key names, at any depth.
function pick(obj: unknown, keys: string[]): unknown {
  let found: unknown = undefined;
  const walk = (o: unknown) => {
    if (found !== undefined || !o || typeof o !== "object") return;
    for (const k of keys) {
      const v = (o as Record<string, unknown>)[k];
      if (v !== undefined && v !== null && v !== "") { found = v; return; }
    }
    for (const v of Object.values(o as Record<string, unknown>)) if (v && typeof v === "object") walk(v);
  };
  walk(obj);
  return found;
}
let smLastError = "";
async function shipmozo(path: string, body?: unknown) {
  const r = await fetch(`${SM_BASE}/${path}`, {
    method: body ? "POST" : "GET",
    body: body ? JSON.stringify(body) : undefined,
    headers: {
      "public-key": env("SHIPMOZO_PUBLIC_KEY").trim(),
      "private-key": env("SHIPMOZO_PRIVATE_KEY").trim(),
      "Content-Type": "application/json",
      Accept: "application/json",
    },
  });
  const text = await r.text();
  let j: Record<string, unknown> | null = null;
  try { j = JSON.parse(text); } catch (_) { /* not JSON */ }
  const ok = r.ok && j && String(j.result ?? "1") !== "0" && j.status !== false;
  if (!ok) {
    const msg = j ? String(j.message || j.error || JSON.stringify(j.data ?? "").slice(0, 120)) : text.replace(/<[^>]+>/g, " ").trim().slice(0, 120);
    smLastError = `HTTP ${r.status}: ${msg || "no message"}`;
    return null;
  }
  return (j!.data ?? j) as unknown;
}
// Any number in Shipmozo's answer whose name looks like a charge (not the order or COD value).
function findCharge(obj: unknown): number | null {
  const named = pick(obj, ["total_charges", "total_charge", "shipping_charges", "shipping_charge", "freight_charges", "freight_charge", "charged_amount", "billed_amount", "total_shipping_charge", "shipping_amount"]);
  const n = Number(named);
  if (isFinite(n) && n > 0) return n;
  let best: number | null = null;
  const walk = (o: unknown) => {
    if (!o || typeof o !== "object") return;
    for (const [k, v] of Object.entries(o as Record<string, unknown>)) {
      if (v && typeof v === "object") { walk(v); continue; }
      if (/order_amount|cod|invoice|product|item|declared|collectable/i.test(k)) continue;
      if (/charge|freight|shipping_cost|billed|deducted/i.test(k)) { const x = Number(v); if (isFinite(x) && x > 0 && best === null) best = x; }
    }
  };
  walk(obj);
  return best;
}
function keysOf(obj: unknown, out: string[] = []): string[] {
  if (obj && typeof obj === "object") for (const [k, v] of Object.entries(obj as Record<string, unknown>)) { if (v && typeof v === "object") keysOf(v, out); else out.push(k); }
  return out;
}
// Estimate a parcel's charge: ask Shipmozo's rate calculator for this order's lane and weight,
// and take the price of the courier that was actually used. Weight disputes and RTO only show
// up in the wallet passbook, so the app labels this as an estimate.
const norm = (s: unknown) => String(s || "").toLowerCase().replace(/[^a-z0-9.]+/g, " ").trim();
const why: Record<string, number> = {};
let whyDetail = "";
const miss = (k: string, detail = "") => { why[k] = (why[k] || 0) + 1; if (detail && !whyDetail) whyDetail = detail; return null; };
async function estimate(d: Record<string, unknown>, courier: string, shopTotal = 0, codHint = false): Promise<number | null> {
  if (!courier) return miss("no courier yet");
  const pickup = pick(d.pickup_details ?? d, ["pin_code", "pickup_pincode", "pickup_pin_code", "pincode", "zipcode"]) ?? env("SHIPMOZO_PICKUP_PINCODE", "208011");
  const delivery = d.shipping_zipcode ?? d.shipping_pincode ?? d.shipping_pin_code ?? pick(d, ["shipping_zipcode", "consignee_pin_code", "billing_zipcode"]);
  if (!delivery) return miss("no delivery pincode", "fields: " + Object.keys(d).join(",").slice(0, 200));
  // COD parcels carry an extra COD charge, so ask for a COD quote whenever either side says it is COD
  const codAmt = Number(pick(d, ["collectable_amount", "cod_amount"])) || 0;
  const cod = codHint || codAmt > 0 || /\bcod\b|cash/i.test(String(pick(d, ["payment_type", "payment_mode", "payment_method", "order_type"]) || ""));
  const total = Math.round(Number(String(d.order_total ?? "").replace(/[^0-9.]/g, "")) || Number(pick(d, ["price", "amount"])) || shopTotal || 0) || 1;
  const weight = Number(d.weight) || 200;
  const L = Number(pick(d, ["length"])) || 10, W = Number(pick(d, ["width", "breadth"])) || 10, H = Number(pick(d, ["height"])) || 10;
  const rates = await shipmozo("rate-calculator", {
    pickup_pincode: Number(pickup), delivery_pincode: Number(delivery),
    payment_type: cod ? "COD" : "PREPAID", shipment_type: "FORWARD",
    order_amount: total, cod_amount: cod ? Math.round(codAmt || total) : undefined,
    type_of_package: "SPS", rov_type: "ROV_OWNER", weight: Math.max(weight, Number(d.volumetric_weight) || 0),
    dimensions: [{ no_of_box: "1", length: String(L), width: String(W), height: String(H) }],
  });
  if (!Array.isArray(rates)) return miss("rate calculator refused", `${pickup}→${delivery}: ${smLastError}`);
  const want = norm(courier);
  const first = want.split(" ")[0];
  const hit = rates.find((x) => norm(x.name) === want) || rates.find((x) => norm(x.name).startsWith(want) || want.startsWith(norm(x.name)))
    || rates.find((x) => norm(x.name).split(" ")[0] === first);
  const v = hit ? Number(hit.total_charges) : NaN;
  if (!hit) return miss("courier not in rate list", `used "${courier}", offered: ${rates.map((x) => x.name).slice(0, 6).join(" / ")}`);
  return isFinite(v) && v > 0 ? v : miss("no price in rate");
}

const FINAL = /DELIVERED|RTO_DELIVERED|CANCEL/i;

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });

  // Only members of the app may run a sync.
  const url = env("SUPABASE_URL"), service = env("SUPABASE_SERVICE_ROLE_KEY");
  const authed = createClient(url, env("SUPABASE_ANON_KEY"), { global: { headers: { Authorization: req.headers.get("Authorization") || "" } } });
  const { data: u } = await authed.auth.getUser();
  const email = u?.user?.email?.toLowerCase();
  const db = createClient(url, service);
  if (!email) return json({ error: "sign in first" }, 401);
  const { data: m } = await db.from("members").select("email").ilike("email", email).maybeSingle();
  if (!m) return json({ error: "this email is not a member of the app" }, 403);

  // ---- Create a WhatsApp / DM order in Shipmozo, so it's tracked automatically from the start ----
  const body = await req.json().catch(() => ({})) as Record<string, unknown>;
  if (body.action === "create_dm") {
    try {
      const id = String(body.id || "");
      const { data: row } = await db.from("docs").select("data").eq("coll", "dm").eq("id", id).maybeSingle();
      const d = (row?.data || {}) as Record<string, unknown>;
      if (!row) return json({ error: "order not found" }, 404);
      if (d.awb) return json({ error: "this order is already linked to Shipmozo (" + d.awb + ")" }, 400);
      const phone = String(d.phone || "").replace(/\D/g, "").slice(-10);
      const missing = [["phone", /^[6-9]\d{9}$/.test(phone)], ["address", d.address1], ["pincode", /^\d{6}$/.test(String(d.pincode || ""))], ["city", d.city], ["state", d.state]].filter(([, ok]) => !ok).map(([k]) => k);
      if (missing.length) return json({ error: "add the customer's " + missing.join(", ") + " first" }, 400);
      const wh = await shipmozo("get-warehouses");
      const list = Array.isArray(wh) ? wh : [];
      const w = list.find((x: Record<string, unknown>) => String(x.default).toUpperCase() === "YES") || list[0];
      if (!w) return json({ error: "couldn't read your Shipmozo pickup address (" + smLastError + ")" }, 400);
      const qty = Number(d.qty) || 1, sale = Number(d.sale) || 0, cod = d.payment === "cod";
      const orderId = ("DM" + id).replace(/[^A-Za-z0-9]/g, "").slice(0, 20);
      const res = await shipmozo("push-order", {
        order_id: orderId,
        order_date: String(d.date || new Date().toISOString().slice(0, 10)),
        consignee_name: String(d.customer || "Customer").replace(/^@/, ""),
        consignee_phone: Number(phone),
        consignee_address_line_one: String(d.address1),
        consignee_address_line_two: d.address2 ? String(d.address2) : null,
        consignee_pin_code: Number(d.pincode),
        consignee_city: String(d.city),
        consignee_state: String(d.state),
        product_detail: [{ name: String(d.items || "mimoo order").slice(0, 100), sku_number: "mimoo", quantity: qty, unit_price: Math.round((sale / qty) * 100) / 100 || 1, product_category: "Other" }],
        payment_type: cod ? "COD" : "PREPAID",
        cod_amount: cod ? String(Math.round(sale)) : null,
        weight: Number(d.weight) || 200, length: 10, width: 10, height: 10,
        warehouse_id: String(w.id),
        type_of_package: "SPS",
      }) as Record<string, unknown> | null;
      const smId = res ? String(pick(res, ["order_id"]) || "") : "";
      if (!smId) return json({ error: "Shipmozo didn't accept it: " + smLastError }, 400);
      await db.from("docs").update({ data: { ...d, awb: smId, smCreated: true }, updated_at: new Date().toISOString() }).eq("coll", "dm").eq("id", id);
      return json({ ok: true, order_id: smId });
    } catch (e) { return json({ error: e instanceof Error ? e.message : String(e) }, 500); }
  }

  const out = { orders: 0, products: 0, shipments: 0, shipmozo: "", shopify: "" };
  try {
    const { data: s } = await db.from("docs").select("data").eq("coll", "settings").eq("id", "main").maybeSingle();
    const since = (s?.data as Record<string, string>)?.since || "2026-12-01";
    // Avara products that can come with a 3D-printed mimoo box; only their "with … box" variants count.
    const packIds: string[] = (((s?.data as Record<string, unknown>)?.packProducts as string[]) || ["10270927683890", "15603648364850", "10094783332658", "15608495014194"]).map(String);
    const isPack = (li: { product?: { id?: string }; variantTitle?: string }) =>
      !!li.product && packIds.includes(tail(li.product.id || "")) && /box/i.test(li.variantTitle || "") && !/without/i.test(li.variantTitle || "");

    // --- Shopify orders that contain mimoo items ---
    if (!STORE) throw new Error("SHOPIFY_STORE secret is missing");
    let after: string | null = null, pages = 0;
    const rows: Record<string, unknown>[] = [];
    do {
      const d = await gql(ORDERS, { after, q: `created_at:>=${since}` });
      for (const o of d.orders.nodes) {
        const mim = (o.lineItems?.nodes || []).some((li: { product?: { id?: string; vendor?: string }; variantTitle?: string }) => String(li.product?.vendor || "").toLowerCase() === VENDOR || isPack(li));
        if (mim) rows.push({ id: tail(o.id), name: o.name, created_at: o.createdAt, data: o, synced_at: new Date().toISOString() });
      }
      after = d.orders.pageInfo.hasNextPage ? d.orders.pageInfo.endCursor : null;
    } while (after && ++pages < 40);
    if (rows.length) { const { error } = await db.from("orders").upsert(rows); if (error) throw error; }
    out.orders = rows.length;

    after = null; pages = 0;
    const prods: Record<string, unknown>[] = [];
    do {
      const d = await gql(PRODUCTS, { after, q: `vendor:${VENDOR}` });
      for (const p of d.products.nodes) prods.push({ id: tail(p.id), data: p, synced_at: new Date().toISOString() });
      after = d.products.pageInfo.hasNextPage ? d.products.pageInfo.endCursor : null;
    } while (after && ++pages < 10);
    if (packIds.length) {
      const d = await gql(`query($after:String,$q:String){ products(first:50, after:$after, query:$q){ nodes{ id title status variants(first:50){ nodes{ id title price } } } pageInfo{ hasNextPage endCursor } } }`,
        { after: null, q: packIds.map((x) => `id:${x}`).join(" OR ") });
      for (const p of d.products.nodes) prods.push({ id: "pack-" + tail(p.id), data: { ...p, pack: true }, synced_at: new Date().toISOString() });
    }
    if (prods.length) { const { error } = await db.from("products").upsert(prods); if (error) throw error; }
    out.products = prods.length;
    out.shopify = "ok";

    // --- Shipmozo: status and charge for each order not yet finished ---
    if (env("SHIPMOZO_PUBLIC_KEY") && env("SHIPMOZO_PRIVATE_KEY")) {
      const prefix = env("SHIPMOZO_ORDER_PREFIX");
      const { data: known } = await db.from("shipments").select("ref,status,charge,est:data->est,estc:data->>est_courier,estv:data->>est_v");
      const done = new Map((known || []).map((k) => [k.ref, k]));
      const todo = rows.filter((r) => { const k = done.get(r.name as string); return !k || !FINAL.test(k.status || "") || (k.charge == null && (!(Number((k as { est?: number }).est) > 0) || (k as { estv?: string }).estv !== "2")); }).slice(0, 60);
      const ships: Record<string, unknown>[] = [];
      let checked = 0, withCharge = 0, estimated = 0, sampleKeys = "";
      for (const r of todo) {
        if (!prefix) break;
        const num = String(r.name).replace("#", "");
        const d = await shipmozo(`get-order-detail/${prefix}${num}`);
        checked++;
        if (!d) continue;
        const charge = findCharge(d);
        if (charge) withCharge++; else if (!sampleKeys) sampleKeys = [...new Set(keysOf(d))].slice(0, 40).join(",");
        const courier = String(pick(d, ["courier_company_service", "courier_company", "courier"]) || "");
        // Live tracking status from the courier (In Transit, Out For Delivery, Delivered, RTO…)
        const awb = String(pick(d, ["awb_number", "awb"]) || "");
        let track = "";
        if (awb) { const tr = await shipmozo(`track-order?awb_number=${encodeURIComponent(awb)}`); track = String(pick(tr, ["current_status"]) || ""); }
        const prev = done.get(r.name as string) as { est?: number; estc?: string; estv?: string } | undefined;
        let est: number | null = prev && prev.estc === courier && prev.estv === "2" && Number(prev.est) > 0 ? Number(prev.est) : null;
        const gws = ((r.data as { paymentGatewayNames?: string[] })?.paymentGatewayNames || []);
        const codHint = gws.some((g) => /cash on delivery|\bcod\b/i.test(g));
        if (!charge && est == null && courier) { const od = r.data as { totalPriceSet?: { shopMoney?: { amount?: string } }; subtotalPriceSet?: { shopMoney?: { amount?: string } } };
          est = await estimate(d as Record<string, unknown>, courier, Number(od?.subtotalPriceSet?.shopMoney?.amount) || 0, codHint); if (est) estimated++; }
        ships.push({
          ref: r.name,
          status: track || String(pick(d, ["shipment_status"]) || pick(d, ["current_status"]) || pick(d, ["order_status", "status"]) || ""),
          awb,
          charge,
          data: { ...(d as Record<string, unknown>), courier, est, est_courier: courier, est_v: "2" },
          synced_at: new Date().toISOString(),
        });
      }
      if (ships.length) { const { error } = await db.from("shipments").upsert(ships); if (error) throw error; }

      // WhatsApp / DM orders: found by the Shipmozo order id or AWB typed into the app
      // (Shipmozo's API can't search by customer name). Gets courier, live status and the
      // courier-rate estimate the same way as Shopify orders.
      const { data: dms } = await db.from("docs").select("id,data").eq("coll", "dm");
      const dmShips: Record<string, unknown>[] = [];
      for (const row of (dms || []).slice(0, 40)) {
        const dd = (row.data || {}) as Record<string, unknown>;
        const ref = String(dd.awb || "").trim();
        if (!ref) continue;
        const key = "dm:" + row.id;
        const k = done.get(key) as { status?: string; est?: number; estc?: string } | undefined;
        if (k && FINAL.test(k.status || "") && Number(k.est) > 0) continue;
        let d = await shipmozo(`get-order-detail/${encodeURIComponent(ref)}`);
        let awb = d ? String(pick(d, ["awb_number", "awb"]) || "") : "";
        let track = "";
        if (!d) {
          const tr = await shipmozo(`track-order?awb_number=${encodeURIComponent(ref)}`);
          if (tr) {
            awb = ref; track = String(pick(tr, ["current_status"]) || "");
            const oid = pick(tr, ["order_id"]);
            if (oid) d = await shipmozo(`get-order-detail/${encodeURIComponent(String(oid))}`);
          }
        } else if (awb) {
          const tr = await shipmozo(`track-order?awb_number=${encodeURIComponent(awb)}`);
          track = String(pick(tr, ["current_status"]) || "");
        }
        if (!d && !track) { miss("dm order not found in shipmozo", ref); continue; }
        const courier = d ? String(pick(d, ["courier_company_service", "courier_company", "courier"]) || "") : "";
        let est: number | null = k && k.estc === courier && Number(k.est) > 0 ? Number(k.est) : null;
        if (est == null && d && courier) { est = await estimate(d as Record<string, unknown>, courier, Number(dd.sale) || 0); if (est) estimated++; }
        dmShips.push({
          ref: key,
          status: track || String((d && pick(d, ["order_status", "status"])) || ""),
          awb,
          charge: null,
          data: { ...((d || {}) as Record<string, unknown>), courier, est, est_courier: courier },
          synced_at: new Date().toISOString(),
        });
      }
      if (dmShips.length) { const { error } = await db.from("shipments").upsert(dmShips); if (error) throw error; }
      out.shipments = ships.length + dmShips.length;
      if (!prefix) out.shipmozo = "SHIPMOZO_ORDER_PREFIX secret is missing";
      else if (checked && !ships.length) out.shipmozo = `couldn't read orders (${smLastError})`;
      else if (ships.length && !withCharge) { out.shipmozo = "ok"; (out as Record<string, unknown>).note = `charges estimated for ${estimated} new parcel(s); import the passbook for exact amounts`; void sampleKeys; }
      else out.shipmozo = "ok";
      const reasons = Object.entries(why).map(([k, n]) => `${n} ${k}`).join(", ");
      (out as Record<string, unknown>).note = `${estimated} charge(s) estimated` + (reasons ? ` · not estimated: ${reasons}` : "") + (whyDetail ? ` (${whyDetail})` : "");
    } else out.shipmozo = "Shipmozo keys not set";

    await db.from("sync_runs").insert({ ok: true, note: JSON.stringify(out) });
    return json(out);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    await db.from("sync_runs").insert({ ok: false, note: msg });
    return json({ ...out, error: msg }, 500);
  }
});
