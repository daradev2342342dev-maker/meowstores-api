import "dotenv/config"
const {
  TELEGRAM_WEBHOOK_SECRET: secret_token,
  TELEGRAM_BOT_TOKEN: token,
  PUBLIC_API_URL: origin,
} = process.env
if (
  !token ||
  !secret_token ||
  !/^[a-zA-Z0-9_-]{32,256}$/.test(secret_token) ||
  !origin?.startsWith("https://")
)
  throw Error("Set bot token, webhook secret and public API origin")
const result = await fetch(
  "https://api.telegram.org/bot" + token + "/setWebhook",
  {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      url: origin + "/api/telegram/webhook",
      secret_token,
      allowed_updates: ["message"],
    }),
  },
)
  .then((r) => r.json())
  .catch(() => null)
if (!result?.ok) throw Error("Webhook registration failed")
console.log("Telegram webhook registered")
