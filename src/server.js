import { storefrontOrigin, rootHandler } from "./storefront.js"
import { startHistorySync } from "./order-history.js"
import { readFileSync, watchFile } from "node:fs"
import { parse } from "dotenv"
import { cutLuyWebhook, cutLuyCard } from "./payments/cutluy.js"
import { checkUsername, limitLookup, recheck, username } from "./roblox.js"
import { createHash, createHmac, randomBytes } from "node:crypto"
import express from "express"
import helmet from "helmet"
import cors from "cors"
import { rateLimit } from "express-rate-limit"
import { z } from "zod"
import { q, tx, key, env, publicOrder, join, ensure, local } from "./db.js"
import { authRoutes, loginRequired } from "./auth.js"
import { admin } from "./routes/admin.js"
import {
  enabled,
  providerName,
  cutLuyEnabled,
  khqrMissing,
  localQr,
  reloadLocalTelegram,
  createCutLuySession,
  verifyCutLuy,
  abaEnabled,
  callback,
  createQR,
  reconcile,
  cancelPayment,
  retryPayment,
} from "./payments/aba.js"
import { worker, notificationWorker, webhook } from "./telegram/bot.js"
export const app = express()
if (env.NODE_ENV === "production") app.set("trust proxy", 1)
const devOrigins = [
  "http://127.0.0.1:5173",
  "http://localhost:5173",
  "http://127.0.0.1:5174",
  "http://localhost:5174",
  "http://127.0.0.1:4173",
  "http://localhost:4173",
]
const storefront = storefrontOrigin(env.FRONTEND_URL)
const origins = env.NODE_ENV === "development"
  ? [...devOrigins, env.FRONTEND_URL].filter(Boolean)
  : storefront ? [storefront] : []
if (env.NODE_ENV === "production") {
  const revision = /^[a-f0-9]{40}$/i.test(env.RENDER_GIT_COMMIT || "")
    ? env.RENDER_GIT_COMMIT.slice(0, 7) : "unknown"
  console.info("Meow Store API build", revision, storefront ? "storefront CORS enabled" : "same-origin only")
  if (!storefront && env.FRONTEND_URL?.trim())
    console.warn("Invalid FRONTEND_URL ignored. Cross-origin browser access disabled.")
}
app.use(helmet(), cors({ origin: origins.length ? origins : false }))
// A webhook-only HTTPS reverse proxy may forward the signed raw request.
// Every storefront and admin route stays behind the loopback restriction.
app.post(
  ["/api/webhooks/cutluy", "/api/payments/cutluy/webhook"],
  express.raw({ type: "application/json", limit: "64kb", inflate: false }),
  cutLuyWebhook(reconcile),
)
if (localQr)
  app.use((req, res, next) => {
    if (
      !["localhost", "127.0.0.1"].includes(req.hostname) ||
      (req.get("Origin") && !devOrigins.includes(req.get("Origin"))) ||
      req.get("x-forwarded-for")
    )
      return res.sendStatus(403)
    next()
  })
app.use(
  express.json({ limit: "32kb" }),
  express.urlencoded({ extended: false, limit: "32kb" }),
)
const home = storefront || (env.NODE_ENV === "development" && devOrigins.includes(env.FRONTEND_URL)
  ? env.FRONTEND_URL : null)
app.get("/", rootHandler(home))
const router = express.Router()
app.use("/api", router)
router.use((req, res, next) => {
  res.set("Cache-Control", "no-store")
  next()
})
router.get("/", rootHandler(null))
router.get("/health", async (req, res) => {
  await q("select id from products limit 1")
  res.json({ ready: true })
})
router.post("/payments/aba/callback", callback)
router.post("/telegram/webhook", webhook)
router.use(rateLimit({ windowMs: 60000, limit: 150 }))
// The API root is read-only. Existing orders stay behind the guest access checks.
function availability(store) {
  // Keep detailed configuration and credential names inside the staff dashboard.
  if (store !== "open") return "STORE_CLOSED"
  if (enabled) return "READY"
  if (providerName === "CUTLUY" && khqrMissing.length === 1 && khqrMissing[0] === "AUTHORIZED_SALES")
    return "SALES_PAUSED"
  return "SETUP_REQUIRED"
}
async function paymentEntry(req, res) {
  res.set("Cache-Control", "no-store")
  const id = z.uuid().optional().parse(req.query.id)
  if (!req.baseUrl && home && new URL(home).host !== req.get("host")?.toLowerCase()) {
    const target = new URL(id ? "/payment" : "/products", home)
    if (id) target.searchParams.set("id", id)
    return res.redirect(302, target.href)
  }
  if (id) return res.redirect(307, "/api/payments/" + id + "/status")
  const [store] = await q("select setting_value from website_settings where setting_key='store'")
  res.json({
    paymentProvider: providerName,
    checkout: enabled && store?.setting_value === "open",
    checkoutState: availability(store?.setting_value),
    products: "/api/products",
  })
}
app.get("/payment", paymentEntry)
router.get("/payment", paymentEntry)
// Browser navigation goes to the existing storefront. API clients get the login contract.
const adminPage = home ? new URL("/admin", home).href : "/admin"
function loginInfo(req, res) {
  res.set("Cache-Control", "no-store")
  if (req.accepts(["json", "html"]) === "html" &&
      (req.baseUrl || (home && new URL(home).host !== req.get("host")?.toLowerCase())))
    return res.redirect(302, adminPage)
  res.json({
    role: "admin",
    method: "POST",
    endpoint: "/api/login",
    fields: ["email", "password"],
    storefrontPath: "/admin",
    ...(home ? { loginPage: adminPage } : {}),
  })
}
app.get(["/admin", "/admin/login"], loginInfo)
router.get("/login", loginInfo)
router.get("/admin", (req, res, next) => {
  if (req.accepts(["json", "html"]) === "html") return loginInfo(req, res)
  next()
}, loginRequired, (req, res) => res.json({ role: req.user.role }))
router.get("/supabase", async (req, res) => {
  if (local) return res.json({ database: "local", connected: false })
  try {
    await q("select id from products limit 1")
    res.json({ database: "supabase", connected: true })
  } catch {
    res.status(503).json({ database: "supabase", connected: false })
  }
})
authRoutes(router)
const catalog = "select *,round(price*(100-discount)/100,2) total from products"
router.get("/products", async (req, res) =>
  res.json(await q(catalog + " where is_active order by robux_amount")),
)
router.get("/products/:id", async (req, res) => {
  const [p] = await q(
    catalog + " where id=$1 and is_active",
    z.uuid().parse(req.params.id),
  )
  ensure(p, "Unknown package", 404)
  res.json(p)
})
router.get("/settings", async (req, res) => {
  const settings = Object.fromEntries(
    (await q("select * from website_settings")).map(x => [x.setting_key, x.setting_value]),
  )
  res.json({
    logo: "/meow-store.png",
    ...settings,
    checkout: enabled && settings.store === "open",
    checkoutState: availability(settings.store),
    localQr,
    paymentProvider: providerName,
    local,
    storage: !local,
  })
})
router.get("/reviews", async (req, res) =>
  res.json(
    await q(
      "select rating,comment from reviews join orders on order_id=orders.id where order_status='COMPLETED' order by reviews.created_at desc limit 6",
    ),
  ),
)
router.use("/admin", loginRequired, admin)
router.post(["/roblox/check-username", "/lookup"], limitLookup, checkUsername)
function issueCode() {
  return randomBytes(16).toString("hex").toUpperCase().match(/.{8}/g).join("-")
}
// A separate opaque credential lets this browser resume checkout without
// releasing a portable tracking code before a verified payment.
function checkoutCode(token) {
  ensure(
    typeof token === "string" && /^[a-f0-9]{64}$/.test(token),
    "Invalid checkout session",
    403,
  )
  return createHmac("sha256", key)
    .update("checkout-code-v1:" + token)
    .digest("hex")
    .slice(0, 32)
    .toUpperCase()
    .match(/.{8}/g)
    .join("-")
}
function digest(code) {
  const raw =
    typeof code === "string" ? code.replace(/[-\s]/g, "").toLowerCase() : ""
  ensure(
    /^[a-f0-9]{32}$/.test(raw),
    "Invalid receipt access code.",
    404,
  )
  return "order:" + createHash("sha256").update(raw).digest("hex")
}
// Old receipts and support tickets use a browser key. New orders use separate codes.
router.use(
  ["/orders/:id", "/payments", "/tickets", "/reviews"],
  (req, res, next) => {
    const token = req.get("x-checkout-token")
    const code = token ? checkoutCode(token) : req.get("x-order-code")
    if (code && !req.originalUrl.startsWith("/api/tickets"))
      req.guest = digest(code)
    else {
      const secret = req.get("x-guest-key")
      ensure(
        /^[0-9a-f]{64}$/.test(secret || ""),
        "Open the original checkout tab to access this order.",
        403,
      )
      req.guest = createHash("sha256").update(secret).digest("hex")
    }
    next()
  },
)
// Resolve a human-readable receipt number only with its matching private code.
router.post("/orders/track", rateLimit({windowMs:60000, limit:12}), async (req, res) => {
  const number = z.string().trim().toUpperCase().regex(/^RBX\d+$/).max(32).parse(req.body?.order_number)
  ensure(req.get("x-order-code") && !req.get("x-checkout-token"), "Private order code required.", 403)
  const [order] = await q(
    "select id from orders where order_number=$1 and access_code_hash=$2",
    number, req.guest,
  )
  ensure(order, "Order number and access code do not match.", 404)
  res.json({id:order.id})
})
router.post("/orders/:id/access-code", async (req, res) => {
  const id = z.uuid().parse(req.params.id)
  const order = await owned(req, id)
  const token = req.get("x-checkout-token")
  if (order.provider === "CUTLUY") {
    ensure(
      order.payment_status === "PAID" && order.verified_at,
      "Payment is not verified yet.",
      409,
    )
    if (token) return res.json({ access_code: checkoutCode(token) })
  }
  const code = issueCode()
  const [row] = await q(
    "update orders set guest_key=null,access_code_hash=$1 where id=$2 and guest_key=$3 returning id",
    digest(code),
    z.uuid().parse(req.params.id),
    req.guest,
  )
  ensure(row, "Order not found", 404)
  res.json({ access_code: code })
})
router.post("/orders", limitLookup, async (req, res) => {
  if (!enabled && !(local && providerName === "ABA PAYWAY")) {
    console.warn("[ORDER] Checkout blocked", availability("open"))
    return res.status(503).json({
      code: "CHECKOUT_UNAVAILABLE",
      checkoutState: availability("open"),
      error: "Payments are temporarily unavailable. No order was created.",
    })
  }
  const {
    product_id,
    total,
    roblox_id,
    verification,
    username: name,
  } = z
    .object({
      product_id: z.uuid(),
      total: z.number(),
      roblox_id: z.string(),
      verification: z.string().max(2048),
      username,
    })
    .parse(req.body)
  const requestKey = z.string().regex(/^[a-f0-9]{64}$/).optional().parse(req.get("Idempotency-Key"))
  const quantity = z.number().int().positive().optional().parse(req.body.quantity)
  const user = await recheck(name, roblox_id, verification)
  // A lost response can be retried without storing the guest's plaintext credential.
  const resumeToken = providerName !== "CUTLUY" ? null : requestKey
    ? createHmac("sha256", key).update("guest-order-v1:" + requestKey).digest("hex")
    : randomBytes(32).toString("hex")
  const code = resumeToken ? checkoutCode(resumeToken) : issueCode()
  console.info("[ORDER] Creating order")
  const order = await tx(async (t) => {
    const [s] = await t(
      "select * from website_settings where setting_key='store' for share",
    )
    ensure(s.setting_value === "open", "Store is closed")
    const [p] = await t(
      catalog + " where id=$1 and is_active for share",
      product_id,
    )
    ensure(
      p && total > 0 && Number(p.total) === total &&
        Number.isSafeInteger(Number(p.robux_amount)) && Number(p.robux_amount) > 0 &&
        (quantity === undefined || quantity === Number(p.robux_amount)),
      "Package changed. Refresh to confirm.",
      409,
    )
    const [o] = await t(
      "insert into orders(access_code_hash,roblox_username,roblox_id,product_id,robux_amount,total_price,roblox_display_name,roblox_avatar_url,roblox_verified,roblox_verified_at) values($1,$2,$3,$4,$5,$6,$7,$8,true,now()) on conflict (access_code_hash) do nothing returning id,order_number",
      digest(code),
      user.username,
      user.id,
      p.id,
      p.robux_amount,
      p.total,
      user.displayName,
      user.avatarUrl,
    )
    if (!o) {
      ensure(requestKey && resumeToken, "Retry checkout.", 409)
      const [existing] = await t(
        "select id,order_number from orders where access_code_hash=$1 and product_id=$2 and roblox_id=$3 and total_price=$4 and robux_amount=$5",
        digest(code), product_id, user.id, p.total, p.robux_amount,
      )
      ensure(existing, "Checkout details changed. Check your package and account.", 409)
      const [attempt] = await t("select id from payments where order_id=$1 and current_attempt", existing.id)
      ensure(attempt, "Saved order has no active payment. Contact support.", 409)
      return { ...existing, reused: true }
    }
    ensure(o.id && o.order_number, "Order reference was not generated.", 500)
    const [attempt] = await t(
      "insert into payments(order_id,transaction_id,amount,merchant_id,provider) values($1,$2,$3,$4,$5) returning id",
      o.id,
      o.order_number,
      p.total,
      providerName === "CUTLUY" ? null : env.ABA_MERCHANT_ID || null,
      providerName,
    )
    ensure(attempt?.id, "Payment attempt was not saved.", 500)
    return o
  })
  if (order.reused) console.info("[ORDER] Recovered existing checkout")
  else {
    console.info(local ? "[ORDER] Local insert successful" : "[ORDER] Supabase insert successful")
    console.info("[ORDER] Order ID generated")
  }
  res
    .status(201)
    .json(
      resumeToken
        ? { ...order, resume_token: resumeToken }
        : { ...order, access_code: code },
    )
})
const mine =
  "select " +
  publicOrder +
  join +
  "where coalesce(o.access_code_hash,o.guest_key)=$1"
async function owned(req, id = req.params.id, missingStatus = 404) {
  const [o] = await q(mine + " and o.id=$2", req.guest, z.uuid().parse(id))
  ensure(o, "Order not found", missingStatus)
  return {
    ...o,
    delivery_status: ["PAID","PENDING PAYMENT"].includes(o.order_status) ? "PENDING"
      : o.order_status === "REFUNDED" ? "CANCELLED" : o.order_status,
    payment_available: o.provider === "CUTLUY" ? cutLuyEnabled : true,
  }
}
router.get("/orders/:id", async (req, res) => res.json(await owned(req)))
router.post("/payments/aba/create", async (req, res) =>
  res.json({
    qr: await createQR(
      req.guest,
      z.uuid().parse(req.body.order_id),
      req.body.transaction_id,
    ),
  }),
)
const paymentAction = z.object({
  order_id: z.uuid(),
  transaction_id: z
    .string()
    .regex(/^RBX\d+(?:R\d+)?$/)
    .max(20),
})
const actionLimit = rateLimit({
  windowMs: 60000,
  limit: 15,
  message: { error: "Please wait a minute and check your order." },
})
router.post("/payments/cutluy/create", actionLimit, async (req, res) => {
  const { order_id, transaction_id } = paymentAction.parse(req.body)
  const session = await createCutLuySession(req.guest, order_id, transaction_id)
  const order = await owned(req, order_id)
  const active =
    order.transaction_id === transaction_id &&
    order.payment_status === "PENDING" &&
    !order.scanned_at &&
    !order.confirming &&
    session.external_id &&
    order.external_id === session.external_id
  res
    .set("Cache-Control", "private, no-store")
    .json(active ? { ...session, order } : { order })
})
router.post(
  ["/payments/retry", "/payments/aba/retry"],
  actionLimit,
  async (req, res) => {
    const { order_id, transaction_id } = paymentAction.parse(req.body)
    const order = await owned(req, order_id, 409)
    ensure(
      order.payment_available,
      "Payments are temporarily unavailable. Your order is saved.",
      503,
    )
    res.json({
      transaction_id: await retryPayment(req.guest, order_id, transaction_id),
    })
  },
)
router.post("/payments/aba/cancel", actionLimit, async (req, res) => {
  const { order_id, transaction_id } = paymentAction.parse(req.body)
  await cancelPayment(req.guest, order_id, transaction_id)
  res.json(await owned(req, order_id))
})
// Read the guest's existing attempt on reload. Never create a payment on a GET.
router.get("/payments/:id/session", async (req, res) => {
  let order = await owned(req)
  if (
    order.provider !== "CUTLUY" ||
    !order.payment_available ||
    order.payment_status !== "PENDING" ||
    !order.requested_at
  ) {
    return res.json({ order })
  }
  await reconcile(order.transaction_id)
  order = await owned(req)
  if (
    order.payment_status !== "PENDING" ||
    order.scanned_at ||
    order.confirming ||
    !order.external_id
  )
    return res.json({ order })
  const [attempt] = await q(
    "select id from payments where order_id=$1 and transaction_id=$2 and current_attempt and provider='CUTLUY' and status='PENDING'",
    order.id,
    order.transaction_id,
  )
  const card = attempt ? await cutLuyCard(attempt.id) : {}
  res.json(
    card.external_id === order.external_id ? { ...card, order } : { order },
  )
})
// Look up a specific provider attempt without exposing any other guest's order.
router.get("/payments/cutluy/status/:paymentId", async (req, res) => {
  const paymentId = z.string().regex(/^[A-Za-z0-9_-]{1,160}$/).parse(req.params.paymentId)
  async function readAttempt() {
    const [row] = await q(
      `select p.order_id,p.external_id as payment_id,p.transaction_id as reference_id,
        p.amount,p.currency,p.payment_status,p.verified_at,p.expires_at,p.current_attempt
        from payments p join orders o on o.id=p.order_id
        where p.provider='CUTLUY' and p.external_id=$1 and coalesce(o.access_code_hash,o.guest_key)=$2`,
      paymentId, req.guest,
    )
    ensure(row, "Payment not found", 404)
    return row
  }
  let row = await readAttempt()
  if (verifyCutLuy && row.current_attempt && ["PENDING","SCANNED"].includes(row.payment_status)) {
    await reconcile(row.reference_id)
    row = await readAttempt()
  }
  res.json({...row, status: row.payment_status})
})
router.get(["/payments/:id/status", "/orders/:id/status"], async (req, res) => {
  const o = await owned(req)
  if (
    (o.provider === "CUTLUY" ? verifyCutLuy : abaEnabled) &&
    o.requested_at &&
    o.payment_status === "PENDING"
  )
    await reconcile(o.transaction_id)
  const current = await owned(req)
  if (req.path.startsWith("/orders/")) {
    current.order_status = current.delivery_status
    if (current.payment_status === "PENDING" && current.scanned_at)
      current.payment_status = "SCANNED"
  }
  res.json(current)
})
router.get("/tickets", async (req, res) =>
  res.json(
    await q(
      "select id,subject,message,reply,status,created_at from support_tickets where guest_key=$1 order by created_at desc",
      req.guest,
    ),
  ),
)
router.post("/tickets", async (req, res) => {
  const p = z
    .object({
      subject: z.string().trim().min(1).max(120),
      message: z.string().trim().min(1).max(2000),
    })
    .parse(req.body)
  await q(
    "insert into support_tickets(guest_key,subject,message) values($1,$2,$3)",
    req.guest,
    p.subject,
    p.message,
  )
  res.sendStatus(201)
})
router.post("/reviews", async (req, res) => {
  const p = z
    .object({
      order_id: z.uuid(),
      rating: z.int().min(1).max(5),
      comment: z.string().trim().min(1).max(400),
    })
    .parse(req.body)
  ensure(
    (
      await q(
        "insert into reviews select id,$1,$2,now() from orders where id=$3 and coalesce(access_code_hash,guest_key)=$4 and order_status='COMPLETED' returning order_id",
        p.rating,
        p.comment,
        p.order_id,
        req.guest,
      )
    ).length,
  )
  res.sendStatus(201)
})
app.use((err, req, res, next) => {
  const status =
    err.http ||
    (err instanceof z.ZodError
      ? 400
      : err.code === "23505"
        ? 409
        : err.status || 500)
  if (status >= 500) console.error("[API]", req.method, req.route?.path || "request", status, err.code || err.name)
  if (!err.http && req.method === "POST" && req.route?.path === "/orders" && status >= 500) {
    const reason = {
      "42501": "Order storage denied the write. Contact support.",
      "23503": "The selected package is no longer available.",
      "42703": "The order database needs an update. Contact support.",
      "42P01": "The order database needs an update. Contact support.",
    }[err.code]
    return res.status(status).json({code:"ORDER_WRITE_FAILED", error: reason ||
      "Could not confirm the order. Retry this checkout to recover it."})
  }
  res.status(status).json({
    error: err.http
      ? err.message
      : status === 409
        ? "Record already exists"
        : status === 400
          ? "Check the submitted fields"
          : "Request failed. Please try again.",
  })
})
if (env.NODE_ENV !== "test") {
  app.listen(env.PORT || 5051, local || env.NODE_ENV === "development" ? "127.0.0.1" : "0.0.0.0", () =>
    console.log("Meow Store API ready", local ? "embedded" : "Supabase", Math.ceil(process.memoryUsage().rss / 1048576), "MiB RSS"),
  )
  if (localQr) {
    const settingsFile = new URL("../.env", import.meta.url)
    watchFile(settingsFile, { interval: 2000, persistent: false }, () => {
      try {
        reloadLocalTelegram(parse(readFileSync(settingsFile)))
      } catch {
        console.warn("Telegram settings could not be reloaded")
      }
    })
  }
  if (local && env.NODE_ENV === "development" && env.ORDER_HISTORY_PROJECT)
    startHistorySync(q, env.ORDER_HISTORY_PROJECT)
  // Telegram timeouts must not stall payment checks, or vice versa.
  for (const task of [worker, notificationWorker]) {
    let busy = false
    setInterval(async () => {
      if (busy) return
      busy = true
      try {
        await task()
      } catch {
        console.warn(task.name, "unavailable")
      } finally {
        busy = false
      }
    }, 3000)
  }
}
