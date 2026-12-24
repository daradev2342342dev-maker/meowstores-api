export function cutLuyEndpoint(env) {
  if (env.CUTLUY_WEBHOOK_MODE === "supabase") {
    if (!/^https:\/\/[a-z0-9]+\.supabase\.co$/.test(env.SUPABASE_URL || "")) return null
    return env.SUPABASE_URL + "/functions/v1/cutluy-webhook"
  }
  if (env.PUBLIC_API_URL?.startsWith("https://"))
    return env.PUBLIC_API_URL + "/api/webhooks/cutluy"
  return null
}
