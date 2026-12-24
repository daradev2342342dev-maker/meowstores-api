import test from "node:test"
import assert from "node:assert/strict"
import { once } from "node:events"
import { createHash } from "node:crypto"

const lookup = process.env.TEST_LOCAL_LOOKUP === "true"
test(lookup ? "local verified lookup without webhook" : "local default requires signed evidence", async (t) => {
  Object.assign(process.env, {
    NODE_ENV: "test", DATABASE_URL: "", PAYMENT_PROVIDER: "cutluy",
    CUTLUY_LOCAL_LOOKUP: String(lookup), CUTLUY_LOCAL_QR: "true", CUTLUY_API_KEY: "unit-only",
    CUTLUY_WEBHOOK_SECRET: "", TELEGRAM_ADMIN_IDS: "", TELEGRAM_GROUP_ID: "-9876543210", TELEGRAM_BOT_TOKEN: "",
  })
  // Initialize only the in-memory test database before loading loopback policy.
  const { q, close } = await import("../src/db.js")
  process.env.NODE_ENV = "development"
  const { localQr, reconcile, chats, admins, khqrMissing, notificationsEnabled } = await import("../src/payments/aba.js")
  process.env.NODE_ENV = "test"
  assert.equal(localQr, true)
  assert.deepEqual(chats, ["-9876543210"])
  assert.deepEqual(admins, [])
  assert.equal(khqrMissing.includes("TELEGRAM_ADMIN_IDS"), false)
  assert.equal(khqrMissing.includes("TELEGRAM_GROUP_ID"), false)
  assert.equal(notificationsEnabled, false)
  const { worker } = await import("../src/telegram/bot.js")
  const { app } = await import("../src/server.js")
  const server = app.listen(0, "127.0.0.1")
  const real = global.fetch
  t.after(async () => {
    global.fetch = real
    server.close()
    await close()
  })
  await once(server, "listening")
  const key = "b".repeat(64)
  const [o] = await q(
    `insert into orders(guest_key,roblox_username,roblox_id,product_id,robux_amount,total_price,roblox_verified,roblox_display_name,roblox_avatar_url,roblox_verified_at)
     select $1,'Roblox',1,id,80,0.75,true,'Roblox','https://example.com/avatar',now() from products where robux_amount=80 returning *`,
    createHash("sha256").update(key).digest("hex"),
  )
  await q(`insert into payments(provider,transaction_id,order_id,amount,external_id,requested_at)
    values('CUTLUY',$1,$2,0.75,'testOnly',now()-interval '2 minutes')`, o.order_number, o.id)
  const url = "http://127.0.0.1:" + server.address().port + "/api/payments/" + o.id + "/status"
  const payment = { id: "testOnly", reference_id: o.order_number, currency: "USD", amount: "0.76", status: "paid" }
  global.fetch = async (endpoint, opts) => {
    assert.equal(endpoint, "https://cutluy.com/v1/payments/testOnly")
    assert.equal(opts.headers.Authorization, "Bearer unit-only")
    return Response.json(payment)
  }
  const forwarded = { "X-Forwarded-For": "192.0.2.1", "Content-Type": "application/json" }
  assert.equal((await real(new URL("/api/health", url), { headers: forwarded })).status, 403)
  const webhook = new URL("/api/webhooks/cutluy", url)
  assert.equal((await real(webhook, { method: "POST", headers: forwarded, body: "{}" })).status, 401)
  assert.equal((await real(url)).status, 403)
  await assert.rejects(reconcile(o.order_number, true), /do not match/)
  payment.amount = "0.75"
  await assert.rejects(reconcile(o.order_number, true), /approval time/)
  assert.equal((await q("select payment_status from orders"))[0].payment_status, "PENDING")
  payment.approved_at = new Date().toISOString()
  await q("update payments set checked_at=null")
  await worker()
  const [p] = await q("select * from payments")
  if (lookup) {
    assert.equal(p.status, "PAID")
    assert.ok(p.local_lookup_at && p.approved_at && p.verified_at)
    assert.equal(p.completed_event_at, null)
    const receipt = await (await real(url, { headers: { "X-Guest-Key": key } })).json()
    assert.equal(receipt.payment_status, "PAID")
    assert.ok(receipt.verified_at)
    const { notificationWorker, format } = await import("../src/telegram/bot.js")
    const settings = await import("../src/payments/aba.js")
    const payload = format({ ...receipt, robux_amount: 1000, total_price: 8.2 })
    assert.ok(payload.includes("Robux Package: 1,000"))
    assert.ok(payload.includes("Amount: $8.20"))
    assert.throws(() => format({ ...receipt, payment_status: "PENDING" }))
    let sends = 0
    global.fetch = async (endpoint, options) => {
      sends++
      const request = JSON.parse(options.body)
      assert.equal(request.chat_id, chats[0])
      assert.ok(request.text.includes("Roblox Username: @Roblox"))
      assert.equal(request.entities[0].length, "🎀 PINK ROBUX – NEW PAID ORDER".length)
      return Response.json({ ok: true, result: { message_id: 17, chat: { id: Number(chats[0]) } } })
    }
    await notificationWorker()
    assert.equal(sends, 0)
    process.env.NODE_ENV = "development"
    const saved = { TELEGRAM_BOT_TOKEN: "1:" + "x".repeat(32), TELEGRAM_GROUP_ID: chats[0] }
    settings.reloadLocalTelegram({ ...saved, TELEGRAM_GROUP_ID: "-123" })
    assert.equal(settings.notificationsEnabled, false)
    settings.reloadLocalTelegram(saved)
    process.env.NODE_ENV = "test"
    assert.equal(settings.notificationsEnabled, true)
    await notificationWorker()
    await notificationWorker()
    assert.equal(sends, 1)
    assert.equal((await q("select status from telegram_notifications"))[0].status, "sent")
    return
  }
  assert.equal(p.status, "PENDING")
  assert.ok(!p.verified_at && p.approved_at)
  await assert.rejects(q("update payments set status='PAID',verified_at=now()"), /Missing CutLuy/)
  await assert.rejects(q("update orders set payment_status='PAID'"), /Missing verified payment/)
  assert.equal(p.completed_event_at, null)
  const receipt = await (await real(url, { headers: { "X-Guest-Key": key } })).json()
  assert.equal(receipt.payment_status, "PENDING")
  assert.equal(receipt.confirming, true)
  assert.equal(receipt.awaiting_webhook, true)
  assert.equal((await q("select * from telegram_notifications")).length, 0)
})
