import { test } from "node:test"
import assert from "node:assert/strict"
import { randomUUID, createHmac } from "node:crypto"
import { handle } from "../supabase/functions/cutluy-webhook/index.ts"
import { cutLuyEndpoint } from "../src/payments/webhook-url.js"

test("Edge callback authenticates raw bytes and only forwards matching event fields", async t => {
  const secret = randomUUID()
  const project = "https://example.supabase.co"
  const endpoint = cutLuyEndpoint({SUPABASE_URL: project, CUTLUY_WEBHOOK_MODE: "supabase"})
  assert.equal(endpoint, project + "/functions/v1/cutluy-webhook")
  assert.equal(cutLuyEndpoint({PUBLIC_API_URL:"https://api.example.com"}), "https://api.example.com/api/webhooks/cutluy")
  const original = global.fetch
  t.after(() => { global.fetch = original })
  const writes = []
  global.fetch = async (url, options) => {
    assert.equal(url, project + "/rest/v1/rpc/receive_cutluy_event")
    writes.push(JSON.parse(options.body))
    return Response.json(true)
  }
  const post = async (data, age=0, extra="") => {
    const body = JSON.stringify(data)
    const time = Math.floor(Date.now()/1000) - age
    const mac = createHmac("sha256",secret).update(time+"."+body).digest("hex")
    return handle(new Request(endpoint,{method:"POST",body:body+extra,
      headers:{"X-CutLuy-Signature":"t="+time+",v1="+mac}}),secret,project,"test")
  }
  const event = {type:"payment.scanned",data:{payment:{
    id:"test",reference_id:"RBX12345",currency:"USD",amount:"1.50",status:"scanned"}}}
  assert.equal((await post(event,0," ")).status,401)
  assert.equal((await post(event,301)).status,401)
  assert.equal((await post({...event,type:"payment.completed"})).status,400)
  const ping = {type:"store.connection_check",nonce:"a".repeat(32)}
  assert.equal((await (await post(ping)).json()).nonce,ping.nonce)
  assert.equal(writes.length,0)
  assert.equal((await post(event)).status,204)
  assert.deepEqual(writes,[{event_type:event.type,payment_id:"test",reference:"RBX12345",currency_code:"USD",amount_usd:"1.50"}])
})

test("Render webhook uses its HTTPS origin when PUBLIC_API_URL is blank", () => {
  const env = {PUBLIC_API_URL:"", RENDER_EXTERNAL_URL:"https://shop.onrender.com/"}
  assert.equal(cutLuyEndpoint(env), "https://shop.onrender.com/api/webhooks/cutluy")
  assert.equal(cutLuyEndpoint({...env, PUBLIC_API_URL:"http://invalid.example"}), null)
  assert.equal(cutLuyEndpoint({...env, CUTLUY_WEBHOOK_MODE:"supabase"}), null)
})
