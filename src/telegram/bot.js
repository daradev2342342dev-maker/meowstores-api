import { env, q, tx, metrics, deliver, ensure } from "../db.js"
import {
  admins,
  chats,
  notificationsEnabled,
  localLookup,
  verifyCutLuy,
  abaEnabled,
  secure,
  reconcile,
} from "../payments/aba.js"
async function send(chat_id, text) {
  const r = await fetch(
    "https://api.telegram.org/bot" + env.TELEGRAM_BOT_TOKEN + "/sendMessage",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id,
        text,
        entities: [{ type: "bold", offset: 0, length: title.length }],
        link_preview_options: { is_disabled: true },
      }),
      redirect: "error",
      signal: AbortSignal.timeout(12000),
    },
  )
  return r.json()
}
const title = "🎀 PINK ROBUX – NEW PAID ORDER"
export function format(o) {
  ensure(o.payment_status === "PAID", "Only paid orders can be announced")
  return [
    title,
    "",
    "Order ID: " + o.order_number,
    "Roblox Username: @" + o.roblox_username,
    "Roblox User ID: " + (o.roblox_user_id ?? o.roblox_id),
    "Robux Package: " + Number(o.robux_amount).toLocaleString("en-US"),
    "Amount: $" + Number(o.total_price).toFixed(2),
    "Payment: " + (o.provider === "CUTLUY" ? "CutLuy KHQR" : "ABA PayWay"),
    "Transaction ID: " + (o.external_id || o.transaction_id || o.order_number),
    "Payment Status: VERIFIED",
    "Delivery Status: " + (o.order_status === "PAID" ? "PENDING" : o.order_status),
  ].join("\n")
}
async function refreshPayment() {
  const [p] = await q(
    `select transaction_id, completed_event_at is not null and status <> 'PENDING' as late_event from payments
     where requested_at is not null
       and ((current_attempt and status='PENDING') or
         (provider='CUTLUY' and completed_event_at is not null
          and status in ('FAILED','CANCELLED','EXPIRED')
          and exists (select 1 from orders o where o.id=payments.order_id
                      and o.payment_status not in ('PAID','REFUNDED'))))
       and ((provider='CUTLUY' and $1 and external_id is not null)
         or (provider='ABA PAYWAY' and $2))
       and (requested_at>now()-interval '7 days' or completed_event_at is not null or approved_at is not null)
       and coalesce(checked_at,requested_at)<now()-case
         when not $3 and provider='CUTLUY' and approved_at is not null and completed_event_at is null
         then interval '1 minute'
         when provider='CUTLUY' and requested_at>now()-interval '10 minutes'
         then interval '12 seconds' else interval '1 minute' end
     order by coalesce(checked_at,requested_at) limit 1`,
    verifyCutLuy,
    abaEnabled,
    localLookup,
  )
  if (p)
    await reconcile(p.transaction_id, p.late_event).catch(() =>
      console.warn("Payment check deferred"),
    )
}
// Claim and load only the matching verified attempt. Each destination has
// its own unique notification row, so one blocked chat cannot block another.
export async function claimNotification(read, destinations) {
  return read(
    `with candidate as (
    select n.id, o.order_number,o.roblox_username,o.roblox_id,o.roblox_user_id,
           o.roblox_verified,o.robux_amount,o.total_price,o.payment_status,o.order_status,
           p.provider,p.external_id,p.transaction_id
    from telegram_notifications n
    join orders o on o.id=n.order_id
    join payments p on p.order_id=o.id and p.current_attempt
    where n.status='queued' and n.notification_type='PAID' and n.next_try<=now()
      and n.chat_id=any($1::text[]) and o.payment_status='PAID'
      and p.status='PAID' and p.verified_at is not null and p.amount=o.total_price
      and p.transaction_id=o.order_number || case when p.attempt=1 then '' else 'R' || p.attempt::text end
      and (p.provider='ABA PAYWAY' or
          (p.provider='CUTLUY' and p.currency='USD' and
            (p.completed_event_at is not null ${localLookup ? "or p.local_lookup_at is not null" : ""})
            and p.approved_at is not null and p.external_id is not null))
    order by n.next_try,n.id limit 1 for update of n skip locked
  )
  update telegram_notifications t set status='sending',next_try=now()
  from candidate c where t.id=c.id
  returning t.chat_id,t.retry_count,c.*`,
    destinations,
  )
}
export async function worker() {
  if (verifyCutLuy || abaEnabled) await refreshPayment()
}
export async function notificationWorker() {
  if (!notificationsEnabled) return
  await q(
    "update telegram_notifications set status='uncertain' where status='sending' and next_try<now()-interval '2 minutes'",
  )
  const results = await Promise.allSettled(chats.map((chat) => deliverNotification(chat, send)))
  if (results.some((result) => result.status === "rejected"))
    throw Error("Notification database update failed")
}
export async function deliverNotification(chat, post) {
  const [n] = await claimNotification(q, [chat])
  if (!n) return
  const r = await post(n.chat_id, format(n)).catch(() => null)
  if (r?.ok && r.result?.message_id && String(r.result.chat?.id) === n.chat_id) {
    await q(
      "update telegram_notifications set status='sent',message_id=$1,sent_at=now() where id=$2",
      String(r.result.message_id),
      n.id,
    )
    console.info("[TELEGRAM] Notification sent")
  } else
    await q(
      "update telegram_notifications set status=$1,retry_count=retry_count+1,next_try=now()+$2::int*interval '1 second' where id=$3",
      r?.ok === false
        ? n.retry_count >= 5
          ? "failed"
          : "queued"
        : "uncertain",
      Math.max(r?.parameters?.retry_after || 0, 10 * 2 ** n.retry_count),
      n.id,
    )
}
export async function webhook(req, res) {
  ensure(
    secure(
      req.get("x-telegram-bot-api-secret-token"),
      env.TELEGRAM_WEBHOOK_SECRET,
    ) && env.TELEGRAM_WEBHOOK_SECRET.length >= 32,
    "Unauthorized",
    401,
  )
  const { message: m, update_id } = req.body
  const sender = String(m?.from?.id)
  if (
    !admins.includes(sender) ||
    m.chat.type !== "private" ||
    String(m.chat.id) !== sender ||
    !m.text
  )
    return res.sendStatus(204)
  const [cmd, number] = m.text.trim().split(/\s+/)
  const actions = {
    "/processing": "PROCESSING",
    "/complete": "COMPLETED",
    "/cancel": "CANCELLED",
  }
  const reply = await tx(async (t) => {
    if (
      !(
        await t(
          "insert into telegram_updates values($1) on conflict do nothing returning id",
          update_id,
        )
      ).length
    )
      return
    if (Object.hasOwn(actions, cmd)) {
      if (!number) return "Include an order ID"
      try {
        await deliver(t, number, { status: actions[cmd] }, { telegram: sender })
        return number + " " + actions[cmd]
      } catch (e) {
        if (e.http) return e.message
        throw e
      }
    }
    if (cmd === "/stats")
      return Object.entries((await t(metrics))[0])
        .map((x) => x.join(": "))
        .join("\n")
    if (["/order", "/orders", "/pending"].includes(cmd)) {
      const rows = await t(
        "select * from orders where payment_status='PAID' and ($1::text is null or order_number=$1) and (not $2 or order_status='PAID') order by created_at desc limit 20",
        cmd === "/order" ? number || "" : null,
        cmd === "/pending",
      )
      return (
        rows
          .map((o) =>
            [
              o.order_number,
              o.roblox_username,
              o.robux_amount,
              "$" + o.total_price,
              o.order_status,
            ].join(" · "),
          )
          .join("\n") || "No matching paid orders"
      )
    }
    return "MEOW STORE\n/orders /pending /stats\n/order ID\n/processing ID\n/complete ID\n/cancel ID"
  })
  if (reply)
    return res.json({ method: "sendMessage", chat_id: sender, text: reply })
  res.sendStatus(204)
}
