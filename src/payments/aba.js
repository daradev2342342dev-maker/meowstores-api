import { cutLuyEndpoint } from "./webhook-url.js"
import { createCutLuy, cutLuyCard, cutLuyStatus } from "./cutluy.js"
import { createHmac, timingSafeEqual } from "node:crypto"
import { env, ensure, q, tx, local, khqrSchemaReady } from "../db.js"
export const admins = (env.TELEGRAM_ADMIN_IDS || "")
  .split(",")
  .map((x) => x.trim())
  .filter(Boolean)
export const chats = [
  ...new Set([
    ...admins.filter((id) => /^[1-9]\d*$/.test(id)),
    ...(/^-[1-9]\d*$/.test(env.TELEGRAM_GROUP_ID)
      ? [env.TELEGRAM_GROUP_ID]
      : []),
  ]),
]
export const abaEnabled = Boolean(
  !local &&
  env.AUTHORIZED_SALES === "true" &&
  env.ABA_MERCHANT_ID &&
  env.ABA_API_KEY &&
  [
    "https://checkout-sandbox.payway.com.kh",
    "https://checkout.payway.com.kh",
  ].includes(env.ABA_API_URL) &&
  env.PUBLIC_API_URL?.startsWith("https://") &&
  env.TELEGRAM_BOT_TOKEN &&
  env.TELEGRAM_WEBHOOK_SECRET?.length >= 32 &&
  admins.every((x) => /^[1-9]\d*$/.test(x)) &&
  /^-[1-9]\d*$/.test(env.TELEGRAM_GROUP_ID),
)
export const provider = (env.PAYMENT_PROVIDER || "cutluy").toLowerCase()
ensure(["cutluy", "aba"].includes(provider), "Unknown payment provider")
export const providerName = provider === "cutluy" ? "CUTLUY" : "ABA PAYWAY"
export const khqrMissing = Object.entries({
  DATABASE_URL: !local,
  SUPABASE_URL: env.SUPABASE_URL,
  SUPABASE_SERVICE_ROLE_KEY: env.SUPABASE_SERVICE_ROLE_KEY,
  CUTLUY_API_KEY: env.CUTLUY_API_KEY?.trim(),
  CUTLUY_WEBHOOK_SECRET: env.CUTLUY_WEBHOOK_SECRET?.trim(),
  [env.CUTLUY_WEBHOOK_MODE === "supabase" ? "SUPABASE_URL" : "PUBLIC_API_URL"]: cutLuyEndpoint(env),
  TELEGRAM_BOT_TOKEN: env.TELEGRAM_BOT_TOKEN,
  TELEGRAM_ADMIN_IDS: admins.every((x) => /^[1-9]\d*$/.test(x)),
  TELEGRAM_GROUP_ID: /^-[1-9]\d*$/.test(env.TELEGRAM_GROUP_ID),
  AUTHORIZED_SALES: env.AUTHORIZED_SALES === "true",
})
  .filter(([, ready]) => !ready)
  .map(([name]) => name)
if (!local && !(await khqrSchemaReady()))
  khqrMissing.push("Supabase migrations through 017 and RLS")
// Only the loopback development server with embedded storage can opt in.
export const localQr = Boolean(
  local &&
  provider === "cutluy" &&
  env.NODE_ENV === "development" &&
  env.CUTLUY_LOCAL_QR === "true" &&
  env.CUTLUY_API_KEY?.trim(),
)
export const localLookup = localQr && env.CUTLUY_LOCAL_LOOKUP === "true"
const canNotify = () => Boolean(
  (!local || localLookup || (localQr && env.CUTLUY_WEBHOOK_SECRET?.trim())) &&
  env.TELEGRAM_BOT_TOKEN?.trim() && chats.length,
)
export let notificationsEnabled = canNotify()
// A local token rotation must never silently change payment mode or recipients.
export function reloadLocalTelegram(settings) {
  if (!localQr || env.NODE_ENV !== "development" || settings.DATABASE_URL ||
      settings.TELEGRAM_GROUP_ID !== env.TELEGRAM_GROUP_ID ||
      (settings.TELEGRAM_ADMIN_IDS || "") !== (env.TELEGRAM_ADMIN_IDS || "")) return
  const token = settings.TELEGRAM_BOT_TOKEN?.trim() || ""
  env.TELEGRAM_BOT_TOKEN = /^\d+:[\w-]{25,}$/.test(token) ? token : ""
  notificationsEnabled = canNotify()
}
if (provider === "cutluy" && env.NODE_ENV === "production" && khqrMissing.length)
  console.warn("KHQR checkout disabled. Check these settings:", khqrMissing.join(", "))
export const cutLuyEnabled = localQr || !khqrMissing.length
export const enabled = provider === "cutluy" ? cutLuyEnabled : abaEnabled
// Existing sessions must still be checked if checkout or Telegram is offline.
export const verifyCutLuy = localQr || Boolean(!local && env.CUTLUY_API_KEY?.trim())
export function secure(a, b) {
  return (
    !!a &&
    !!b &&
    Buffer.byteLength(a) === Buffer.byteLength(b) &&
    timingSafeEqual(Buffer.from(a), Buffer.from(b))
  )
}
export const sign = (fields, key = env.ABA_API_KEY) =>
  createHmac("sha512", key).update(fields.join("")).digest("base64")
export function callbackSignature(body, key) {
  return sign(
    Object.keys(body)
      .sort()
      .map((k) => {
        const v = body[k]
        return v && typeof v === "object"
          ? JSON.stringify(v)
              .replaceAll("/", "\\/")
              .replace(
                /[\u0080-\uffff]/g,
                (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"),
              )
          : typeof v === "boolean"
            ? v
              ? "1"
              : ""
            : v
      }),
    key,
  )
}
async function request(path, id, extra = {}) {
  ensure(abaEnabled, "Checkout is unavailable", 503)
  const body = {
    req_time: new Date().toISOString().replace(/\D/g, "").slice(0, 14),
    merchant_id: env.ABA_MERCHANT_ID,
    tran_id: id,
    ...extra,
  }
  body.hash = sign(Object.values(body))
  const response = await fetch(
    env.ABA_API_URL + "/api/payment-gateway/v1/payments/" + path,
    {
      method: "POST",
      redirect: "error",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10000),
    },
  ).catch(() => null)
  ensure(response?.ok, "PayWay unavailable", 502)
  return response
    .json()
    .catch(() =>
      ensure(
        false,
        "Invalid PayWay response. Check your order before retrying.",
        502,
      ),
    )
}
function reference(number, attempt) {
  return attempt === 1 ? number : number + "R" + attempt
}
const retryable = ["CANCELLED", "EXPIRED", "FAILED"]
function validateReference(order, p) {
  ensure(
    p.transaction_id === reference(order.order_number, p.attempt) &&
      Number(order.total_price) === Number(p.amount) &&
      (!p.merchant_id || p.merchant_id === env.ABA_MERCHANT_ID),
    "Payment reference mismatch",
    409,
  )
}
async function lockCurrent(t, guest, id) {
  const [order] = await t(
    "select * from orders where id=$1 and coalesce(access_code_hash,guest_key)=$2 and roblox_verified for update",
    id,
    guest,
  )
  ensure(order, "Payment unavailable", 409)
  const [p] = await t(
    "select * from payments where order_id=$1 and current_attempt for update",
    id,
  )
  ensure(
    p && p.status === order.payment_status,
    "Check your current payment status",
    409,
  )
  validateReference(order, p)
  return { order, p }
}
export async function retryPayment(guest, id, previous) {
  return tx(async (t) => {
    const { order, p } = await lockCurrent(t, guest, id)
    if (p.transaction_id !== previous) {
      ensure(
        p.status === "PENDING" &&
          p.attempt > 1 &&
          previous === reference(order.order_number, p.attempt - 1),
        "Payment has changed",
        409,
      )
      return p.transaction_id
    }
    ensure(
      !p.completed_event_at && !p.approved_at &&
        retryable.includes(p.status) &&
        order.order_status === "CANCELLED",
      "This payment cannot be restarted",
      409,
    )
    const [store] = await t(
      "select setting_value from website_settings where setting_key='store' for share",
    )
    ensure(store?.setting_value === "open", "Checkout is closed", 409)
    const next = reference(order.order_number, p.attempt + 1)
    ensure(next.length <= 20, "Contact support about this order", 409)
    await t("update payments set current_attempt=false where id=$1", p.id)
    await t(
      "insert into payments(order_id,transaction_id,attempt,amount,merchant_id,provider) values($1,$2,$3,$4,$5,$6)",
      id,
      next,
      p.attempt + 1,
      p.amount,
      p.provider === "CUTLUY" ? null : env.ABA_MERCHANT_ID || null,
      p.provider,
    )
    await t(
      "update orders set payment_status='PENDING',order_status='PENDING PAYMENT',updated_at=now() where id=$1",
      id,
    )
    return next
  })
}
export async function createCutLuySession(guest, id, expected) {
  const payment = await tx(async (t) => {
    const { order, p } = await lockCurrent(t, guest, id)
    ensure(
      p.provider === "CUTLUY" &&
        p.status === "PENDING" &&
        expected === p.transaction_id,
      "Payment unavailable",
      409,
    )
    ensure(
      cutLuyEnabled,
      "KHQR is unavailable. Save your order ID and access code to check your payment later.",
      503,
    )
    ensure(Number(p.amount) > 0 && Number(p.amount) === Number(order.total_price) &&
      p.currency === "USD", "Payment amount mismatch", 409)
    await createCutLuy(t, p, order.roblox_username)
    return p
  })
  if (payment.external_id) await reconcile(payment.transaction_id, true)
  else console.info("[PAYMENT] Payment created")
  return cutLuyCard(payment.id)
}
export async function createQR(guest, id, expected) {
  return tx(async (t) => {
    const { p } = await lockCurrent(t, guest, id)
    ensure(
      p.provider === "ABA PAYWAY" &&
        p.status === "PENDING" &&
        (!expected || expected === p.transaction_id),
      "Payment unavailable",
      409,
    )
    ensure(
      !p.cancel_requested_at,
      "Cancellation is awaiting PayWay confirmation.",
      409,
    )
    ensure(
      abaEnabled,
      "ABA PayWay is not configured. Save your tracking details and retry when the store enables payments.",
      503,
    )
    if (p.qr) {
      ensure(
        Date.now() - new Date(p.requested_at).getTime() < 1800000,
        "QR validity has ended. Checking PayWay for the final status.",
        409,
      )
      return p.qr
    }
    const result = await request("generate-qr", p.transaction_id, {
      amount: Number(p.amount).toFixed(2),
      purchase_type: "purchase",
      payment_option: "abapay_khqr",
      callback_url: Buffer.from(
        env.PUBLIC_API_URL + "/api/payments/aba/callback",
      ).toString("base64"),
      currency: "USD",
      lifetime: 30,
      ...(env.ABA_QR_TEMPLATE
        ? { qr_image_template: env.ABA_QR_TEMPLATE }
        : {}),
    })
    ensure(
      ["0", "00"].includes(result.status?.code) &&
        [result.merchant_id, result.status.merchant_id].every(
          (m) => m === undefined || m === env.ABA_MERCHANT_ID,
        ) &&
        (!result.tran_id || result.tran_id === p.transaction_id) &&
        result.currency === "USD" &&
        Number(result.amount) === Number(p.amount) &&
        (!result.status.tran_id ||
          result.status.tran_id === p.transaction_id) &&
        /^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(result.qrImage),
      "PayWay did not return a valid QR. Check order status before retrying.",
      502,
    )
    await t(
      "update payments set qr=$1,requested_at=now(),merchant_id=$3 where id=$2",
      result.qrImage,
      p.id,
      env.ABA_MERCHANT_ID,
    )
    return result.qrImage
  })
}
export function verifiedStatus(r, p, merchant) {
  const d = r.data,
    s = r.status
  ensure(
    !!merchant &&
      (!p.merchant_id || p.merchant_id === merchant) &&
      s?.code === "00" &&
      s.tran_id === p.transaction_id &&
      (!d?.tran_id || d.tran_id === p.transaction_id) &&
      d &&
      [s.merchant_id, d.merchant_id, r.merchant_id].every(
        (m) => m === undefined || m === merchant,
      ),
    "Unverified PayWay reference",
    502,
  )
  const matches = (n) =>
    /^\d+(\.\d{1,2})?$/.test(String(n)) && Number(n) === Number(p.amount)
  if (["APPROVED", "REFUNDED"].includes(d.payment_status)) {
    ensure(
      d.payment_currency === "USD" && matches(d.original_amount),
      "PayWay amount mismatch",
      502,
    )
    if (d.payment_status === "REFUNDED" && matches(d.refund_amount))
      return "REFUNDED"
    ensure(
      d.payment_status === "APPROVED" &&
        d.payment_status_code === 0 &&
        matches(d.payment_amount) &&
        Number(d.refund_amount) === 0,
      "Payment requires review",
      502,
    )
    return "PAID"
  }
  if (["CANCELLED", "CANCELED", "CLOSED"].includes(d.payment_status))
    return "CANCELLED"
  return ["FAILED", "EXPIRED"].includes(d.payment_status)
    ? d.payment_status
    : "PENDING"
}
export async function reconcile(number, force = false) {
  const [p] = await q(
    `update payments set checked_at=now() where transaction_id=$1
       and ($2 or (status='PENDING' and
         (checked_at is null or checked_at<now()-case
           when not $3 and provider='CUTLUY' and approved_at is not null and completed_event_at is null
             then interval '1 minute'
           when provider='CUTLUY' then interval '2500 milliseconds'
           else interval '5 seconds' end)))
       returning *,checked_at::text as check_stamp`,
    number,
    force,
    localLookup,
  )
  if (
    !p ||
    !p.requested_at ||
    p.status === "REFUNDED" ||
    (!force && p.status !== "PENDING")
  )
    return
  if (p.provider === "CUTLUY") {
    ensure(env.CUTLUY_API_KEY, "CutLuy verification unavailable", 503)
    const [order] = await q("select order_number,total_price from orders where id=$1",p.order_id)
    ensure(order && p.order_id && p.reference_id === p.transaction_id && p.currency === "USD", "Invalid payment link",409)
    validateReference(order,p)
    const state = await cutLuyStatus(p, localLookup)
    if (state !== "PENDING") await applyStatus(p, state)
    return
  }
  ensure(
    !p.merchant_id || p.merchant_id === env.ABA_MERCHANT_ID,
    "Payment merchant mismatch",
    409,
  )
  const status = verifiedStatus(
    await request("check-transaction-2", number),
    p,
    env.ABA_MERCHANT_ID,
  )
  if (status !== "PENDING") await applyStatus(p, status)
}
async function applyStatus(payment, status) {
  const changed = await tx(async (t) => {
    const [o] = await t(
      "select * from orders where id=$1 for update",
      payment.order_id,
    )
    const [p] = await t(
      "select * from payments where id=$1 for update",
      payment.id,
    )
    validateReference(o, p)
    if (
      p.provider === "CUTLUY" &&
      status === "PAID" &&
      ((!p.completed_event_at && !localLookup) || !payment.approved_at ||
        p.transaction_id !== payment.transaction_id || p.order_id !== payment.order_id ||
        !p.external_id || p.external_id !== payment.external_id ||
        p.currency !== payment.currency || Number(p.amount) !== Number(payment.amount))
    )
      return
    if ((p.completed_event_at || p.approved_at) && retryable.includes(status))
      return
    if (
      p.status === status ||
      p.status === "REFUNDED" ||
      o.payment_status === "REFUNDED"
    )
      return
    if (status !== "REFUNDED" && o.payment_status === "PAID") return
    // Stale non-payment responses must never cancel a newer session.
    if (!p.current_attempt && status !== "PAID") return
    if (
      retryable.includes(status) &&
      (p.status !== "PENDING" || o.payment_status !== "PENDING")
    )
      return
    if (!p.current_attempt) {
      await t(
        "update payments set current_attempt=false,qr=null where order_id=$1 and current_attempt",
        o.id,
      )
    }
    if (localLookup && p.provider === "CUTLUY" && status === "PAID")
      await t("update payments set local_lookup_at=now() where id=$1", p.id)
    await t(
      "update payments set current_attempt=true,status=$1,error_message=case when $1='FAILED' then 'Payment failed at provider' else null end,verified_at=case when $1='PAID' then now() else verified_at end,approved_at=coalesce($3,approved_at),qr=null where id=$2",
      status,
      p.id,
      status === "PAID" ? payment.approved_at || null : null,
    )
    await t(
      "update orders set payment_status=$1,order_status=$2,updated_at=now() where id=$3",
      status,
      retryable.includes(status) ? "CANCELLED" : status,
      o.id,
    )
    if (status === "PAID")
      for (const chat of chats)
        await t(
          "insert into telegram_notifications(order_id,chat_id) values($1,$2) on conflict do nothing",
          o.id,
          chat,
        )
    return true
  })
  if (changed) {
    if (status === "PAID") console.info("[PAYMENT] Payment verified")
    console.info("[DATABASE] Order updated", status)
  }
}
export function closedByPayway(response, p, merchant) {
  const s = response?.status
  return Boolean(
    merchant &&
    s?.code === "00" &&
    s.tran_id === p.transaction_id &&
    [response.tran_id, response.data?.tran_id].every(
      (id) => id === undefined || id === p.transaction_id,
    ) &&
    [
      p.merchant_id,
      s.merchant_id,
      response.merchant_id,
      response.data?.merchant_id,
    ].every((m) => m == null || m === merchant) &&
    (!response.data?.payment_status ||
      ["CLOSED", "CANCELLED", "CANCELED"].includes(
        response.data.payment_status,
      )),
  )
}
export async function applyCloseResponse(payment, response) {
  if (!closedByPayway(response, payment, env.ABA_MERCHANT_ID)) return false
  await applyStatus(payment, "CANCELLED")
  return true
}
export async function cancelPayment(guest, id, expected) {
  const payment = await tx(async (t) => {
    const { p } = await lockCurrent(t, guest, id)
    ensure(
      p.transaction_id === expected,
      "Payment session changed. Check the current order.",
      409,
    )
    if (
      p.provider !== "ABA PAYWAY" ||
      p.status !== "PENDING" ||
      !p.requested_at ||
      !abaEnabled
    )
      return null
    const [row] = await t(
      "update payments set cancel_requested_at=now() where id=$1 and (cancel_requested_at is null or cancel_requested_at<now()-interval '15 seconds') returning *",
      p.id,
    )
    return row
  })
  if (!payment) return
  const response = await request(
    "close-transaction",
    payment.transaction_id,
  ).catch(() => null)
  if (!(await applyCloseResponse(payment, response))) {
    // A decline, timeout or ambiguous response can also mean the buyer just paid.
    await reconcile(payment.transaction_id, true).catch((e) => {
      if (e.http !== 502) throw e
    })
  }
}
export async function callback(req, res) {
  ensure(
    abaEnabled &&
      req.body &&
      typeof req.body === "object" &&
      !Array.isArray(req.body) &&
      secure(
        req.get("x-payway-hmac-sha512"),
        callbackSignature(req.body, env.ABA_CALLBACK_SECRET || env.ABA_API_KEY),
      ),
    "Unauthorized",
    401,
  )
  ensure(
    /^RBX\d+(?:R\d+)?$/.test(req.body.tran_id) &&
      (req.body.merchant_id === undefined ||
        req.body.merchant_id === env.ABA_MERCHANT_ID),
  )
  const [payment] = await q(
    "select amount, merchant_id, requested_at, status from payments where provider='ABA PAYWAY' and transaction_id=$1",
    req.body.tran_id,
  )
  ensure(
    payment?.requested_at &&
      (!payment.merchant_id || payment.merchant_id === env.ABA_MERCHANT_ID),
    "Unknown payment",
    404,
  )
  ensure(
    req.body.amount === undefined ||
      (/^\d+(\.\d{1,2})?$/.test(String(req.body.amount)) &&
        Number(req.body.amount) === Number(payment.amount)),
    "Callback amount mismatch",
  )
  ensure(req.body.currency === undefined || req.body.currency === "USD", "Callback currency mismatch")
  // A later PayWay callback may report a refund. The transaction guard deduplicates paid events.
  if (payment.status !== "REFUNDED") await reconcile(req.body.tran_id, true)
  res.sendStatus(200)
}
