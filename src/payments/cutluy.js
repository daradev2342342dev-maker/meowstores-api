import { createHmac, timingSafeEqual } from "node:crypto"
import { renderSVG } from "uqr"
import { env, ensure, q } from "../db.js"

const origin = (env.CUTLUY_API_URL || "https://cutluy.com").replace(/\/$/, "")
ensure(origin === "https://cutluy.com", "Invalid CutLuy API origin")
const validId = (id) =>
  typeof id === "string" && /^[A-Za-z0-9_-]{1,160}$/.test(id)
export function signed(raw, header, secret, now = Date.now()) {
  if (!secret || !Buffer.isBuffer(raw) || !header) return false
  const { t, v1 } = Object.fromEntries(
    header.split(",").map((x) => x.trim().split("=")),
  )
  if (
    !/^\d{10}$/.test(t || "") ||
    !/^[a-f0-9]{64}$/i.test(v1 || "") ||
    Math.abs(now / 1000 - Number(t)) >= 300
  )
    return false
  const expected = createHmac("sha256", secret)
    .update(t + ".")
    .update(raw)
    .digest()
  return timingSafeEqual(Buffer.from(v1, "hex"), expected)
}
export function validateCutLuy(data, p) {
  ensure(
    data &&
      validId(data.id) &&
      (!p.external_id || p.external_id === data.id) &&
      data.reference_id === p.transaction_id &&
      data.currency === (p.currency || "USD") &&
      data.currency === "USD" &&
      /^\d+(\.\d{1,2})?$/.test(String(data.amount)) &&
      Number(p.amount) > 0 &&
      Number(p.amount) === Number(data.amount) &&
      ["pending", "scanned", "paid", "expired", "failed"].includes(data.status),
    "CutLuy payment details do not match this order.",
    502,
  )
  return data.status
}
const messages = new Map([
  ["merchant_inactive","The payment account is awaiting activation."],
  ["merchant_not_activated","The payment account is awaiting activation."],
  ["unsupported_currency","The payment link must accept USD."],
  ["unauthorized", "CutLuy rejected the store API key. Contact support."],
  [
    "quota_exceeded",
    "The store has reached its CutLuy transaction quota. Contact support.",
  ],
  [
    "invalid_amount",
    "CutLuy rejected the payment amount. Check the package price.",
  ],
  ["amount_too_low", "This package is below the CutLuy payment minimum."],
  ["amount_too_high", "This package exceeds the CutLuy payment limit."],
  [
    "payment_link_not_found",
    "The store has no CutLuy payment link. Contact support.",
  ],
  [
    "payment_link_disabled",
    "The store's CutLuy payment link is disabled. Contact support.",
  ],
  [
    "payment_not_found",
    "CutLuy could not find this payment. Check your receipt.",
  ],
  ["rate_limited", "CutLuy is busy. Wait a moment before trying again."],
  [
    "payment_provider_error",
    "CutLuy could not reach the payment provider. Check your receipt and try again.",
  ],
  ["invalid_request", "CutLuy rejected the payment request. Contact support."],
])
export function providerError(status, code) {
  const known = messages.has(code)
    ? code
    : {
        400: "invalid_request",
        401: "unauthorized",
        402: "quota_exceeded",
        404: "payment_link_not_found",
        429: "rate_limited",
        502: "payment_provider_error",
      }[status] || "payment_provider_error"
  return Object.assign(Error(messages.get(known)), {
    http: [400, 401, 402, 404, 429, 502].includes(status) ? status : 502,
    code: known,
  })
}
async function call(path, options = {}) {
  ensure(env.CUTLUY_API_KEY, "CutLuy is not configured.", 503)
  let response
  try {
    response = await fetch(origin + "/v1/payments" + path, {
      ...options,
      headers: {
        Authorization: "Bearer " + env.CUTLUY_API_KEY.trim(),
        "Content-Type": "application/json",
      },
      redirect: "error",
      signal: AbortSignal.timeout(9500),
    })
  } catch (error) {
    const timeout=error.name==="TimeoutError"
    throw Object.assign(Error(timeout?"The payment request timed out. Retry the same order.":"Could not connect to CutLuy. Retry the same order."),{http:timeout?504:502,code:timeout?"timeout":"network_error"})
  }
  const data = await response.json().catch(() => null)
  if (!response.ok) {
    const error = providerError(response.status, data?.error)
    console.warn("CutLuy", options.method || "GET", response.status, error.code)
    throw error
  }
  ensure(
    data && typeof data === "object" && !Array.isArray(data),
    "CutLuy returned an unreadable payment response.",
    502,
  )
  if (options.method === "POST") {
    // Only report field presence. Never log credentials, references, QR or customer data.
    const missing = [
      "id",
      "status",
      "amount",
      "currency",
      "reference_id",
      "checkout_url",
      "expires_at",
      ...(data.status === "pending" ? ["qr_string"] : []),
    ].filter((k) => data[k] == null || String(data[k]).trim() === "")
    console.info("CutLuy create", response.status, { missing })
    ensure(
      !missing.includes("qr_string"),
      "CutLuy did not return a QR code. Retry this order or contact support.",
      502,
    )
    ensure(
      !missing.length,
      "CutLuy returned incomplete payment details. Retry this order.",
      502,
    )
  }
  return data
}
export async function createCutLuy(t, p, username) {
  if (p.external_id) return
  ensure(p.currency==="USD" && Number(p.amount)>=0.01 && /^RBX\d+(?:R\d+)?$/.test(p.transaction_id),"Invalid order reference, price or currency.",409)
  console.info("[PAYMENT] Creating CutLuy payment")
  const data = await call("", {
    method: "POST",
    body: JSON.stringify({
      amount: Number(p.amount),
      reference_id: p.transaction_id,
      idempotency_key: p.id,
      metadata: { website: "Meow Store", roblox_username: username },
    }),
  })
  if(data.currency!=="USD")throw providerError(400,"unsupported_currency")
  const status = validateCutLuy(data, p)
  const checkout = origin + "/pay/" + data.id
  ensure(
    data.checkout_url === checkout &&
      Number.isFinite(Date.parse(data.expires_at)),
    "Invalid CutLuy checkout.",
    502,
  )
  if (status === "pending")
    ensure(
      typeof data.qr_string === "string" &&
        data.qr_string.trim().length > 0 &&
        data.qr_string.length <= 2048,
      "Missing CutLuy QR.",
      502,
    )
  if (status === "pending") console.info("[KHQR] QR string received")
  const [saved] = await t(
    "update payments set external_id=$1,checkout_url=$2,qr=$3,requested_at=now(),expires_at=$4,scanned_at=case when $5 then now() end where id=$6 returning id",
    data.id,
    checkout,
    status === "pending" ? data.qr_string : null,
    data.expires_at,
    status === "scanned",
    p.id,
  )
  ensure(saved?.id === p.id, "Could not save the payment session. Retry this order.", 503)
}
export async function cutLuyStatus(p, localLookup = false) {
  ensure(validId(p.external_id), "Missing CutLuy payment reference.", 409)
  const data = await call("/" + p.external_id)
  const status = validateCutLuy(data, p)
  if (status === "paid") {
    ensure(
      typeof data.approved_at === "string" && Number.isFinite(Date.parse(data.approved_at)),
      "Missing CutLuy approval time",
      502,
    )
  }
  const [recorded] = await q(
    `update payments set provider_checked_at=now(),provider_status=$1
      where id=$2 and external_id=$3 and transaction_id=$4 and order_id=$5 and amount=$6 and currency='USD'
      and checked_at is not distinct from $7::timestamptz
      returning id`,
    status.toUpperCase(),p.id,p.external_id,p.transaction_id,p.order_id,p.amount,p.check_stamp,
  )
  if (!recorded) return "PENDING"
  p.provider_status = status.toUpperCase()
  if (status === "paid") {
    if (p.completed_event_at || localLookup) {
      p.approved_at = data.approved_at
      return "PAID"
    }
    await q(
      "update payments set approved_at=$1,qr=null where id=$2 and status='PENDING' and approved_at is null",
      data.approved_at,
      p.id,
    )
    return "PENDING"
  }
  if (status === "scanned")
    await q(
      "update payments set scanned_at=coalesce(scanned_at,now()),qr=null where id=$1 and status='PENDING'",
      p.id,
    )
  return status === "scanned" || p.approved_at || p.completed_event_at
    ? "PENDING"
    : status.toUpperCase()
}
export async function cutLuyCard(id) {
  const [p] = await q(
    "select qr,external_id,checkout_url,expires_at,scanned_at,status,approved_at,completed_event_at from payments where id=$1",
    id,
  )
  if (
    p.status !== "PENDING" ||
    p.scanned_at ||
    p.approved_at ||
    p.completed_event_at ||
    Date.parse(p.expires_at) <= Date.now()
  )
    return {}
  let qr = null,
    qr_error
  try {
    if (!p.qr?.trim()) throw Error()
    const svg = renderSVG(p.qr, { ecc: "H", border: 4 })
    if (!svg.includes("<svg") || !svg.includes("</svg>")) throw Error()
    qr = "data:image/svg+xml;base64," + Buffer.from(svg).toString("base64")
  } catch {
    console.warn("CutLuy QR rendering failed", { hasPayload: Boolean(p.qr) })
    qr_error = "Could not render this QR. Please retry."
  }
  return {
    qr,
    qr_error,
    checkout_url: p.checkout_url,
    external_id: p.external_id,
    expires_at: p.expires_at,
  }
}
// Admin diagnostics only. A valid signature alone never authorizes a sale or fulfillment.
export let lastSignedEventAt = null
export function cutLuyWebhook(reconcile) {
  return async (req, res) => {
    console.info("[WEBHOOK] Callback received")
    ensure(
      signed(
        req.body,
        req.get("X-CutLuy-Signature"),
        env.CUTLUY_WEBHOOK_SECRET,
      ),
      "Invalid signature",
      401,
    )
    console.info("[WEBHOOK] Signature verified")
    let event
    try {
      event = JSON.parse(req.body.toString("utf8"))
    } catch {
      ensure(false, "Invalid event")
    }
    // Signed setup probe. It carries no payment and never touches the ledger.
    if (
      event?.type === "store.connection_check" &&
      /^[a-f0-9]{32}$/.test(event.nonce)
    ) {
      return res.json({ nonce: event.nonce })
    }
    const events = {
      "payment.completed": "paid",
      "payment.expired": "expired",
      "payment.failed": "failed",
      "payment.scanned": "scanned",
    }
    const data = event?.data?.payment
    ensure(
      Object.hasOwn(events, event?.type) &&
        events[event.type] === data?.status &&
        validId(data.id),
      "Invalid payment event",
    )
    lastSignedEventAt = new Date().toISOString()
    console.info("CutLuy event signature verified", event.type)
    const [p] = await q(
      `select p.* from payments p join orders o on o.id=p.order_id
        where p.provider='CUTLUY' and p.external_id=$1 and p.amount=o.total_price
          and p.requested_at is not null and p.transaction_id=o.order_number ||
          case when p.attempt=1 then '' else 'R' || p.attempt::text end`,
      data.id,
    )
    ensure(p, "Unknown CutLuy payment", 404)
    validateCutLuy(data, p)
    await q("insert into cutluy_events(payment_id,event_type) values($1,$2) on conflict do nothing",p.id,event.type)
    // Persist authenticated completion evidence so a transient lookup failure can be retried.
    if (
      data.status === "paid" &&
      !p.completed_event_at &&
      p.status !== "REFUNDED"
    ) {
      await q(
        "update payments set completed_event_at=now(),qr=null where id=$1 and completed_event_at is null and status <> 'REFUNDED'",
        p.id,
      )
    }
    if (
      p.status === "PENDING" ||
      (data.status === "paid" && p.status !== "PAID")
    )
      await reconcile(p.transaction_id, true)
    if (data.status !== "scanned") {
      const [latest] = await q("select status from payments where id=$1", p.id)
      ensure(
        latest.status !== "PENDING" &&
          (data.status !== "paid" ||
            latest.status === "PAID" ||
            latest.status === "REFUNDED"),
        "Awaiting matching provider status",
        503,
      )
    }
    res.sendStatus(204)
  }
}
