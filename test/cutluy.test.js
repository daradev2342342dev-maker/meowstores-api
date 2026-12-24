import test from "node:test"
import assert from "node:assert/strict"
import { createHmac, randomUUID } from "node:crypto"
import { once } from "node:events"
process.env.NODE_ENV = "test"
process.env.DATABASE_URL = ""
process.env.PAYMENT_PROVIDER = "cutluy"
process.env.CUTLUY_API_KEY = "unit-only"
process.env.CUTLUY_WEBHOOK_SECRET = randomUUID()
process.env.TELEGRAM_ADMIN_IDS = "123"
process.env.TELEGRAM_GROUP_ID = "-987"
const { app } = await import("../src/server.js")
const { q, close, tx } = await import("../src/db.js")
const { validateCutLuy, signed, createCutLuy, cutLuyCard, providerError } =
  await import("../src/payments/cutluy.js")
const sign = (raw, t = Math.floor(Date.now() / 1000)) =>
  "t=" +
  t +
  ",v1=" +
  createHmac("sha256", process.env.CUTLUY_WEBHOOK_SECRET)
    .update(t + "." + raw)
    .digest("hex")
test("CutLuy errors use allowlisted messages and preserve HTTP status", () => {
  for (const [status, code, expected] of [
    [400, "invalid_amount", /amount/],
    [400, "payment_link_disabled", /disabled/],
    [401, "unauthorized", /key/],
    [402, "quota_exceeded", /quota/],
    [404, "payment_link_not_found", /link/],
    [429, "rate_limited", /Wait/],
    [502, "payment_provider_error", /provider/],
  ]) {
    const error = providerError(status, code)
    assert.equal(error.http, status)
    assert.match(error.message, expected)
  }
  assert(!providerError(500, "secret-value").message.includes("secret-value"))
})
test("CutLuy signed events bind the raw bytes, timestamp, currency, ID, reference and amount", () => {
  const raw = '{"type":"payment.scanned"}',
    signature = sign(raw)
  const check = (s, h) =>
    signed(Buffer.from(s), h, process.env.CUTLUY_WEBHOOK_SECRET)
  assert(check(raw, signature))
  assert(!check(raw + " ", signature))
  assert(!check(raw, sign(raw, Math.floor(Date.now() / 1000) - 301)))
  assert(!check(raw, "t=bad,v1=00"))
  const p = { transaction_id: "RBX123", external_id: "test", amount: "1.50" }
  const good = {
    reference_id: "RBX123",
    id: "test",
    amount: "1.50",
    currency: "USD",
    status: "pending",
  }
  assert.equal(validateCutLuy(good, p), "pending")
  for (const fields of [
    { id: "other" },
    { reference_id: "other" },
    { amount: 1.55 },
    { currency: "KHR" },
    { status: "unknown" },
  ])
    assert.throws(() => validateCutLuy({ ...good, ...fields }, p))
})
test("CutLuy isolated scanned and expired lifecycle, replay and status verification", async (t) => {
  const server = app.listen(0, "127.0.0.1")
  await once(server, "listening")
  const real = global.fetch
  t.after(async () => {
    global.fetch = real
    server.close()
    await close()
  })
  const url =
    "http://127.0.0.1:" + server.address().port + "/api/webhooks/cutluy"
  for (const path of [url, url.replace("/webhooks/cutluy", "/payments/cutluy/webhook")]) {
    const visit = await real(path, {headers: {Accept:"text/html"}})
    assert.equal(visit.status, 200)
    assert.equal(visit.headers.get("cache-control"), "no-store")
    const info = await visit.json()
    assert.equal(info.method, "POST")
    assert.equal(info.endpoint, "/api/webhooks/cutluy")
    assert.equal((await real(path, {method:"HEAD"})).status, 200)
    assert.equal((await real(path, {method:"POST",headers:{"Content-Type":"application/json"},body:"{}"})).status,401)
  }
  assert.equal((await real(url + "/unknown")).status,404)
  const probe = JSON.stringify({
    type: "store.connection_check",
    nonce: "a".repeat(32),
  })
  const ping = (signature) =>
    real(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-CutLuy-Signature": signature,
      },
      body: probe,
    })
  assert.equal((await ping("wrong")).status, 401)
  assert.equal((await (await ping(sign(probe))).json()).nonce, "a".repeat(32))
  assert.equal((await q("select * from payments")).length, 0)
  const webhook = await import("../src/payments/cutluy.js")
  assert.equal(webhook.lastSignedEventAt, null)
  const sample = JSON.stringify({type:"payment.scanned",data:{payment:{id:"unknown",status:"scanned"}}})
  const send = signature => real(url, {
    method: "POST",
    headers: {"Content-Type":"application/json","X-CutLuy-Signature":signature},
    body: sample,
  })
  assert.equal((await send("invalid")).status, 401)
  assert.equal(webhook.lastSignedEventAt, null)
  assert.equal((await send(sign(sample))).status, 404)
  assert.ok(Date.parse(webhook.lastSignedEventAt))
  const apiRoot = new URL("/api/", url)
  const settings = await (await real(new URL("settings", apiRoot))).json()
  assert.equal(settings.checkout, false)
  assert.equal(settings.checkoutState, "SETUP_REQUIRED")
  const availability = await (await real(new URL("payment",apiRoot))).json()
  assert.equal(availability.checkoutState, settings.checkoutState)
  assert.equal(availability.missing, undefined)
  const publicState=await (await real(new URL("payments/availability",apiRoot))).json()
  assert.deepEqual(publicState,settings.availability)
  const [pack] = await (await real(new URL("products", apiRoot))).json()
  const checkPackage = (total, quantity) => real(new URL(
    "payments/availability?" + new URLSearchParams({ product_id: pack.id, total, quantity }), apiRoot))
  const matching = await checkPackage(pack.total, pack.robux_amount)
  assert.equal(matching.headers.get("cache-control"), "no-store")
  assert.deepEqual(await matching.json(), publicState)
  for (const response of [await checkPackage(Number(pack.total)+1, pack.robux_amount),
    await checkPackage(pack.total, Number(pack.robux_amount)+1)]) {
    const state = await response.json()
    assert.equal(state.available, false)
    assert.equal(state.code, "PACKAGE_CHANGED")
  }
  assert.equal(publicState.available,false)
  assert.equal(publicState.provider,"cutluy")
  assert.equal(JSON.stringify(publicState).includes("unit-only"),false)
  await q("update website_settings set setting_value='false' where setting_key='cutluy_enabled'")
  assert.equal((await (await real(new URL("payments/availability",apiRoot))).json()).code,"CUTLUY_DISABLED")
  await q("update website_settings set setting_value='true' where setting_key='cutluy_enabled'")
  const blocked = await real(new URL("orders", apiRoot), { method: "POST" })
  assert.equal(blocked.status, 503)
  assert.equal((await blocked.json()).code, "CHECKOUT_UNAVAILABLE")
  assert.equal((await q("select * from orders")).length, 0)
  const guestKey = randomUUID().replaceAll("-", "").repeat(2)
  const guest = (await import("node:crypto"))
    .createHash("sha256")
    .update(guestKey)
    .digest("hex")
  const [o] = await q(
    "insert into orders(guest_key,roblox_username,roblox_id,product_id,robux_amount,total_price,roblox_verified,roblox_display_name,roblox_avatar_url,roblox_verified_at) select $1,'Roblox',1,id,80,1.50,true,'Roblox','https://example.com/avatar',now() from products where robux_amount=80 returning *",
    guest,
  )
  const [p] = await q(
    "insert into payments(provider,transaction_id,order_id,amount) values('CUTLUY',$1,$2,1.50) returning *",
    o.order_number,
    o.id,
  )
  const sessionUrl = new URL("payments/" + o.id + "/session", apiRoot)
  assert.equal((await real(sessionUrl)).status, 403)
  assert.equal(
    (await real(sessionUrl, { headers: { "X-Guest-Key": "d".repeat(64) } }))
      .status,
    404,
  )
  const session = await (
    await real(sessionUrl, { headers: { "X-Guest-Key": guestKey } })
  ).json()
  assert.equal(session.order.payment_available, false)
  assert.equal(session.order.payment_status, "PENDING")
  assert.equal(session.qr, undefined)
  const payment = {
    id: "isolated",
    reference_id: o.order_number,
    currency: "USD",
    amount: "1.50",
    status: "scanned",
    expires_at: new Date(Date.now() + 300000).toISOString(),
    checkout_url: "https://cutluy.com/pay/isolated",
  }
  global.fetch = async () => { throw Error("offline") }
  await assert.rejects(tx(t => createCutLuy(t, p, "Roblox")), /Could not connect/)
  assert.equal((await q("select external_id from payments where id=$1",p.id))[0].external_id, null)
  let posts = 0,
    gets = 0
  global.fetch = async (endpoint, opts) => {
    assert.equal(opts.headers.Authorization, "Bearer unit-only")
    if (opts.method === "POST") {
      posts++
      assert.equal(endpoint, "https://cutluy.com/v1/payments")
      assert.deepEqual(JSON.parse(opts.body), {
        amount: 1.5,
        reference_id: o.order_number,
        idempotency_key: p.id,
        metadata: { website: "Meow Store", roblox_username: "Roblox" },
      })
    } else {
      gets++
      assert.equal(endpoint, "https://cutluy.com/v1/payments/isolated")
    }
    return Response.json(payment)
  }
  payment.status = "pending"
  await assert.rejects(
    tx((t) => createCutLuy(t, p, "Roblox")),
    /did not return a QR code/,
  )
  assert.equal(
    (await q("select external_id from payments where id=$1", p.id))[0]
      .external_id,
    null,
  )
  posts = 0
  payment.status = "scanned"
  await tx((t) => createCutLuy(t, p, "Roblox"))
  const [current] = await q("select * from payments where id=$1", p.id)
  assert(current.scanned_at)
  assert.equal(current.payment_status, "SCANNED")
  assert.equal(current.cutluy_payment_id, payment.id)
  await tx((t) => createCutLuy(t, current))
  assert.equal(posts, 1)
  assert.deepEqual(await cutLuyCard(p.id), {})
  const {default:bcrypt} = await import("bcrypt")
  const email="audit@example.test", password=randomUUID()
  const [admin]=await q("insert into profiles(email,role) values($1,'admin') returning id",email)
  await q("insert into credentials values($1,$2)",admin.id,await bcrypt.hash(password,10))
  const login=await real(new URL("staff/login",apiRoot),{
    method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({email,password}),
  })
  assert.equal(login.status,200)
  const {token}=await login.json()
  const verify=()=>real(new URL("admin/system/verify-cutluy",apiRoot),{
    method:"POST",headers:{"Content-Type":"application/json",Authorization:"Bearer "+token},
    body:JSON.stringify({order_id:o.id}),
  })
  const check=await verify()
  assert.equal(check.status,200)
  const detail=await check.json()
  assert.equal(detail.providerStatus,"SCANNED")
  assert.equal(detail.verified,false)
  assert.equal(detail.verifiedAt,null)
  assert.ok(Date.parse(detail.checkedAt))
  assert.equal(detail.paymentStatus,"PENDING")
  assert.equal(detail.external_id,undefined)
  const notify = async (type, body, invalid = false) => {
    const raw = JSON.stringify({ type, data: { payment: body } })
    const r = await real(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-CutLuy-Signature": invalid ? "invalid" : sign(raw),
      },
      body: raw,
    })
    return r.status
  }
  assert.equal(await notify("payment.scanned", payment, true), 401)
  assert.equal(await notify("payment.scanned", payment), 204)
  assert.equal(
    await notify("payment.expired", { ...payment, status: "expired" }),
    503,
  )
  assert.equal(
    (await q("select payment_status from orders"))[0].payment_status,
    "PENDING",
  )
  payment.status = "expired"
  assert.equal(await notify("payment.expired", payment), 204)
  assert.equal(await notify("payment.expired", payment), 204)
  assert.equal(gets, 4)
  const providerUrl = new URL("payments/cutluy/status/" + payment.id, apiRoot)
  assert.equal((await real(providerUrl)).status, 403)
  assert.equal((await real(providerUrl, {headers:{"X-Guest-Key":"d".repeat(64)}})).status,404)
  const status = await (await real(providerUrl, {headers:{"X-Guest-Key":guestKey}})).json()
  assert.equal(status.status, "EXPIRED")
  assert.equal(status.provider_status, "EXPIRED")
  assert.equal(status.verified_at,null)
  assert.equal((await q("select verified_at from payments where id=$1",p.id))[0].verified_at,null)
  assert.ok(status.provider_checked_at)
  assert.equal((await q("select event_type from cutluy_events where payment_id=$1",p.id)).length,2)
  const {paymentEvidence}=await import("../src/routes/system.js")
  assert.equal(paymentEvidence((await q("select * from payments where id=$1",p.id))[0]).verified,false)
  assert.equal(status.reference_id, o.order_number)
  assert.equal(status.qr, undefined)
  assert.equal(
    (await q("select payment_status from orders"))[0].payment_status,
    "EXPIRED",
  )
  const { retryPayment } = await import("../src/payments/aba.js")
  const next = await retryPayment(guest, o.id, p.transaction_id)
  assert.notEqual(next, p.transaction_id)
  assert.equal(await retryPayment(guest, o.id, p.transaction_id), next)
  const attempts = await q("select * from payments order by attempt")
  assert.equal(attempts.length, 2)
  assert.equal(attempts[0].payment_status, "EXPIRED")
  assert.equal(attempts[1].payment_status, "PENDING")
  assert.equal(attempts[1].provider, "CUTLUY")
  assert.equal(attempts[1].order_id, p.order_id)
  assert.equal((await q("select * from telegram_notifications")).length, 0)
  const { claimNotification } = await import("../src/telegram/bot.js")
  for (const chat of ["123", "-987", "123", "-987"])
    await q(
      "insert into telegram_notifications(order_id,chat_id) values ($1,$2) on conflict do nothing",
      o.id,
      chat,
    )
  assert.equal((await q("select * from telegram_notifications")).length, 2)
  assert.deepEqual(await claimNotification(q, ["123", "-987"]), [])
  assert.equal(
    (await q("select * from telegram_notifications where status='queued'"))
      .length,
    2,
  )

  // A failed second attempt must not trigger fulfillment or erase the first.
  await q("update payments set external_id=null where id=$1",p.id)
  await q("update payments set external_id='isolated',requested_at=now() where transaction_id=$1", next)
  Object.assign(payment,{reference_id:next,status:"failed"})
  assert.equal(await notify("payment.failed",payment),204)
  assert.equal(await notify("payment.failed",payment),204)
  assert.equal((await q("select payment_status from orders where id=$1",o.id))[0].payment_status,"FAILED")
  assert.deepEqual(await claimNotification(q, ["123","-987"]),[])
  const third = await retryPayment(guest,o.id,next)
  assert.equal((await q("select * from payments where order_id=$1",o.id)).length,3)
  // Clear the deliberately invalid queue in this isolated memory database.
  await q("delete from telegram_notifications where order_id=$1", o.id)
  // Production policy requires both the authenticated GET and a signed event.
  await q("update payments set external_id=null where transaction_id=$1", next)
  await q("update payments set external_id='isolated',requested_at=now() where transaction_id=$1", third)
  Object.assign(payment, { reference_id: third, status: "paid", approved_at: new Date().toISOString() })
  const { reconcile } = await import("../src/payments/aba.js")
  await reconcile(third, true)
  assert.equal((await q("select payment_status from orders"))[0].payment_status, "PENDING")
  const approvalReads = gets
  await reconcile(third)
  assert.equal(gets, approvalReads)
  const statusUrl = new URL("payments/" + o.id + "/status", apiRoot)
  const guestStatus = async () => (await real(statusUrl, { headers: { "X-Guest-Key": guestKey } })).json()
  assert.equal((await guestStatus()).awaiting_webhook, true)
  const waiting = await (await verify()).json()
  assert.equal(waiting.providerStatus,"PAID")
  assert.equal(waiting.verified,false)
  assert.match(waiting.reason,/signed completion/)
  assert.equal(await notify("payment.completed", payment, true), 401)
  assert.deepEqual(await claimNotification(q, ["123", "-987"]), [])
  assert.equal(await notify("payment.completed", payment), 204)
  assert.equal(await notify("payment.completed", payment), 204)
  assert.equal((await q("select payment_status from orders"))[0].payment_status, "PAID")
  const byProvider = await (await real(providerUrl, {headers:{"X-Guest-Key":guestKey}})).json()
  assert.equal(byProvider.payment_status, "PAID")
  assert.ok(byProvider.verified_at)
  assert.equal(byProvider.order_id, o.id)
  const resolved = await guestStatus()
  const summary = await (await real(new URL("orders/"+o.id+"/status",apiRoot),{headers:{"X-Guest-Key":guestKey}})).json()
  assert.equal(summary.payment_status,"PAID")
  assert.equal(summary.order_status,"PENDING")
  assert.equal(summary.delivery_status,"PENDING")
  assert.equal(resolved.payment_status, "PAID")
  assert.ok(resolved.verified_at)
  assert.equal(resolved.awaiting_webhook, false)
  // Replay after an older lookup-only receipt must only attach the missing evidence.
  await q("update payments set completed_event_at=null where transaction_id=$1", third)
  assert.equal(await notify("payment.completed", payment), 204)
  assert.ok((await q("select completed_event_at from payments where transaction_id=$1", third))[0].completed_event_at)
  assert.equal((await q("select * from telegram_notifications")).length, 2)
  const { deliverNotification } = await import("../src/telegram/bot.js")
  const messages = []
  const capture = async (chat, text) => {
    messages.push({ chat, text })
    if (chat === "-987" && messages.filter(m => m.chat === chat).length === 1)
      return { ok: false, parameters: { retry_after: 30 } }
    return { ok: true, result: { message_id: 10, chat: { id: Number(chat) } } }
  }
  await Promise.all(["123", "-987", "123"].map(chat => deliverNotification(chat, capture)))
  assert.equal(messages.length, 2)
  assert.deepEqual((await q("select chat_id,status from telegram_notifications order by chat_id")),
    [{ chat_id: "-987", status: "queued" }, { chat_id: "123", status: "sent" }])
  for (const {text} of messages) {
    assert.match(text, /^🎀 PINK ROBUX – NEW PAID ORDER/)
    assert.ok(text.includes("Roblox Username: @Roblox"))
    assert.ok(text.includes("Robux Package: 80"))
    assert.ok(text.includes("Roblox User ID: 1"))
    assert.ok(text.includes("Amount: $1.50"))
    assert.ok(text.includes("Payment Status: VERIFIED"))
    assert.ok(text.includes("Delivery Status: PENDING"))
    assert.ok(text.includes("Payment: CutLuy KHQR"))
    assert.ok(text.includes("Transaction ID: " + payment.id))
    assert.ok(text.includes(o.order_number))
    assert.ok(!text.includes(guestKey))
  }
  await q("update telegram_notifications set next_try=now() where status='queued'")
  await deliverNotification("-987", capture)
  await notify("payment.completed", payment)
  assert.equal((await q("select * from telegram_notifications where status='sent'")).length, 2)
  assert.deepEqual(await claimNotification(q, ["123", "-987"]), [])
})
