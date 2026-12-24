import bcrypt from "bcrypt"
import { createHash } from "node:crypto"
import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { PGlite } from "@electric-sql/pglite"
process.env.ABA_MERCHANT_ID = "local-test"
process.env.PAYMENT_PROVIDER = "aba"
process.env.NODE_ENV = "test"
process.env.DATABASE_URL = ""
process.env.TELEGRAM_WEBHOOK_SECRET = "test".repeat(10)
process.env.TELEGRAM_ADMIN_IDS = "123"
process.env.TELEGRAM_BOT_TOKEN = ""
process.env.CUTLUY_API_KEY = ""
process.env.CUTLUY_WEBHOOK_SECRET = ""
process.env.CUTLUY_WEBHOOK_MODE = "express"
process.env.PUBLIC_API_URL = "https://api.example.test"
process.env.FRONTEND_URL = ""
const { app } = await import("../src/server.js")
const { q, close, canDeliver, khqrSchemaReady } = await import("../src/db.js")
const {
  applyCloseResponse,
  closedByPayway,
  callbackSignature,
  sign,
  secure,
  verifiedStatus,
} = await import("../src/payments/aba.js")
test("Only the matching PayWay close response confirms cancellation", () => {
  const p = { transaction_id: "RBX10001", merchant_id: "shop" }
  const status = { code: "00", tran_id: p.transaction_id }
  for (const invalid of [
    null,
    {},
    { status: { code: "00" } },
    { status: { ...status, code: "01" } },
    { status: { ...status, tran_id: "RBX10002" } },
    { merchant_id: "other", status },
    { status, data: { payment_status: "PENDING" } },
  ])
    assert.equal(closedByPayway(invalid, p, "shop"), false)
  assert(closedByPayway({ status }, p, "shop"))
  for (const state of [
    "EXPIRED",
    "CANCELLED",
    "FAILED",
    "PENDING",
    "CLOSED",
    "UNKNOWN",
  ]) {
    assert.equal(
      verifiedStatus({ status, data: { payment_status: state } }, p, "shop"),
      state === "CLOSED"
        ? "CANCELLED"
        : state === "UNKNOWN"
          ? "PENDING"
          : state,
    )
  }
})
test("Manual fulfillment state transitions", () => {
  assert.equal(canDeliver("PAID", "PAID", "PROCESSING"), true)
  assert.equal(canDeliver("PAID", "PROCESSING", "COMPLETED"), true)
  assert.equal(canDeliver("PAID", "PAID", "COMPLETED"), false)
  assert.equal(canDeliver("REFUNDED", "PROCESSING", "COMPLETED"), false)
  assert.equal(canDeliver("PAID", "COMPLETED", "PROCESSING"), false)
})
test("Callback authentication and rejection of inconsistent payment records", () => {
  const key = "test-only"
  assert(
    secure(
      callbackSignature({ tran_id: "A", status: 0 }, key),
      sign(["0A"], key),
    ),
  )
  assert(
    !secure(
      callbackSignature({ tran_id: "B", status: 0 }, key),
      sign(["0A"], key),
    ),
  )
  const payment = { amount: "4.50", transaction_id: "RBX10002" }
  const status = { code: "00", tran_id: payment.transaction_id }
  for (const fields of [
    { merchant_id: "wrong" },
    { tran_id: "RBX99999" },
    { payment_currency: "KHR" },
    { original_amount: 1 },
    { payment_amount: "4.51" },
    { refund_amount: 1 },
    { payment_status_code: 1 },
  ]) {
    assert.throws(() =>
      verifiedStatus(
        {
          status,
          data: {
            payment_status: "APPROVED",
            payment_currency: "USD",
            payment_status_code: 0,
            original_amount: 4.5,
            payment_amount: 4.5,
            refund_amount: 0,
            ...fields,
          },
        },
        payment,
        "shop",
      ),
    )
  }
  assert.throws(() =>
    verifiedStatus(
      { status: { ...status, tran_id: "other" }, data: {} },
      payment,
      "shop",
    ),
  )
  assert.equal(
    verifiedStatus(
      { status, data: { payment_status: "PENDING" } },
      payment,
      "shop",
    ),
    "PENDING",
  )
})
test("API accounts, isolation, permissions, products, unpaid delivery guard and revocation", async (t) => {
  const server = app.listen(0, "127.0.0.1")
  await new Promise((resolve) => server.once("listening", resolve))
  t.after(async () => {
    server.close()
    await close()
  })
  for (const path of ["/api", "/api/"]) {
    const response = await fetch("http://127.0.0.1:" + server.address().port + path, { redirect: "manual" })
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), {
      service: "Meow Store API", health: "/api/health", products: "/api/products",
    })
  }
  const origin = "http://127.0.0.1:" + server.address().port
  for (const path of ["/payment", "/api/payment", "/api/payment/"]) {
    const response = await fetch(origin + path, {redirect:"manual"})
    assert.equal(response.status, 200)
    const info = await response.json()
    assert.equal(typeof info.checkout, "boolean")
    assert.equal(info.products, "/api/products")
  }
  assert.equal((await fetch(origin + "/api/payment?id=invalid")).status, 400)
  for (const [path,status,screen] of [
    ["admin/system/health",401,"/admin"],
    ["admin/system/verify-cutluy",401,"/admin"],
    ["admin/telegram/status",401,"/admin/telegram"],
    ["payments/cutluy/status/example",403,"/payment-status"],
  ]) {
    const url = origin + "/api/" + path
    const page = await fetch(url,{headers:{Accept:"text/html"}})
    assert.equal(page.status,status)
    assert.ok((await page.text()).includes(screen))
    const denied = await fetch(url,{method:path.endsWith("verify-cutluy")?"POST":"GET"})
    assert.equal(denied.status,status)
    assert.equal((await denied.json()).code,status===401?"STAFF_SESSION_REQUIRED":"ORDER_ACCESS_REQUIRED")
  }
  const protectedUrl = origin + "/api/payment?id=00000000-0000-4000-8000-000000000001"
  assert.equal((await fetch(protectedUrl)).status, 403)
  const call = async (
    path,
    method = "GET",
    body,
    token,
    code = 200,
    headers = {},
  ) => {
    const r = await fetch(
      "http://127.0.0.1:" + server.address().port + "/api/" + path,
      {
        method,
        body: method === "GET" ? undefined : JSON.stringify(body),
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer " + token,
          ...headers,
        },
      },
    )
    const text = await r.text()
    assert.equal(r.status, code, path + " " + text.slice(0, 150))
    return text.startsWith("{") || text.startsWith("[")
      ? JSON.parse(text)
      : null
  }
  const body = { email: "owner@example.test", password: "staffpassword" }
  assert.deepEqual(await call("supabase"), { database: "local", connected: false })
  assert.equal((await call("login")).method, "POST")
  for (const path of ["login", "admin"]) {
    const nav = await fetch(origin + "/api/" + path, {headers:{accept:"text/html"}, redirect:"manual"})
    assert.equal(nav.status, 302)
    assert.equal(nav.headers.get("location"), "/admin")
  }
  await call("admin", "GET", null, null, 401)
  await call("auth/register", "POST", body, null, 404)
  await call("auth/login", "POST", body, null, 404)
  await call("admin/dashboard", "GET", null, null, 401)
  const [{ id }] = await q(
    "insert into profiles(email) values($1) returning id",
    body.email,
  )
  await q(
    "insert into credentials values($1,$2)",
    id,
    await bcrypt.hash(body.password, 10),
  )
  await call("staff/login", "POST", body, null, 403)
  await call("login", "POST", body, null, 403)
  await q("update profiles set role='admin' where id=$1", id)
  const login = await call("login", "POST", body)
  assert.equal((await call("admin", "GET", null, login.token)).role, "admin")
  await call("staff/logout", "POST", {}, login.token, 204)
  await call("admin", "GET", null, login.token, 401)
  const a = await call("staff/login", "POST", body)
  const secret = "a".repeat(64),
    guest = { "x-guest-key": secret },
    other = { "x-guest-key": "b".repeat(64) }
  await call(
    "tickets",
    "POST",
    { subject: "Support", message: "Private" },
    null,
    201,
    guest,
  )
  assert.equal((await call("tickets", "GET", null, null, 200, other)).length, 0)
  assert.equal((await call("tickets", "GET", null, null, 200, guest)).length, 1)
  const get = (p) => call(p, "GET", null, a.token)
  await call("admin/system/health","GET",null,null,401)
  await call("admin/system/verify-cutluy","POST",{},null,401)
  const health = await get("admin/system/health")
  assert.equal(health.cutluy.status,"NOT_CONFIGURED")
  assert.equal(health.cutluyWebhook.status,"NOT_CONFIGURED")
  assert.equal(health.cutluyWebhook.endpoint,"https://api.example.test/api/webhooks/cutluy")
  assert.equal(health.cutluyWebhook.lastSignedEventAt,null)
  assert.equal(health.database.status,"HEALTHY")
  assert.equal(health.telegram.status,"NOT_CONNECTED")
  assert.equal(health.supabase.status,"ERROR")
  assert.equal(health.checkedAt,(await get("admin/system/health")).checkedAt)
  assert.equal((await call("admin/system/verify-cutluy","POST",{},a.token,503)).status,"NOT_CONFIGURED")
  await call("admin/system/verify-cutluy","POST",{status:"PAID"},a.token,400)
  await call("admin/system/verify-cutluy","POST",{order_id:"00000000-0000-4000-8000-000000000001"},a.token,404)
  assert.equal((await get("admin/dashboard"))[0].customers, 1)
  await call("admin/telegram/status", "GET", null, null, 401)
  assert.deepEqual((await get("admin/telegram/status")).deliveries, [])
  const products = await get("products")
  assert.deepEqual(
    products.map((p) => [p.robux_amount, Number(p.total), p.discount]),
    [
      [10, 0.15, 0],
      [25, 0.28, 0],
      [50, 0.48, 0],
      [80, 0.75, 0],
      [100, 0.9, 0],
      [200, 1.7, 0],
      [300, 2.55, 0],
      [500, 4.15, 0],
      [800, 6.55, 0],
      [1000, 8.2, 0],
      [10000, 82.25, 0],
    ],
  )
  const product = products.find((p) => p.robux_amount === 80)
  await call(
    "admin/products/" + product.id,
    "PUT",
    { ...product, price: 2.99, discount: 10 },
    a.token,
    204,
  )
  assert.equal(Number((await get("products/" + product.id)).total), 2.69)
  const endpoint = "roblox/check-username"
  const check = (username, status = 200) =>
    call(endpoint, "POST", { username }, null, status)
  assert.equal((await check("bad!", 400)).verified, false)
  const original = global.fetch
  let calls = 0,
    mode = "unknown"
  t.after(() => {
    global.fetch = original
  })
  global.fetch = async (url, opts) => {
    if (url.startsWith("http://127.")) return original(url, opts)
    if (url.startsWith("https://users.roblox.com/")) {
      calls++
      if (mode === "down") return new Response("", { status: 503 })
      return Response.json({
        data:
          mode === "unknown"
            ? []
            : [
                {
                  id: mode === "changed" ? 2 : 1,
                  name: "Roblox",
                  displayName: "Roblox",
                },
              ],
      })
    }
    assert(url.startsWith("https://thumbnails.roblox.com/"))
    return Response.json({
      data: [
        {
          targetId: mode === "changed" ? 2 : 1,
          state: mode === "pending" ? "Pending" : "Completed",
          imageUrl: "https://tr.rbxcdn.com/avatar",
        },
      ],
    })
  }
  assert.equal((await check("missing", 404)).verified, false)
  mode = "down"
  assert.equal((await check("Roblox", 503)).verified, false)
  mode = "pending"
  assert.equal((await check("Roblox", 503)).verified, false)
  mode = "ok"
  const verified = await check("Roblox")
  const before = calls
  await check(" @roblox ")
  assert.equal(calls, before)
  const order = {
    product_id: product.id,
    total: 2.69,
    username: "Roblox",
    roblox_id: "1",
    verification: verified.verification,
  }
  const submit = (body, code) => call("orders", "POST", body, null, code, guest)
  await submit({ ...order, quantity: 0 }, 400)
  await submit({ ...order, quantity: 999999 }, 409)
  await submit({ ...order, total: 0.01 }, 409)
  await submit({ ...order, verification: "forged" }, 409)
  await submit({ ...order, roblox_id: "2" }, 409)
  mode = "changed"
  await submit(order, 409)
  mode = "down"
  await submit(order, 503)
  assert.equal((await get("admin/orders")).length, 0)
  mode = "ok"
  const saved = await submit({ ...order, roblox_display_name: "tampered" }, 201)
  const auth = { "x-order-code": saved.access_code }
  const retryHeaders = {...guest, "Idempotency-Key":"c".repeat(64)}
  const again = await call("orders","POST",order,null,201,retryHeaders)
  const recovered = await call("orders","POST",order,null,201,retryHeaders)
  assert.equal(again.transaction_id,again.order_number)
  assert.equal(again.provider,"ABA PAYWAY")
  assert.equal(recovered.transaction_id,again.transaction_id)
  assert.equal(recovered.provider,again.provider)
  assert.equal(recovered.id,again.id)
  assert.equal(recovered.access_code,again.access_code)
  assert.equal(recovered.reused,true)
  assert.notEqual(saved.access_code, again.access_code)
  const lookup = { order_number: saved.order_number }
  await call("orders/track", "POST", lookup, null, 403)
  await call("orders/track", "POST", lookup, null, 404, {"x-order-code":again.access_code})
  assert.deepEqual(await call("orders/track", "POST", lookup, null, 200, auth), {id:saved.id})
  await call("orders/"+saved.id+"/status", "GET", null, null, 403)
  await call("orders/"+again.id+"/status", "GET", null, null, 404, auth)
  const summary = await call("orders/"+saved.id+"/status", "GET", null, null, 200, auth)
  assert.equal(summary.order_status,"PENDING")
  assert.equal(summary.payment_status,"PENDING")
  await call("orders/" + saved.id, "GET", null, null, 200, auth)
  await call("orders/" + saved.id, "GET", null, null, 404, guest)
  await call("orders/" + again.id, "GET", null, null, 404, auth)
  await call("payments/" + again.id + "/status", "GET", null, null, 404, auth)
  await call(
    "payments/aba/create",
    "POST",
    { order_id: again.id },
    null,
    409,
    auth,
  )
  await call(
    "payments/aba/create",
    "POST",
    { order_id: saved.id },
    null,
    503,
    auth,
  )
  await call("admin/orders", "GET", null, null, 401, auth)
  const [stored] = await q("select * from orders where id=$1", saved.id)
  assert.equal(stored.user_id, null)
  assert(!JSON.stringify(stored).includes(saved.access_code))
  const record = await call("orders/" + saved.id, "GET", null, null, 200, auth)
  assert.equal(record.payment_status, "PENDING")
  assert(!("access_code_hash" in record))

  assert(record.roblox_verified && record.roblox_verified_at)
  assert.equal(record.roblox_display_name, "Roblox")
  assert.equal(String(record.roblox_user_id), "1")
  assert.equal(record.roblox_avatar_url, verified.user.avatarUrl)
  const [adminOrder] = await get("admin/orders")
  assert.equal(adminOrder.roblox_verified, true)
  const firstPage = await get("admin/orders?page=1&search=roblox&payment=PENDING")
  assert.equal(firstPage.items[0].id, adminOrder.id)
  assert.equal(firstPage.hasMore, false)
  assert.deepEqual((await get("admin/orders?page=2")).items, [])
  assert.deepEqual((await get("admin/orders?page=1&source=local")).items, [])
  await assert.rejects(
    q("update orders set roblox_username='other' where id=$1", saved.id),
  )
  await assert.rejects(q("update orders set roblox_id=2 where id=$1", saved.id))
  const action = { order_id: saved.id, transaction_id: saved.order_number }
  const post = (path, status, headers = auth) =>
    call("payments/aba/" + path, "POST", action, null, status, headers)
  await post("cancel", 409, other)
  assert.equal((await post("cancel", 200)).payment_status, "PENDING")
  await post("retry", 409)
  const [attempt] = await q(
    "select * from payments where order_id=$1",
    saved.id,
  )
  assert.equal(await applyCloseResponse(attempt, null), false)
  const closeResult = { status: { code: "00", tran_id: saved.order_number } }
  await applyCloseResponse(attempt, closeResult)
  await applyCloseResponse(attempt, closeResult)
  assert.equal(
    (await call("orders/" + saved.id, "GET", null, null, 200, auth))
      .payment_status,
    "CANCELLED",
  )
  await post("retry", 409, other)
  const [first, second] = await Promise.all([
    post("retry", 200),
    post("retry", 200),
  ])
  assert.equal(first.transaction_id, second.transaction_id)
  assert.notEqual(first.transaction_id, saved.order_number)
  await post("cancel", 409)
  await applyCloseResponse(attempt, closeResult)
  const current = await call("orders/" + saved.id, "GET", null, null, 200, auth)
  assert.equal(current.transaction_id, first.transaction_id)
  assert.equal(current.payment_status, "PENDING")
  assert.equal(current.roblox_user_id, record.roblox_user_id)
  assert.equal(current.product_id, record.product_id)
  assert.equal(current.total_price, record.total_price)
  assert.equal(
    (await q("select * from payments where order_id=$1", saved.id)).length,
    2,
  )
  assert.equal(
    (
      await q(
        "select * from payments where current_attempt and order_id=$1",
        saved.id,
      )
    ).length,
    1,
  )
  assert.equal((await q("select * from telegram_notifications")).length, 0)
  global.fetch = original
  const [o] = await q(
    "insert into orders(guest_key,roblox_username,roblox_id,product_id,robux_amount,total_price,internal_notes) values($1,'Roblox',1,$2,80,2.69,'private') returning *",
    createHash("sha256").update(secret).digest("hex"),
    product.id,
  )
  await q(
    "insert into payments(order_id,transaction_id,amount) values($1,$2,$3)",
    o.id,
    o.order_number,
    o.total_price,
  )
  await call("orders/" + o.id, "GET", null, a.token, 404, other)
  await call("payments/" + o.id + "/status", "GET", null, null, 404, other)
  await call("orders", "GET", null, null, 404, guest)
  const own = await call("orders/" + o.id, "GET", null, null, 200, guest)
  assert(!("internal_notes" in own))
  await call("orders/" + o.id + "/access-code", "POST", {}, null, 404, other)
  const legacy = await call(
    "orders/" + o.id + "/access-code",
    "POST",
    {},
    null,
    200,
    guest,
  )
  await call("orders/" + o.id, "GET", null, null, 200, { "x-order-code": legacy.access_code })
  await call("orders/" + o.id + "/access-code", "POST", {}, null, 404, guest)
  assert.equal((await get("admin/orders"))[0].internal_notes, "private")
  for (const status of ["PROCESSING", "COMPLETED", "CANCELLED"])
    await call(
      "admin/orders/" + o.id + "/status",
      "PUT",
      { status },
      a.token,
      409,
    )
  await call(
    "admin/orders/" + o.id + "/status",
    "PUT",
    { delivery_notes: "Contact support" },
    a.token,
    204,
  )
  await call(
    "payments/aba/callback",
    "POST",
    { tran_id: o.order_number, status: 0 },
    null,
    401,
  )
  await call("telegram/webhook", "POST", {}, null, 401)
  await call(
    "telegram/webhook",
    "POST",
    { message: { from: { id: 456 }, text: "/complete " + o.order_number } },
    null,
    204,
    { "x-telegram-bot-api-secret-token": process.env.TELEGRAM_WEBHOOK_SECRET },
  )
  assert.equal((await get("admin/orders"))[0].payment_status, "PENDING")
  assert.equal((await q("select * from telegram_notifications")).length, 0)
  assert.equal((await get("admin/logs")).length, 2)
  assert.equal((await get("staff/me")).role,"admin")
  assert.equal((await get("admin/orders?page=1&search="+saved.id)).items[0].id,saved.id)
  assert.deepEqual((await get("admin/orders?page=1&payment=SCANNED")).items,[])
  assert.deepEqual(await get("admin/reviews"),[])
  await call("admin/reviews","GET",null,null,401)
  await call("admin/reviews/"+saved.id,"PUT",{is_visible:false},a.token,409)
  await call("reviews","POST",{order_id:saved.id,rating:5,comment:"Unpaid"},null,400,auth)
  await call("reviews","POST",{order_id:saved.id,rating:6,comment:"Invalid"},null,400,auth)
  assert.deepEqual(await get("reviews"),[])
  const ticket = (await get("admin/tickets"))[0]
  await call("admin/tickets/"+ticket.id,"PUT",{reply:"Please check again"},a.token,204)
  assert.equal((await call("tickets","GET",null,null,200,guest))[0].status,"ANSWERED")
  const me = (await get("admin/customers")).find(p=>p.email===body.email)
  await call("admin/customers/"+me.id,"PUT",{role:"customer"},a.token,400)
  await call("admin/settings","PUT",{setting_key:"store",setting_value:"offline"},a.token,400)
  await call("admin/settings","PUT",{setting_key:"store",setting_value:"open"},a.token,204)
  await call("admin/image","POST",{},a.token,400)
  await call("admin/orders/"+saved.id+"/check","POST",{},null,401)
  const pkg = {price:2,discount:0,robux_amount:987,image_url:"/coin.svg",is_active:true}
  await call("admin/products","POST",pkg,a.token,204)
  const added = (await get("admin/products")).find(p=>p.robux_amount===987)
  assert.equal((await get("products/"+added.id)).currency,"USD")
  await call("admin/products/"+added.id,"DELETE",{},a.token,204)
  await call("products/"+added.id,"GET",null,null,404)
  await call("payments/aba/callback","POST",{},null,401)
  await call("payments/aba/create","POST",{},null,400,auth)
  await call("payments/retry","POST",{},null,400,auth)
  await call("payments/cutluy/create","POST",{},null,400,auth)
  await call("payments/cutluy/status/invalid","GET",null,null,404,auth)
  await call("payments/"+again.id+"/session","GET",null,null,404,auth)
  const availability = () => call("payments/availability")
  const setting=(setting_key,setting_value,status=204,token=a.token)=>
    call("admin/settings","PUT",{setting_key,setting_value},token,status)
  assert.equal((await availability()).available,false)
  assert.equal((await get("admin/system/health")).payments.settings.store,"open")
  assert.equal((await call("payments/availability?product_id="+added.id)).code,"PRODUCT_UNAVAILABLE")
  await setting("checkout_enabled","false",401,null)
  await setting("checkout_enabled","false")
  assert.equal((await availability()).code,"CHECKOUT_DISABLED")
  assert.equal((await call("orders","POST",{},null,503,guest)).reason,"CHECKOUT_DISABLED")
  await setting("checkout_enabled","true",409)
  await setting("payment_maintenance","true")
  assert.equal((await availability()).code,"MAINTENANCE")
  await setting("store","closed")
  assert.equal((await availability()).code,"STORE_CLOSED")
  await setting("store","open",409)
  await setting("cutluy_enabled","false")
  await setting("cutluy_enabled","true",409)
  const report=await get("admin/system/health")
  assert.equal(report.checkout,false)
  assert.equal(report.payments.settings.cutluy_enabled,"false")
  assert.equal(report.payments.settings.payment_maintenance,"true")
  assert.ok((await get("admin/logs")).some(r=>r.details?.data?.setting_key==="checkout_enabled"))
  await call("staff/logout", "POST", {}, a.token, 204)
  await call("staff/me", "GET", null, a.token, 401)
})
test("Supabase migration with isolated auth and storage schemas and unprivileged roles", async (t) => {
  const db = new PGlite()
  t.after(() => db.close())
  await db.exec(
    "create role anon;create role authenticated;create role service_role;create schema auth;create schema storage;create table auth.users(id uuid primary key,email text);create function auth.uid() returns uuid language sql as $$select current_setting('test.uid')::uuid$$;create table storage.buckets(id text primary key,name text,public boolean,file_size_limit bigint,allowed_mime_types text[]);",
  )
  const bundle = readFileSync(
    new URL("../database/supabase-fresh.sql", import.meta.url),
    "utf8",
  )
  const schema = readFileSync(
    new URL("../database/schema.sql", import.meta.url),
    "utf8",
  )
  for (const [, file] of schema.matchAll(/^\\ir (\S+)/gm))
    assert(
      bundle.includes(
        readFileSync(
          new URL("../database/" + file, import.meta.url),
          "utf8",
        ),
      ),
      file + " is out of date in supabase-fresh.sql",
    )
  const read = async (sql) => (await db.query(sql)).rows
  assert.equal(await khqrSchemaReady(read), false)
  const { databaseState, installFresh } = await import("../src/setup-lib.js")
  assert.equal(await databaseState(read), "fresh")
  await installFresh(read, (sql) => db.exec(sql))
  for (const file of ["014_store_fields.sql","015_staff_views.sql","016_provider_checks.sql","017_edge_events.sql","018_checkout_controls.sql"]) {
    await db.exec(readFileSync(new URL("../database/migrations/"+file,import.meta.url),"utf8"))
  }
  await read("select payment_id,attempt_number,status,error_message from payment_attempts limit 0")
  await read("select order_id,updated_at from tickets limit 0")
  assert.equal(await databaseState(read), "existing")
  await assert.rejects(
    installFresh(read, (sql) => db.exec(sql)),
    /Existing/,
  )
  assert.equal(await khqrSchemaReady(read), true)
  await db.exec(
    "insert into auth.users values(gen_random_uuid(),'a@example.test'),(gen_random_uuid(),'b@example.test');select set_config('test.uid',(select id::text from auth.users limit 1),false);set role authenticated;",
  )
  assert.equal((await db.query("select * from profiles")).rows.length, 1)
  await assert.rejects(db.query("update profiles set role='admin'"))
  await assert.rejects(db.query("select internal_notes from orders"))
  await assert.rejects(db.query("select * from payments"))
  await assert.rejects(db.query("select * from cutluy_events"))
  await assert.rejects(db.query("select * from telegram_notifications"))
  await assert.rejects(db.query("select * from meow_private.local_order_history"), /permission denied/)
  await assert.rejects(db.query("select public.receive_cutluy_event('payment.completed','x','x',1,'USD')"), /permission denied/)
  await db.exec("reset role; alter table auth.users add column email_confirmed_at timestamptz")
  const { syncBatch } = await import("../src/order-history.js")
  const run = async (sql,...params) => (await db.query(sql,params)).rows
  await db.exec("create table history_checkpoints(project text,id uuid,updated_at timestamptz,primary key(project,id))")
  await run(`insert into orders(guest_key,roblox_username,roblox_id,product_id,robux_amount,total_price,internal_notes)
    select repeat('e',64),'Roblox',1,id,robux_amount,price,'private' from products limit 1`)
  await assert.rejects(syncBatch(run, async () => {throw Error("offline")}, "store"), /offline/)
  const duringUpload = async (sql,data) => {
    assert.deepEqual(Object.keys(JSON.parse(data)[0]).sort(),
      ["created_at","id","order_number","order_status","payment_status","roblox_user_id","roblox_username","roblox_verified","robux_amount","total_price","updated_at"])
    await run(sql,data)
    await run("update orders set payment_status='EXPIRED',order_status='CANCELLED',updated_at=updated_at+interval '1 microsecond'")
  }
  assert.equal(await syncBatch(run,duringUpload,"store"),1)
  assert.equal(await syncBatch(run,run,"store"),1)
  assert.equal(await syncBatch(run,run,"store"),0)
  const historyMigration = readFileSync(
    new URL("../database/migrations/011_local_order_history.sql", import.meta.url),
    "utf8",
  )
  const beforeRerun = await read("select * from meow_private.local_order_history")
  await db.exec(historyMigration)
  await db.exec(historyMigration)
  assert.deepEqual(await read("select * from meow_private.local_order_history"), beforeRerun)
  assert.equal((await read("select indexname from pg_indexes where schemaname='meow_private' and indexname='local_history_recent'")).length, 1)
  assert.deepEqual(await read("select payment_status,order_status from meow_private.local_order_history"),
    [{payment_status:"EXPIRED",order_status:"CANCELLED"}])
  const viewSql = readFileSync(new URL("../database/migrations/012_all_orders.sql", import.meta.url), "utf8")
  await db.exec(viewSql)
  await read("select order_id, payment_status from public.payment_attempts")
  assert.deepEqual(await read("select source from public.all_orders"), [{source:"Supabase"}])
  await db.exec("update meow_private.local_order_history set id=gen_random_uuid()")
  assert.equal((await read("select * from public.all_orders")).length, 2)
  await assert.rejects(read("update public.all_orders set payment_status='PAID'"))
  for (const role of ["anon","authenticated","service_role"]) {
    await db.exec("set role " + role)
    await assert.rejects(read("select * from public.payment_attempts"), /permission denied/)
    await assert.rejects(read("select * from public.all_orders"), /permission denied/)
    await db.exec("reset role")
  }
  assert.equal((await read("select * from payments")).length,0)
  assert.equal((await read("select * from telegram_notifications")).length,0)
  const { grantFirstAdmin } = await import("../src/first-admin.js")
  const [owner, other] = await read("select id,email from auth.users order by email")
  const grant = (user) => db.transaction((conn) =>
    grantFirstAdmin(async (sql, ...params) => (await conn.query(sql, params)).rows,
      user.id, user.email))
  await assert.rejects(grant(owner), /confirmed profile/)
  await db.exec("update auth.users set email_confirmed_at=now()")
  await assert.rejects(grant({ ...owner, email: other.email }), /confirmed profile/)
  await grant(owner)
  await grant(owner)
  await assert.rejects(grant(other), /already exists/)
  assert.deepEqual(await read("select id from profiles where role='admin'"), [{id: owner.id}])
  assert.equal((await read("select * from admin_logs")).length, 1)
})

test("store switches and product eligibility fail closed independently",async()=>{
  const {paused} = await import("../src/payments/controls.js")
  const {catalogError} = await import("../src/payments/availability.js")
  const ready={store:"open",cutluy_enabled:"true",checkout_enabled:"true",payment_maintenance:"false"}
  assert.equal(paused(ready,"CUTLUY"),undefined)
  assert.equal(paused({...ready,store:"closed"},"CUTLUY"),"STORE_CLOSED")
  assert.equal(paused({...ready,checkout_enabled:"false"},"CUTLUY"),"CHECKOUT_DISABLED")
  assert.equal(paused({...ready,cutluy_enabled:"false"},"CUTLUY"),"CUTLUY_DISABLED")
  assert.equal(paused({...ready,cutluy_enabled:"false"},"ABA PAYWAY"),undefined)
  assert.equal(paused({...ready,payment_maintenance:"true"},"CUTLUY"),"MAINTENANCE")
  assert.equal(paused({},"CUTLUY"),"SETTINGS_MISSING")
  assert.equal(catalogError({active:0}),"NO_PRODUCTS")
  assert.equal(catalogError({active:1,usd:0}),"UNSUPPORTED_CURRENCY")
  assert.equal(catalogError({active:1,usd:1,available:0}),"INVALID_AMOUNT")
  assert.equal(catalogError({active:1,usd:1,available:1}),undefined)
})
