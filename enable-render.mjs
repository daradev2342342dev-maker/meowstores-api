import { createHmac, randomBytes } from "node:crypto"
import { setTimeout as wait } from "node:timers/promises"
import { pathToFileURL } from "node:url"
import { existsSync, readFileSync } from "node:fs"
import { parseEnv } from "node:util"

const origin = "https://meowstores-api.onrender.com"
const endpoint = origin + "/api/webhooks/cutluy"
const render = "https://api.render.com/v1/services"
const repo = "https://github.com/daradev2342342dev-maker/meowstores-api"
class SetupError extends Error {}
function check(ok, message) {
  if (!ok) throw new SetupError(message)
}
export async function activate(key, secret, request = fetch, sleep = wait, report = console.log) {
  check(key?.trim() && secret?.trim() && key !== secret, "Two different keys are required.")
  const send = (url, options) => request(url, { ...options, redirect:"error", signal:AbortSignal.timeout(30000) })
  async function manage(path, method = "GET", body) {
    const r = await send(render + path, {
      method,
      headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
      body: body && JSON.stringify(body),
    })
    check(r.ok, "Render rejected the " + method + " request (HTTP " + r.status + "). Check service permissions.")
    if (method !== "PUT") return r.json()
  }
  async function publicRead(path) {
    const response = await send(origin + "/api/" + path, { cache:"no-store" })
    check(response.ok, "Store health check failed. Check the Render logs.")
    return response.json()
  }
  const state = () => publicRead("payment")
  const service = (await manage("?name=meowstores-api&type=web_service")).find(
    x => x.service?.serviceDetails?.url === origin)?.service
  check(service && /^srv-[a-zA-Z0-9-]+$/.test(service.id) && service.branch === "main" &&
    service.repo?.replace(/\.git$/, "") === repo, "No matching meowstores web service on the expected main branch. No changes made.")
  const prefix = "/" + service.id
  const put = (name, value) => manage(prefix + "/env-vars/" + name, "PUT", { value })
  async function deploy(deployMode) {
    const deployment = await manage(prefix + "/deploys", "POST", {deployMode})
    check(/^dep-[a-zA-Z0-9-]+$/.test(deployment.id), "Check the new deployment in Render.")
    for (let i=0;i<90;i++) {
      await sleep(8000)
      const {status} = await manage(prefix + "/deploys/" + deployment.id)
      if (status === "live") return
      check(!/failed|canceled|cancelled|deactivated/.test(status), "Deployment failed. Check Render events.")
    }
    throw new SetupError("Deployment timed out. Check Render before retrying.")
  }
  async function signedProbe() {
    const nonce = randomBytes(16).toString("hex")
    const body = JSON.stringify({type:"store.connection_check",nonce})
    const t = Math.floor(Date.now()/1000)
    const sig = createHmac("sha256",secret).update(t+"."+body).digest("hex")
    const r = await send(endpoint, {method:"POST",body,headers:{
      "Content-Type":"application/json","X-CutLuy-Signature":"t="+t+",v1="+sig,
    }})
    if (r.status === 401) return false
    check(r.ok && (await r.json()).nonce === nonce, "Signed webhook check failed. No sales activation.")
    return true
  }
  const before = await state()
  check(before.paymentProvider === "CUTLUY" && ["READY","SETUP_REQUIRED","SALES_PAUSED"].includes(before.checkoutState),
    "Check that the store is open and the latest CutLuy backend is deployed.")
  check((await publicRead("supabase")).connected === true, "Supabase is unavailable.")
  if (before.checkout) {
    check(await signedProbe(), "Checkout is already on but the signing key does not match. Check the endpoint in CutLuy.")
    return report("Checkout is already enabled. The signed check passed.")
  }
  // An older deployment can reject the signed probe or lack the public availability route.
  // Prepare the latest main build while sales are off, then verify that exact running API.
  if (before.checkoutState === "SETUP_REQUIRED" || !before.availability || !(await signedProbe())) {
    // Apply the signing key with new sales disabled first. Never copy the management key.
    report("Preparing the Express webhook with sales paused. Waiting for Render...")
    await put("AUTHORIZED_SALES","false")
    await put("PUBLIC_API_URL",origin)
    await put("CUTLUY_WEBHOOK_MODE","express")
    await put("CUTLUY_WEBHOOK_SECRET",secret)
    await deploy("build_and_deploy")
  }
  check(await signedProbe(), "Render could not verify the signing key. Sales remain paused.")
  const ready = await state()
  const gate = await publicRead("payments/availability")
  check(gate.provider === "cutluy" && gate.available === false && gate.code === "SALES_PAUSED",
    "Checkout blocked (" + (/^[A-Z_]{2,48}$/.test(gate.code) ? gate.code : "UNKNOWN") +
    "). Review Admin > Payment availability. Sales remain paused.")
  check(ready.checkoutState === "SALES_PAUSED" && !ready.checkout && ready.paymentProvider === "CUTLUY",
    "Additional settings are required. See Admin > Telegram > Finish KHQR setup.")
  check((await publicRead("supabase")).connected === true,"Supabase is unavailable.")
  // The echo checks routing, but only a signed payment event tests the merchant subscription.
  check(service.ownerId, "Missing Render workspace ID. Sales remain paused.")
  const start = new Date().toISOString()
  const params = new URLSearchParams({ownerId:service.ownerId, resource:service.id,
    startTime:start, text:"CutLuy event signature verified", limit:"20"})
  report("Now use Send test in CutLuy Dashboard > Webhooks for this URL. Waiting up to five minutes...")
  let received=false
  for(let i=0;i<60;i++) {
    await sleep(5000)
    const logs = await send("https://api.render.com/v1/logs?" + params, {headers:{Authorization:"Bearer " + key}})
    check(logs.ok, "Render log access is required to verify CutLuy delivery. Sales remain paused.")
    received = (await logs.json()).logs?.some(row =>
      Date.parse(row.timestamp) >= Date.parse(start) &&
      /^CutLuy event signature verified payment\.(completed|expired|scanned|failed)$/.test(row.message?.trim()))
    if(received) break
  }
  check(received && await signedProbe(), "No verified CutLuy delivery. Check your endpoint and signing key. Sales remain paused.")
  check((await state()).checkoutState === "SALES_PAUSED", "Store configuration changed. Review it before activating.")
  report("Signed CutLuy delivery verified. Enabling authorized sales and checking checkout...")
  await put("AUTHORIZED_SALES","true")
  await deploy("deploy_only")
  const after = await state()
  check(after.checkout && after.checkoutState === "READY" && after.paymentProvider === "CUTLUY" && await signedProbe(),
    "The final check did not pass. Review Render before taking payments.")
  report("Pay Now is enabled on meowstores-api.onrender.com. No order or payment was created.")
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const {ask, terminal} = await import("./src/terminal.js")
  const read = name => {
    const path = new URL("./" + name, import.meta.url)
    return existsSync(path) ? parseEnv(readFileSync(path,"utf8")) : {}
  }
  try {
    console.log("Meow Store | Enable live KHQR sales after signed verification")
    console.log("Register this exact URL in CutLuy Dashboard > Webhooks before continuing.")
    console.log(endpoint)
    const key = read(".env.render.local").RENDER_API_KEY?.trim() || await ask("Render API key", true)
    const secret = read(".env.render").CUTLUY_WEBHOOK_SECRET?.trim() || await ask("CutLuy signing secret from the registered endpoint", true)
    await activate(key,secret)
  } catch (e) {
    console.error(e instanceof SetupError ? e.message : "Setup interrupted. Check network connectivity and deployment status in Render.")
    process.exitCode = 1
  } finally { terminal.close() }
}
