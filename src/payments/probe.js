import { env } from "../db.js"
const result = (status, reason, code) => ({ status, reason, code })
const request = (url, headers) =>
  fetch(url, {
    headers,
    redirect: "error",
    signal: AbortSignal.timeout(5500),
  })

export async function checkKey(key) {
  if (!key?.trim())
    return result("NOT_CONFIGURED", "Set CUTLUY_API_KEY.", "MISSING_KEY")
  try {
    const r = await request("https://cutluy.com/v1/usage", {
      Authorization: "Bearer " + key.trim(),
    })
    if (!r.ok)
      return result(
        "ERROR",
        [401, 403].includes(r.status)
          ? "CutLuy rejected the API key."
          : "CutLuy usage check returned HTTP " + r.status + ".",
        [401, 403].includes(r.status)
          ? "INVALID_KEY"
          : r.status === 402
            ? "QUOTA_EXCEEDED"
            : r.status === 429
              ? "RATE_LIMITED"
              : "PROVIDER_UNAVAILABLE",
      )
    const data = await r.json()
    if (data?.remaining != null && Number(data.remaining) <= 0)
      return result(
        "ERROR",
        "CutLuy transaction quota exhausted.",
        "QUOTA_EXCEEDED",
      )
    if (!data || (!data.plan && data.used == null && data.remaining == null))
      return result("ERROR", "Unexpected usage response.")
    return result(
      "CONFIGURED",
      "API key accepted by CutLuy. No charge created.",
    )
  } catch (error) {
    return result(
      "ERROR",
      "CutLuy did not return a valid response within the timeout.",
      error.name === "TimeoutError" ? "PROVIDER_TIMEOUT" : "NETWORK_ERROR",
    )
  }
}

let pending,
  cached,
  checked = 0
export async function providerProbe(force = false) {
  if (pending) return pending
  const age = Date.now() - checked
  if (
    cached &&
    age < (!force && cached.status === "CONFIGURED" ? 60000 : 10000)
  )
    return cached
  pending = checkKey(env.CUTLUY_API_KEY)
    .then((data) => {
      checked = Date.now()
      cached = data
      return data
    })
    .finally(() => {
      pending = null
    })
  return pending
}
