// Deploy as cutluy-webhook with gateway JWT verification off.
// Requests are authenticated here using CutLuy's raw-body HMAC.
const events: Record<string, string> = {
  "payment.completed": "paid",
  "payment.scanned": "scanned",
  "payment.expired": "expired",
  "payment.failed": "failed",
}

export async function handle(req: Request, secret: string, project: string, key: string) {
  if (req.method !== "POST") return new Response(null, { status: 405 })
  if (!secret || !project || !key) return new Response(null, { status: 503 })
  const parts = Object.fromEntries((req.headers.get("X-CutLuy-Signature") || "")
    .split(",").map(part => part.trim().split("=")))
  const { t, v1 } = parts
  if (!/^\d{10}$/.test(t || "") || !/^[\da-f]{64}$/i.test(v1 || "") ||
      Math.abs(Date.now()/1000 - Number(t)) >= 300) return new Response(null, { status: 401 })
  const reader = req.body?.getReader()
  if (!reader) return new Response(null, { status: 400 })
  const raw = new Uint8Array(65536)
  let length = 0
  while (true) {
    const chunk = await reader.read()
    if (chunk.done) break
    if (length + chunk.value.length > raw.length) {
      await reader.cancel()
      return new Response(null, { status: 413 })
    }
    raw.set(chunk.value, length)
    length += chunk.value.length
  }
  const enc = new TextEncoder()
  const material = await crypto.subtle.importKey("raw", enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" }, false, ["verify"])
  const signature = Uint8Array.from(v1.match(/../g)!, (pair: string) => parseInt(pair, 16))
  const signed = new Uint8Array(11 + length)
  signed.set(enc.encode(t + "."))
  signed.set(raw.subarray(0, length), 11)
  if (!await crypto.subtle.verify("HMAC", material, signature, signed))
    return new Response(null, { status: 401 })
  let event
  try {
    event = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw.subarray(0, length)))
  } catch { return new Response(null, { status: 400 }) }
  if (event?.type === "store.connection_check" && /^[a-f0-9]{32}$/.test(event.nonce))
    return Response.json({ nonce: event.nonce })
  const p = event?.data?.payment
  if (!p || !Object.hasOwn(events, event.type) || p.status !== events[event.type] ||
      typeof p.id !== "string" || !/^[A-Za-z0-9_-]{1,160}$/.test(p.id) ||
      typeof p.reference_id !== "string" || !/^RBX\d+(R\d+)?$/.test(p.reference_id) ||
      p.currency !== "USD" || !["string","number"].includes(typeof p.amount) ||
      !/^\d+(\.\d{1,2})?$/.test(String(p.amount)) || Number(p.amount) <= 0)
    return new Response(null, { status: 400 })
  try {
    const response = await fetch(project + "/rest/v1/rpc/receive_cutluy_event", {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(8000),
      headers: { apikey: key, Authorization: "Bearer " + key, "Content-Type": "application/json" },
      body: JSON.stringify({ event_type: event.type, payment_id: p.id,
        reference: p.reference_id, amount_usd: p.amount, currency_code: p.currency }),
    })
    if (response.ok && await response.json() === true) return new Response(null, { status: 204 })
  } catch { /* Non-2xx asks the sender to retry without disclosing private data. */ }
  return new Response(null, { status: 503 })
}

if (typeof Deno !== "undefined") {
  Deno.serve((req: Request) => handle(req,
    Deno.env.get("CUTLUY_WEBHOOK_SECRET") || "",
    Deno.env.get("SUPABASE_URL") || "",
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || ""))
}
