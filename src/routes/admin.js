import {allowActivation,availability} from "../payments/availability.js"
import { systemRoutes, telegram, paymentEvidence, health } from "./system.js"
import { cutLuyEndpoint } from "../payments/webhook-url.js"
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
systemRoutes(admin)
const get = (path, sql) =>
  admin.get("/" + path, async (req, res) => res.json(await q(sql)))
const history = !local && env.SHOW_LOCAL_ORDER_HISTORY === "true"
get("dashboard", history ? "select live.*, (select count(*) from meow_private.local_order_history) as local_orders from (" + metrics + ") live" : metrics)
const orderList =
  "select o.id,o.order_number,o.roblox_username,o.roblox_id,o.roblox_user_id,o.roblox_display_name,o.roblox_avatar_url,o.roblox_verified,o.roblox_verified_at,o.robux_amount,o.total_price,o.payment_status,o.order_status,o.delivery_notes,o.internal_notes,o.created_at,o.updated_at,coalesce(u.email,'Guest') email,p.transaction_id,p.external_id,p.checked_at,p.provider_status,p.provider_checked_at," + (local?"p.local_lookup_at,":"") + "p.approved_at,p.completed_event_at,p.scanned_at,p.expires_at,p.status,p.verified_at,p.provider,(select json_agg(json_build_object('attempt',a.attempt,'provider',a.provider,'cutluy_payment_id',a.cutluy_payment_id,'reference_id',a.reference_id,'amount',a.amount,'currency',a.currency,'payment_status',a.payment_status,'created_at',a.created_at,'expires_at',a.expires_at,'approved_at',a.approved_at,'verified_at',a.verified_at) order by a.attempt desc) from payments a where a.order_id=o.id) attempts,(select json_agg(json_build_object('chat',chat_id,'status',status,'retries',retry_count)) from telegram_notifications where order_id=o.id) notifications" +
    join +
    "left join profiles u on u.id=o.user_id where o.id=page.id and not page.local_history"
const orderFilters = z.object({
  page: z.coerce.number().int().min(1).max(1000000).optional(),
  source: z.enum(["", "live", "local"]).default(""),
  search: z.string().trim().max(128).default(""),
  status: z.string().max(32).default(""),
  payment: z.string().max(32).default(""),
})
// Page lightweight keys before collecting payment attempts and notification details.
export async function listOrders(query) {
  const {page, source, search, status, payment} = orderFilters.parse(query)
  const size = page ? 25 : 100
  const fields = "id,created_at,order_number,roblox_username,roblox_user_id,payment_status,order_status"
  const archive = history ? `union all select ${fields},true as local_history
    from meow_private.local_order_history h where $1 <> 'live'
    and not exists (select 1 from orders o where o.id=h.id)` : ""
  const details = history ? `union all select row_to_json(copy) from (
    select id,order_number,roblox_username,roblox_user_id::text,
      roblox_verified,robux_amount,total_price,payment_status,order_status,created_at,
      updated_at,synced_at,true as local_history from meow_private.local_order_history
      where id=page.id and page.local_history) copy` : ""
  const rows = await q(`with page as materialized (
    select id,created_at,local_history from (
      select ${fields},false as local_history from orders o where $1 <> 'local'
        and exists (select 1 from payments p where p.order_id=o.id and p.current_attempt)
      ${archive}
    ) c where ($2='' or order_status::text=$2 or ($2='PENDING' and order_status in ('PAID','PENDING PAYMENT')))
      and ($3='' or payment_status::text=$3 or ($3='SCANNED' and payment_status='PENDING'
        and not local_history and exists (select 1 from payments s where s.order_id=c.id and s.current_attempt and s.scanned_at is not null)))
      and ($4='' or strpos(lower(concat_ws(' ',id,order_number,roblox_username,roblox_user_id)),lower($4))>0
        or (not local_history and exists (select 1 from payments a where a.order_id=c.id
          and strpos(lower(concat_ws(' ',a.cutluy_payment_id,a.reference_id)),lower($4))>0)))
    order by created_at desc,id desc limit $5 offset $6
  ) select d.item from page cross join lateral (
    select row_to_json(live) as item from (${orderList}) live ${details}
  ) d order by page.created_at desc,page.id desc`,
    source,status,payment,search,size+1,((page || 1)-1)*size)
  const items = rows.slice(0,size).map(({item}) => item.provider==="CUTLUY" ? {...item,verification:paymentEvidence(item)} : item)
  return page ? {items,hasMore:rows.length>size,history} : items
}
admin.get("/orders", async (req, res) => res.json(await listOrders(req.query)))
get("reviews", `select r.order_id,o.order_number,r.rating,r.comment,r.is_visible,r.created_at
  from reviews r join orders o on o.id=r.order_id order by r.created_at desc`)
change("put", "/reviews/:id", z.object({is_visible:z.boolean()}),
  (t,id,p) => t("update reviews set is_visible=$1 where order_id=$2 returning order_id",p.is_visible,id))
get("customers", "select * from profiles order by created_at desc")
get("products", "select * from products order by robux_amount")
get(
  "tickets",
  "select s.id,s.subject,s.message,s.reply,s.status,s.created_at,coalesce(p.email,'Guest') email from support_tickets s left join profiles p on p.id=s.user_id order by s.created_at desc",
)
get("logs", "select * from admin_logs order by created_at desc limit 500")
admin.get("/telegram/status", async (req, res) => {
  const [probe,[state],access] = await Promise.all([telegram(),q("select max(received_at) as last_event from cutluy_events"),availability()])
  res.json({
    group: env.TELEGRAM_GROUP_ID || "Unset",
    admins,
    bot: Boolean(env.TELEGRAM_BOT_TOKEN),
    connection: probe.reason, status:probe.status,
    notificationsEnabled,
    deliveries: await q(`select o.order_number, o.roblox_username, o.robux_amount,
        n.chat_id, n.status, n.retry_count, n.sent_at
      from telegram_notifications n join orders o on o.id=n.order_id
      where n.notification_type='PAID'
      order by coalesce(n.sent_at,n.next_try) desc,n.id limit 20`),
    local,
    checkout: access.available,
    provider: providerName,
    signedEventAt: providerName === "CUTLUY" ? state.last_event : undefined,
    webhookUrl: providerName === "CUTLUY" ? cutLuyEndpoint(env) : null,
    missing: providerName === "CUTLUY"
      ? [...khqrMissing.filter((name) => name !== "TELEGRAM_BOT_TOKEN"),
          ...(env.TELEGRAM_BOT_TOKEN ? [] : ["TELEGRAM_BOT_TOKEN"])]
      : [],
  })
})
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
    let previous
    if(path==="/settings"){
      const [current]=await q("select setting_value from website_settings where setting_key=$1",data.setting_key)
      if(!current)ensure(false,"Apply database migration 018 before changing this setting.",409)
      previous=current.setting_value
      await allowActivation(data,previous,health)
    }
    await tx(async (t) => {
      if(path==="/settings"){
        const [locked]=await t("select setting_value from website_settings where setting_key=$1 for update",data.setting_key)
        ensure(locked?.setting_value===previous,"Setting changed. Refresh the dashboard.",409)
      }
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
    setting_key: z.enum(["support","banner","announcement","store","checkout_enabled","cutluy_enabled","payment_maintenance"]),
    setting_value: z.string().max(500),
  }).refine(p=>p.setting_key==="store"?["open","closed"].includes(p.setting_value):
    ["support","banner","announcement"].includes(p.setting_key)||["true","false"].includes(p.setting_value)),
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
    const bytes = req.body
    const type = req.get("content-type")
    const valid = type === "image/png" ? bytes.subarray(0,8).toString("hex")==="89504e470d0a1a0a" :
      type === "image/jpeg" ? bytes.subarray(0,3).toString("hex")==="ffd8ff" :
      type === "image/webp" && bytes.toString("ascii",0,4)==="RIFF" && bytes.toString("ascii",8,12)==="WEBP"
    ensure(valid,"The image does not match its file type.",415)
    const path = randomUUID()
    const { error } = await storage.upload(path, req.body, {
      contentType: req.get("content-type"),
    })
    ensure(!error, "Upload failed")
    await log(q, req.user.id, "Image upload", path)
    res.json(storage.getPublicUrl(path).data.publicUrl)
  },
)
