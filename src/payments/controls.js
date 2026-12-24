import { ensure, q } from "../db.js"

export const keys = [
  "store",
  "checkout_enabled",
  "cutluy_enabled",
  "payment_maintenance",
]
export async function controls(read = q, lock = false) {
  const rows = await read(
    "select setting_key,setting_value from website_settings where setting_key in ('store','checkout_enabled','cutluy_enabled','payment_maintenance') order by setting_key" +
      (lock ? " for share" : ""),
  )
  return Object.fromEntries(rows.map((r) => [r.setting_key, r.setting_value]))
}
export function paused(s, provider) {
  if (
    !keys.every((key) =>
      key === "store"
        ? ["open", "closed"].includes(s[key])
        : ["true", "false"].includes(s[key]),
    )
  )
    return "SETTINGS_MISSING"
  if (s.store !== "open") return "STORE_CLOSED"
  if (s.payment_maintenance === "true") return "MAINTENANCE"
  if (s.checkout_enabled !== "true") return "CHECKOUT_DISABLED"
  if (provider === "CUTLUY" && s.cutluy_enabled !== "true")
    return "CUTLUY_DISABLED"
}
export async function lockControls(t, provider) {
  const code = paused(await controls(t, true), provider)
  ensure(!code, "Checkout settings changed. Check availability and retry.", 503)
}
