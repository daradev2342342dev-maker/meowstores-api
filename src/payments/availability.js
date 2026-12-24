import { env, q, log, local, ensure } from "../db.js"
import { providerName, khqrMissing, enabled } from "./aba.js"
import { controls, paused } from "./controls.js"
import { providerProbe } from "./probe.js"

const messages = {
  PACKAGE_CHANGED: "This package changed. Refresh the page to review the new price.",
  READY: "Payments are available.",
  STORE_CLOSED: "The store is closed. Please check back later.",
  CHECKOUT_DISABLED: "Checkout is paused by the store.",
  CUTLUY_DISABLED: "The store has paused KHQR checkout.",
  MAINTENANCE: "Payment maintenance is in progress. Try again later.",
  SETTINGS_MISSING: "Store payment settings are incomplete.",
  NO_PRODUCTS: "No active Robux packages are currently available.",
  PRODUCT_UNAVAILABLE:
    "This package is unavailable. Please select another package.",
  INVALID_AMOUNT: "This package needs a valid price of at least $0.01.",
  UNSUPPORTED_CURRENCY: "This store accepts USD payments only.",
  DATABASE_UNAVAILABLE: "The store cannot reach order storage. Please retry.",
  SETUP_REQUIRED:
    "Payment setup is incomplete. The store must finish setup before accepting payments.",
  WEBHOOK_REQUIRED:
    "The store has not finished setting up payment confirmation.",
  SALES_PAUSED: "The store has not opened live sales yet.",
  MISSING_KEY: "The store has not connected its KHQR account.",
  INVALID_KEY: "The store needs to reconnect its KHQR account.",
  PAYMENT_LINK_NOT_FOUND: "The store needs to set up its KHQR payment link.",
  PAYMENT_LINK_DISABLED: "The store’s KHQR payment link is disabled.",
  MERCHANT_INACTIVE: "The payment account is awaiting activation.",
  QUOTA_EXCEEDED: "The store has reached its payment limit.",
  RATE_LIMITED: "Too many payment requests. Please wait a minute.",
  PROVIDER_UNAVAILABLE:
    "The payment provider is temporarily unavailable. Please retry.",
  PROVIDER_TIMEOUT: "The payment provider timed out. Please retry.",
  NETWORK_ERROR:
    "The store could not connect to the payment provider. Please retry.",
}
const provider = providerName === "CUTLUY" ? "cutluy" : "aba"
export function outcome(code = "READY") {
  return {
    available: code === "READY",
    provider,
    status: code.toLowerCase(),
    code,
    message: messages[code],
  }
}
export function legacyState(data) {
  return ["READY", "STORE_CLOSED", "SALES_PAUSED"].includes(data.code)
    ? data.code
    : "SETUP_REQUIRED"
}
export async function catalogState(id) {
  const [r] = await q(
    `select count(*)::int as active,
 max(round(price*(100-discount)/100,2)) as total,
 max(robux_amount) as quantity,
 count(*) filter(where currency='USD')::int as usd,
 count(*) filter(where currency='USD' and round(price*(100-discount)/100,2)>=0.01 and robux_amount>0)::int as available
 from products where is_active and ($1::uuid is null or id=$1)`,
    id || null,
  )
  return r
}
export function catalogError(stats, id) {
  if (!stats.active) return id ? "PRODUCT_UNAVAILABLE" : "NO_PRODUCTS"
  if (!stats.usd) return "UNSUPPORTED_CURRENCY"
  if (!stats.available) return "INVALID_AMOUNT"
}
const errors = {
  unauthorized: "INVALID_KEY",
  quota_exceeded: "QUOTA_EXCEEDED",
  invalid_amount: "INVALID_AMOUNT",
  amount_too_low: "INVALID_AMOUNT",
  amount_too_high: "INVALID_AMOUNT",
  payment_link_not_found: "PAYMENT_LINK_NOT_FOUND",
  payment_link_disabled: "PAYMENT_LINK_DISABLED",
  merchant_not_activated: "MERCHANT_INACTIVE",
  merchant_inactive: "MERCHANT_INACTIVE",
  unsupported_currency: "UNSUPPORTED_CURRENCY",
  rate_limited: "RATE_LIMITED",
  payment_provider_error: "PROVIDER_UNAVAILABLE",
  timeout: "PROVIDER_TIMEOUT",
  network_error: "NETWORK_ERROR",
}
let recent
export async function paymentFailure(error, source) {
  const code =
    source === "orders"
      ? "ORDER_WRITE_FAILED"
      : Object.hasOwn(errors, error.code)
        ? errors[error.code]
        : "PAYMENT_CREATION_FAILED"
  if (
    [
      "PAYMENT_LINK_DISABLED",
      "PAYMENT_LINK_NOT_FOUND",
      "MERCHANT_INACTIVE",
      "QUOTA_EXCEEDED",
      "INVALID_KEY",
      "UNSUPPORTED_CURRENCY",
    ].includes(code)
  )
    recent = { code, until: Date.now() + 60000 }
  try {
    await log(q, null, "Payment error", { code, source })
  } catch {
    console.warn("[PAYMENT] Could not save diagnostic", code)
  }
}
export function clearFailure() {
  recent = null
}
export async function prerequisites(stats, id, force = false) {
  const bad = catalogError(stats, id)
  if (bad) return bad
  const salesPaused = !enabled && provider === "cutluy" && khqrMissing.length === 1 && khqrMissing.includes("AUTHORIZED_SALES")
  if (!enabled && !salesPaused) {
    if (provider === "cutluy") {
      if (khqrMissing.includes("CUTLUY_API_KEY")) return "MISSING_KEY"
      if (khqrMissing.includes("CUTLUY_WEBHOOK_SECRET"))
        return "WEBHOOK_REQUIRED"
    }
    return "SETUP_REQUIRED"
  }
  if (provider === "cutluy") {
    if (recent && recent.until > Date.now()) return recent.code
    const probe = await providerProbe(force)
    if (probe.status !== "CONFIGURED")
      return probe.code || "PROVIDER_UNAVAILABLE"
    // The activation helper requires SALES_PAUSED only after a valid provider check.
    if (salesPaused) return "SALES_PAUSED"
  }
}
export async function availability(id, settings, expected) {
  try {
    const stopped = paused(settings || (await controls()), providerName)
    if (stopped) return outcome(stopped)
    const stats = await catalogState(id)
    if (id && expected && stats.active &&
        (Number(stats.total) !== expected.total || Number(stats.quantity) !== expected.quantity))
      return outcome("PACKAGE_CHANGED")
    return outcome(await prerequisites(stats, id))
  } catch {
    return outcome("DATABASE_UNAVAILABLE")
  }
}
export async function requireCheckout(req, res, next) {
  const data = await availability()
  if (
    data.available ||
    (local &&
      env.NODE_ENV === "test" &&
      provider === "aba" &&
      data.code === "SETUP_REQUIRED")
  )
    return next()
  return res
    .status(503)
    .json({
      code: "CHECKOUT_UNAVAILABLE",
      reason: data.code,
      checkoutState: legacyState(data),
      error: data.message,
    })
}
export async function paymentReport() {
  try {
    const s = await controls()
    const {active, usd, available} = await catalogState()
    const stats = {active, usd, available}
    const state = outcome(
      paused(s, providerName) || (await prerequisites(stats)),
    )
    const [audit] = await q(`select
    (select max(requested_at) from payments where provider='CUTLUY' and external_id is not null and checkout_url is not null) as last_session,
    (select max(p.verified_at) from payments p join orders o on o.id=p.order_id
     where p.status='PAID' and o.payment_status='PAID' and p.current_attempt and p.amount=o.total_price
       and (p.provider='ABA PAYWAY' or (p.provider='CUTLUY' and p.approved_at is not null and
           (p.completed_event_at is not null ${local ? "or p.local_lookup_at is not null" : ""})))) as last_paid,
    (select json_build_object('at',at,'code',code) from (
       select created_at as at,details->>'code' as code from admin_logs where action='Payment error'
       union all select updated_at as at,'PAYMENT_FAILED' as code from payments where status='FAILED'
     ) errors order by at desc limit 1) as last_error`)
    return { ...state, settings: s, products: stats, ...audit }
  } catch {
    return outcome("DATABASE_UNAVAILABLE")
  }
}
export async function allowActivation(data, old, health) {
  if (
    data.setting_value === old ||
    ![
      "store",
      "checkout_enabled",
      "cutluy_enabled",
      "payment_maintenance",
    ].includes(data.setting_key)
  )
    return
  const activating =
    data.setting_key === "payment_maintenance"
      ? data.setting_value === "false"
      : ["true", "open"].includes(data.setting_value)
  if (!activating) return
  ensure(
    data.setting_key !== "cutluy_enabled" || provider === "cutluy",
    "Select CutLuy as the provider before enabling it.",
    409,
  )
  const code = await prerequisites(await catalogState(), null, true)
  ensure(!code, messages[code] || "Check payment settings", 409)
  if (!local) {
    const checks = await health(true)
    ensure(
      checks.database.status === "HEALTHY" &&
        checks.supabase.status === "CONNECTED",
      "Restore Supabase access before enabling payments.",
      409,
    )
    ensure(
      checks.telegram.status === "CONNECTED",
      "Restore Telegram connectivity before enabling payments.",
      409,
    )
  }
}
