import { readFileSync, writeFileSync, renameSync } from "node:fs"
import { createHmac, randomBytes } from "node:crypto"
import { parse } from "dotenv"
import { ask, terminal } from "./terminal.js"
import { setField } from "./setup-lib.js"
import { cutLuyEndpoint } from "./payments/webhook-url.js"

async function setup() {
  const path = new URL("../.env.supabase.local", import.meta.url)
  const source = readFileSync(path, "utf8").replaceAll("\r\n", "\n")
  const settings = parse(source)
  const endpoint = cutLuyEndpoint({...settings, CUTLUY_WEBHOOK_MODE: "supabase"})
  if (!endpoint || !settings.DATABASE_URL) throw Error()
  console.log("Use this CutLuy webhook endpoint", endpoint)
  console.log("Deploy cutluy-webhook with gateway JWT verification off. Set CUTLUY_WEBHOOK_SECRET in Edge Function Secrets first.")
  const secret = await ask("CutLuy signing secret for this endpoint", true)
  if (!secret) return
  const nonce = randomBytes(16).toString("hex")
  const body = JSON.stringify({type: "store.connection_check",nonce})
  const time = Math.floor(Date.now()/1000)
  const mac = createHmac("sha256",secret).update(time+"."+body).digest("hex")
  const response = await fetch(endpoint, {
    method: "POST", body, redirect: "error", signal: AbortSignal.timeout(15000),
    headers: { "Content-Type": "application/json", "X-CutLuy-Signature": "t="+time+",v1="+mac },
  })
  if (!response.ok || (await response.json()).nonce !== nonce) {
    console.log("Connection check failed. HTTP",response.status)
    throw Error()
  }
  let updated = setField(source, "CUTLUY_WEBHOOK_MODE", "supabase")
  updated = setField(updated, "CUTLUY_WEBHOOK_SECRET", secret)
  const temp = new URL("../.env.edge-"+nonce+".local",import.meta.url)
  writeFileSync(temp,updated,{flag:"wx",mode:0o600})
  renameSync(temp,path)
  console.log("Signed check passed. Saved webhook settings. Sales authorization unchanged. Restart the Supabase API and run npm run check:supabase.")
}
try {
  await setup()
} catch {
  console.error("No configuration saved. Check deployment, JWT setting and the signing secret.")
  process.exitCode = 1
} finally {
  terminal.close()
}
