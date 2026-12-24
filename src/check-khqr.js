import { storefrontOrigin } from "./storefront.js"
import { cutLuyEndpoint } from "./payments/webhook-url.js"
import "dotenv/config"
import { createHmac, randomBytes } from "node:crypto"
import { existsSync } from "node:fs"
const env = process.env
if (!env.JWT_SECRET) env.JWT_SECRET = env.ADMIN_SESSION_SECRET || ""
if (
  env.NODE_ENV === "development" &&
  !env.DATABASE_URL &&
  env.CUTLUY_LOCAL_QR === "true" &&
  env.CUTLUY_API_KEY
) {
  console.log(
    "Local QR testing enabled. The following readiness checks are for production checkout.",
  )
}
const invalid = []
function requireSetting(name, valid = (value) => Boolean(value.trim())) {
  if (!valid(env[name] || "")) invalid.push(name)
}
function httpsOrigin(value) {
  try {
    const url = new URL(value)
    return url.protocol === "https:" && url.origin === value
  } catch {
    return false
  }
}
for (const name of [
  "CUTLUY_API_KEY",
  "CUTLUY_WEBHOOK_SECRET",
  "SUPABASE_SERVICE_ROLE_KEY",
  "SUPABASE_ANON_KEY",
  "TELEGRAM_BOT_TOKEN",
])
  requireSetting(name)
requireSetting("PAYMENT_PROVIDER", (x) => x.toLowerCase() === "cutluy")
requireSetting("CUTLUY_API_URL", (x) => x === "https://cutluy.com")
requireSetting("DATABASE_URL", (x) => /^postgres(ql)?:\/\//.test(x))
requireSetting("JWT_SECRET", (x) => x.length >= 32)
if (env.CUTLUY_WEBHOOK_MODE !== "supabase" && !cutLuyEndpoint(env)) invalid.push("PUBLIC_API_URL")
requireSetting("SUPABASE_URL", httpsOrigin)
requireSetting(
  "FRONTEND_URL",
  (x) =>
    !x.trim() || Boolean(storefrontOrigin(x)) ||
    (env.NODE_ENV !== "production" &&
      /^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(x)),
)
requireSetting("TELEGRAM_GROUP_ID", (x) => /^-[1-9]\d*$/.test(x))
if (env.TELEGRAM_ADMIN_IDS?.trim())
  requireSetting("TELEGRAM_ADMIN_IDS", (x) => /^[1-9]\d*(\s*,\s*[1-9]\d*)*$/.test(x))
requireSetting("TELEGRAM_WEBHOOK_SECRET", (x) => /^[\w-]{32,256}$/.test(x))
if (!existsSync(".env"))
  console.log("No .env file. Checking the process environment.")
if (invalid.length) {
  console.error("Missing or invalid settings:", invalid.join(", "))
  process.exitCode = 1
}
if (
  !invalid.some((k) =>
    [
      "DATABASE_URL",
      "JWT_SECRET",
      "SUPABASE_URL",
      "SUPABASE_SERVICE_ROLE_KEY",
    ].includes(k),
  )
) {
  let close
  try {
    const db = await import("./db.js")
    close = db.close
    if (!(await db.khqrSchemaReady())) throw Error()
    const [guards] = await db.q(`select count(*)=2 as ready from pg_trigger
      where tgenabled in ('O','A') and
        ((tgrelid='public.payments'::regclass and tgname='payment_evidence')
         or (tgrelid='public.orders'::regclass and tgname='order_evidence'))`)
    if (!guards.ready) throw Error()
    if (env.CUTLUY_WEBHOOK_MODE === "supabase") {
      const [rpc] = await db.q(`select has_function_privilege('service_role',oid,'execute')
        and not has_function_privilege('anon',oid,'execute')
        and not has_function_privilege('authenticated',oid,'execute') as ready
        from pg_proc where oid=to_regprocedure('public.receive_cutluy_event(text,text,text,numeric,text)')`)
      if (!rpc?.ready) throw Error()
    }
    console.log("Database payment columns, RLS and verification triggers are present.")
  } catch {
    console.error(
      "Check the database connection, migrations through 010 and RLS.",
    )
    process.exitCode = 1
  } finally {
    if (close) await close()
  }
}
if (
  !invalid.includes("CUTLUY_API_KEY") &&
  !invalid.includes("CUTLUY_API_URL")
) {
  try {
    const response = await fetch("https://cutluy.com/v1/usage", {
      headers: { Authorization: "Bearer " + env.CUTLUY_API_KEY },
      redirect: "error",
      signal: AbortSignal.timeout(10000),
    })
    if (!response.ok) throw Error()
    const usage = await response.json()
    if (usage.remaining != null && Number(usage.remaining) <= 0) throw Error()
    console.log("CutLuy usage check passed. No payment created.")
  } catch {
    console.error("Check CutLuy connectivity, API key and quota.")
    process.exitCode = 1
  }
}
const endpoint = cutLuyEndpoint(env)
if (endpoint && !invalid.includes("PUBLIC_API_URL")) {
  console.log("Register webhook", endpoint)
  if (!invalid.includes("CUTLUY_WEBHOOK_SECRET")) {
    const nonce = randomBytes(16).toString("hex")
    const body = JSON.stringify({ type: "store.connection_check", nonce })
    const t = Math.floor(Date.now() / 1000)
    const mac = createHmac("sha256", env.CUTLUY_WEBHOOK_SECRET)
      .update(t + "." + body)
      .digest("hex")
    try {
      const response = await fetch(endpoint, {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(15000),
        headers: {
          "Content-Type": "application/json",
          "X-CutLuy-Signature": "t=" + t + ",v1=" + mac,
        },
        body,
      })
      if (!response.ok || (await response.json()).nonce !== nonce) throw Error()
      console.log(
        "Signed connection check reached the API. Verify the subscription in CutLuy separately.",
      )
    } catch {
      console.error(
        "Signed webhook probe failed. Check public URL, deployed API version and matching signing secrets.",
      )
      process.exitCode = 1
    }
  }
  console.log(
    "Verify webhook delivery, USD currency and Telegram destinations separately.",
  )
}
if (env.AUTHORIZED_SALES !== "true") {
  console.log("Live sales disabled (AUTHORIZED_SALES).")
  process.exitCode = 1
}
