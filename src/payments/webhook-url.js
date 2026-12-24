import { storefrontOrigin } from "../storefront.js"

export function cutLuyEndpoint(env) {
  if (env.CUTLUY_WEBHOOK_MODE === "supabase") {
    if (!/^https:\/\/[a-z0-9]+\.supabase\.co$/.test(env.SUPABASE_URL || "")) return null
    return env.SUPABASE_URL + "/functions/v1/cutluy-webhook"
  }
  const origin = storefrontOrigin(env.PUBLIC_API_URL?.trim() || env.RENDER_EXTERNAL_URL)
  return origin ? origin + "/api/webhooks/cutluy" : null
}
