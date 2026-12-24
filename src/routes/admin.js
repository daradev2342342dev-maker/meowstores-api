import express from "express"
import { z } from "zod"
import { randomUUID } from "node:crypto"
import {
  q,
  tx,
  log,
  metrics,
  deliver,
  join,
  ensure,
  storage,
  env,
  local,
} from "../db.js"
import {
  enabled,
  admins,
  notificationsEnabled,
  reconcile,
  providerName,
  khqrMissing,
} from "../payments/aba.js"
export const admin = express.Router()
admin.use((req, res, next) => {
  ensure(req.user.role === "admin", "Admin required", 403)
  next()
})
const get = (path, sql) =>
  admin.get("/" + path, async (req, res) => res.json(await q(sql)))
const history = !local && env.SHOW_LOCAL_ORDER_HISTORY === "true"
get("dashboard", history ? "select live.*, (select count(*) from meow_private.local_order_history) as local_orders from (" + metrics + ") live" : metrics)
const orderList =
  "select o.id,o.order_number,o.roblox_username,o.roblox_id,o.roblox_user_id,o.roblox_display_name,o.roblox_avatar_url,o.roblox_verified,o.roblox_verified_at,o.robux_amount,o.total_price,o.payment_status,o.order_status,o.delivery_notes,o.internal_notes,o.created_at,o.updated_at,coalesce(u.email,'Guest') email,p.transaction_id,p.external_id,p.checked_at,p.approved_at,p.completed_event_at,p.scanned_at,p.expires_at,p.status,p.verified_at,p.provider,(select json_agg(json_build_object('attempt',a.attempt,'provider',a.provider,'cutluy_payment_id',a.cutluy_payment_id,'reference_id',a.reference_id,'amount',a.amount,'currency',a.currency,'payment_status',a.payment_status,'created_at',a.created_at,'expires_at',a.expires_at,'approved_at',a.approved_at,'verified_at',a.verified_at) order by a.attempt desc) from payments a where a.order_id=o.id) attempts,(select json_agg(json_build_object('chat',chat_id,'status',status,'retries',retry_count)) from telegram_notifications where order_id=o.id) notifications" +
    join +
    "left join profiles u on u.id=o.user_id order by o.created_at desc"
admin.get("/orders", async (req, res) => {
  const rows = await q(orderList)
  if (!history) return res.json(rows)
  const copies = await q(`select id,order_number,roblox_username,roblox_user_id::text,
    roblox_verified,robux_amount,total_price,payment_status,order_status,created_at,
    updated_at,synced_at,true as local_history from meow_private.local_order_history`)
  res.json([...rows, ...copies].sort((a,b) => Date.parse(b.created_at) - Date.parse(a.created_at)))
})
get("customers", "select * from profiles order by created_at desc")
get("products", "select * from products order by robux_amount")
get(
  "tickets",
  "select s.id,s.subject,s.message,s.reply,s.status,s.created_at,coalesce(p.email,'Guest') email from support_tickets s left join profiles p on p.id=s.user_id order by s.created_at desc",
)
get("logs", "select * from admin_logs order by created_at desc limit 500")
admin.get("/telegram/status", async (req, res) =>
  res.json({
    group: env.TELEGRAM_GROUP_ID || "Unset",
    admins,
    bot: Boolean(env.TELEGRAM_BOT_TOKEN),
    notificationsEnabled,
    deliveries: await q(`select o.order_number, o.roblox_username, o.robux_amount,
        n.chat_id, n.status, n.retry_count, n.sent_at
      from telegram_notifications n join orders o on o.id=n.order_id
      where n.notification_type='PAID'
      order by coalesce(n.sent_at,n.next_try) desc,n.id limit 20`),
    local,
    checkout: enabled,
    provider: providerName,
    missing: providerName === "CUTLUY"
      ? [...khqrMissing.filter((name) => name !== "TELEGRAM_BOT_TOKEN"),
          ...(env.TELEGRAM_BOT_TOKEN ? [] : ["TELEGRAM_BOT_TOKEN"])]
      : [],
  }),
)
admin.put("/orders/:id/status", async (req, res) => {
  const input = z
    .object({
      status: z.enum(["PROCESSING", "COMPLETED", "CANCELLED"]).optional(),
      delivery_notes: z.string().max(1000).optional(),
      internal_notes: z.string().max(1000).optional(),
    })
    .parse(req.body)
  await tx(async (t) => {
    const [o] = await t(
      "select order_number from orders where id=$1",
      z.uuid().parse(req.params.id),
    )
    ensure(o, "Unknown order", 404)
    await deliver(t, o.order_number, input, { id: req.user.id })
  })
  res.sendStatus(204)
})
admin.post("/orders/:id/check", async (req, res) => {
  const [o] = await q(
    "select transaction_id from payments where order_id=$1 and current_attempt",
    z.uuid().parse(req.params.id),
  )
  ensure(o)
  await log(q, req.user.id, "Check payment", req.params.id)
  await reconcile(o.transaction_id, true)
  res.sendStatus(204)
})
function change(method, path, schema, fn) {
  admin[method](path, async (req, res) => {
    const data = schema.parse(req.body)
    const id = req.params.id ? z.uuid().parse(req.params.id) : null
    await tx(async (t) => {
      const result = await fn(t, id, data, req)
      ensure(result.length, "Nothing changed", 409)
      await log(t, req.user.id, method + " " + path, { id, data })
    })
    res.sendStatus(204)
  })
}
const product = z
  .object({
    robux_amount: z.int().positive().max(1e8),
    price: z.number().min(0.01).max(999999).multipleOf(0.01),
    discount: z.int().min(0).max(99),
    image_url: z.union([
      z.literal("/coin.svg"),
      z.url({ protocol: /^https$/ }).max(2048),
    ]),
    is_active: z.boolean(),
  })
  .refine((p) => p.price * (100 - p.discount) >= 1)
change("post", "/products", product, (t, id, p) =>
  t(
    "insert into products(robux_amount,price,discount,image_url,is_active) values($1,$2,$3,$4,$5) returning id",
    p.robux_amount,
    p.price,
    p.discount,
    p.image_url,
    p.is_active,
  ),
)
change("put", "/products/:id", product, (t, id, p) =>
  t(
    "update products set robux_amount=$1,price=$2,discount=$3,image_url=$4,is_active=$5 where id=$6 returning id",
    p.robux_amount,
    p.price,
    p.discount,
    p.image_url,
    p.is_active,
    id,
  ),
)
change("delete", "/products/:id", z.any(), (t, id) =>
  t("update products set is_active=false where id=$1 returning id", id),
)
change(
  "put",
  "/customers/:id",
  z.object({ role: z.enum(["admin", "customer"]) }),
  (t, id, p, r) => {
    ensure(id !== r.user.id, "Cannot change your own role")
    return t("update profiles set role=$1 where id=$2 returning id", p.role, id)
  },
)
change(
  "put",
  "/tickets/:id",
  z.object({ reply: z.string().trim().min(1).max(2000) }),
  (t, id, p) =>
    t(
      "update support_tickets set reply=$1,status='ANSWERED' where id=$2 returning id",
      p.reply,
      id,
    ),
)
change(
  "put",
  "/settings",
  z.object({
    setting_key: z.enum(["support", "banner", "announcement", "store"]),
    setting_value: z.string().max(500),
  }),
  (t, id, p) =>
    t(
      "update website_settings set setting_value=$1,updated_at=now() where setting_key=$2 returning id",
      p.setting_value,
      p.setting_key,
    ),
)
admin.post(
  "/image",
  express.raw({
    type: ["image/png", "image/jpeg", "image/webp"],
    limit: "2mb",
  }),
  async (req, res) => {
    ensure(
      storage && Buffer.isBuffer(req.body),
      "Configure Supabase Storage first",
    )
    const path = randomUUID()
    const { error } = await storage.upload(path, req.body, {
      contentType: req.get("content-type"),
    })
    ensure(!error, "Upload failed")
    await log(q, req.user.id, "Image upload", path)
    res.json(storage.getPublicUrl(path).data.publicUrl)
  },
)
