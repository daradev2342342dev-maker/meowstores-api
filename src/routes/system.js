import { z } from "zod"
import { rateLimit } from "express-rate-limit"
import { q, env, local, log, ensure, khqrSchemaReady } from "../db.js"
import {
  chats,
  enabled,
  khqrMissing,
  localLookup,
  providerName,
  reconcile,
} from "../payments/aba.js"
import { cutLuyEndpoint } from "../payments/webhook-url.js"
import { connection } from "../telegram/connection.js"

const result = (status, reason) => ({ status, reason })
const request = (url, headers) =>
  fetch(url, {
    headers,
    redirect: "error",
    signal: AbortSignal.timeout(5500),
  })

export async function checkKey(key) {
  if (!key?.trim()) return result("NOT_CONFIGURED", "Set CUTLUY_API_KEY.")
  try {
    const r = await request("https://cutluy.com/v1/usage", {
      Authorization: "Bearer " + key.trim(),
    })
    if (!r.ok)
      return result(
        "ERROR",
        [401, 403].includes(r.status)
          ? "CutLuy rejected the API key."
          : "CutLuy usage check returned HTTP " + r.status + ".",
      )
    const data = await r.json()
    if (data?.remaining != null && Number(data.remaining) <= 0)
      return result("ERROR", "CutLuy transaction quota exhausted.")
    if (!data || (!data.plan && data.used == null && data.remaining == null))
      return result("ERROR", "Unexpected usage response.")
    return result(
      "CONFIGURED",
      "API key accepted by CutLuy. No charge created.",
    )
  } catch {
    return result(
      "ERROR",
      "CutLuy did not return a valid response within the timeout.",
    )
  }
}
async function supabase() {
  if (local)
    return result(
      "ERROR",
      "Embedded database selected. Use the Supabase profile to check production.",
    )
  if (
    !/^https:\/\/[a-z0-9]+\.supabase\.co$/.test(env.SUPABASE_URL) ||
    !env.SUPABASE_ANON_KEY ||
    !env.SUPABASE_SERVICE_ROLE_KEY
  )
    return result(
      "ERROR",
      "Check SUPABASE_URL, SUPABASE_ANON_KEY and SUPABASE_SERVICE_ROLE_KEY.",
    )
  try {
    const [auth, storage] = await Promise.all([
      request(env.SUPABASE_URL + "/auth/v1/settings", {
        apikey: env.SUPABASE_ANON_KEY,
      }),
      request(env.SUPABASE_URL + "/storage/v1/bucket/catalog", {
        apikey: env.SUPABASE_SERVICE_ROLE_KEY,
      }),
    ])
    if (
      auth.ok &&
      storage.ok &&
      (await auth.json())?.external &&
      (await storage.json())?.id === "catalog"
    )
      return result("CONNECTED", "Auth and catalog Storage responded.")
    return result(
      "ERROR",
      "Check Supabase Auth, the catalog bucket and Storage credentials.",
    )
  } catch {
    return result("ERROR", "Supabase API connection failed or timed out.")
  }
}
async function database() {
  try {
    const [row] = await q(`select
      (select max(received_at) from cutluy_events) as last_event,
      (select count(*)=8 and bool_and(relrowsecurity) from pg_class
       where relnamespace='public'::regnamespace and relname in
       ('orders','products','payments','cutluy_events','profiles','sessions','telegram_notifications','admin_logs')) as protected,
      (select setting_value='open' from website_settings where setting_key='store') as open,
      (select count(*)=2 from information_schema.columns where table_schema='public'
        and table_name='payments' and column_name in ('provider_checked_at','provider_status')) as evidence`)
    if (
      !row.evidence ||
      (!local && (!row.protected || !(await khqrSchemaReady())))
    )
      return result("ERROR", "Check payment migrations and row-level security.")
    return {
      ...result(
        "HEALTHY",
        local
          ? "Embedded PostgreSQL, local orders only."
          : "PostgreSQL and payment protections checked.",
      ),
      lastEventAt: row.last_event,
      storeOpen: row.open,
    }
  } catch {
    return result(
      "ERROR",
      "Check database connectivity and migrations through 017.",
    )
  }
}
function aba() {
  if (!env.ABA_MERCHANT_ID || !env.ABA_API_KEY)
    return result(
      "NOT_CONFIGURED",
      "ABA_MERCHANT_ID and ABA_API_KEY are needed only for PayWay.",
    )
  if (
    ![
      "https://checkout-sandbox.payway.com.kh",
      "https://checkout.payway.com.kh",
    ].includes(env.ABA_API_URL) ||
    !env.PUBLIC_API_URL?.startsWith("https://")
  )
    return result("ERROR", "Check ABA_API_URL and PUBLIC_API_URL.")
  return result(
    "CONFIGURED",
    env.ABA_API_URL.includes("sandbox")
      ? "Sandbox settings present. No charge tested."
      : "Merchant settings present. No charge tested.",
  )
}
export async function telegram(force = false) {
  if (!env.TELEGRAM_BOT_TOKEN?.trim() || !chats.length)
    return result(
      "NOT_CONNECTED",
      "Set TELEGRAM_BOT_TOKEN and a valid destination.",
    )
  if (env.TELEGRAM_GROUP_ID && !chats.includes(env.TELEGRAM_GROUP_ID))
    return result("ERROR", "Invalid TELEGRAM_GROUP_ID.")
  const message = await connection(chats, force)
  if (message !== "Bot and configured chats reachable")
    return result("ERROR", message)
  return result(
    "CONNECTED",
    message +
      (!env.TELEGRAM_GROUP_ID ? ". Group missing." : "") +
      (!env.TELEGRAM_ADMIN_IDS ? " Private destinations missing." : ""),
  )
}
async function inspect(force) {
  const [db, sb, cut, tg] = await Promise.all([
    database(),
    supabase(),
    checkKey(env.CUTLUY_API_KEY),
    telegram(force),
  ])
  const missing = []
  if (!env.CUTLUY_WEBHOOK_SECRET?.trim()) missing.push("CUTLUY_WEBHOOK_SECRET")
  if (!cutLuyEndpoint(env))
    missing.push(
      env.CUTLUY_WEBHOOK_MODE === "supabase"
        ? "SUPABASE_URL"
        : "PUBLIC_API_URL",
    )
  const webhook = missing.length
    ? result("NOT_CONFIGURED", "Check " + missing.join(", ") + ".")
    : result(
        "CONFIGURED",
        "Endpoint and signing secret present. Confirm delivery in CutLuy.",
      )
  return {
    checkedAt: new Date().toISOString(),
    local,
    provider: providerName,
    checkout: enabled && db.storeOpen === true,
    missing: providerName === "CUTLUY" ? khqrMissing : [],
    supabase: sb,
    database: db,
    cutluy: cut,
    cutluyWebhook: { ...webhook, lastEventAt: db.lastEventAt || null },
    abaPayway: aba(),
    telegram: tg,
  }
}
let inFlight,
  cached,
  expires = 0
export function health(force = false) {
  if (inFlight) return inFlight
  if (
    cached &&
    Date.now() < expires &&
    (!force || Date.now() < expires - 50000)
  )
    return cached
  inFlight = inspect(force)
    .then((data) => {
      expires = Date.now() + 60000
      return (cached = data)
    })
    .finally(() => {
      inFlight = null
    })
  return inFlight
}
export function paymentEvidence(p) {
  const verified = Boolean(
    (!p.provider_status || p.provider_status === "PAID") &&
    p.status === "PAID" &&
    p.payment_status === "PAID" &&
    p.verified_at &&
    p.external_id &&
    p.approved_at &&
    (p.completed_event_at || (localLookup && p.local_lookup_at)),
  )
  const reason = verified
    ? "Payment verified"
    : !p.external_id
      ? "Payment session has not been created."
      : !env.CUTLUY_API_KEY?.trim() && p.status === "PENDING"
        ? "Set CUTLUY_API_KEY to check this payment."
        : p.payment_status === "PAID"
          ? "Payment evidence is incomplete or inconsistent. Check the merchant record."
          : p.completed_event_at
            ? "Signed completion received. Awaiting matching provider approval."
            : p.approved_at
              ? env.CUTLUY_WEBHOOK_SECRET?.trim()
                ? "Provider reports paid. Waiting for signed completion."
                : "Provider reports paid. Configure the webhook secret and replay the signed completion from CutLuy."
              : p.status === "EXPIRED"
                ? "Payment session expired."
                : p.status === "FAILED"
                  ? "Provider declined payment."
                  : p.status !== "PENDING"
                    ? "Payment is " + p.status.toLowerCase() + "."
                    : p.scanned_at
                      ? "QR scanned. Awaiting bank approval."
                      : "Waiting for payment."
  return {
    verified,
    reason,
    providerStatus: p.provider_status,
    checkedAt: p.provider_checked_at,
    verifiedAt: verified ? p.verified_at : null,
    paymentStatus: p.payment_status,
  }
}
export function systemRoutes(admin) {
  admin.get("/system/health", async (req, res) =>
    res.json(await health(req.query.refresh === "1")),
  )
  admin.post(
    "/system/verify-cutluy",
    rateLimit({
      windowMs: 60000,
      limit: 10,
      message: { error: "Retry verification in a minute." },
    }),
    async (req, res) => {
      const { order_id } = z
        .object({ order_id: z.uuid().optional() })
        .strict()
        .parse(req.body ?? {})
      if (!order_id) {
        const data = await health(true)
        return res
          .status(
            data.cutluy.status === "CONFIGURED"
              ? 200
              : data.cutluy.status === "ERROR"
                ? 502
                : 503,
          )
          .json({ ...data.cutluy, checkedAt: data.checkedAt })
      }
      const read = async () =>
        (
          await q(
            `select p.id,p.transaction_id,p.external_id,p.requested_at,p.status,
      p.approved_at,p.completed_event_at,p.scanned_at,p.verified_at,p.provider_status,p.provider_checked_at,
      ${local ? "p.local_lookup_at," : ""}o.payment_status
      from payments p join orders o on p.order_id=o.id
      where p.order_id=$1 and p.current_attempt and p.provider='CUTLUY'`,
            order_id,
          )
        )[0]
      const p = await read()
      ensure(p, "No current CutLuy payment for this order.", 404)
      ensure(
        p.requested_at && p.external_id,
        "No CutLuy payment session yet.",
        409,
      )
      ensure(p.status !== "REFUNDED", "This payment was refunded.", 409)
      await log(q, req.user.id, "Verify CutLuy", order_id)
      try {
        await reconcile(p.transaction_id, true)
      } catch (error) {
        // Provider authorization failures are unrelated to the admin session.
        if (error.http === 401 || error.http === 403)
          ensure(false, "CutLuy rejected the store API key.", 502)
        throw error
      }
      const current = await read()
      ensure(
        current?.id === p.id &&
          current.provider_checked_at &&
          new Date(current.provider_checked_at).getTime() !==
            new Date(p.provider_checked_at).getTime(),
        "Payment changed during verification. Refresh the order.",
        409,
      )
      res.json(paymentEvidence(current))
    },
  )
}
