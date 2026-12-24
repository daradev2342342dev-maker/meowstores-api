// Read-only. Never send a probe message or expose Telegram response bodies.
import { env } from "../db.js"
let expires = 0,
  pending
export function connection(chats, force = false) {
  if (
    pending &&
    Date.now() < expires &&
    (!force || Date.now() < expires - 50000)
  )
    return pending
  expires = Date.now() + 60000
  pending = check(chats)
  return pending
}
async function check(chats) {
  const token = env.TELEGRAM_BOT_TOKEN
  if (!token || !chats.length) return "Setup required"
  const signal = AbortSignal.timeout(5000)
  async function read(method) {
    const response = await fetch(
      "https://api.telegram.org/bot" + token + "/" + method,
      { signal, redirect: "error" },
    )
    return response.ok && (await response.json()).ok === true
  }
  try {
    if (!(await read("getMe"))) return "Bot unavailable"
    for (const chat of chats) {
      if (!(await read("getChat?chat_id=" + encodeURIComponent(chat))))
        return chat.startsWith("-")
          ? "Group unavailable"
          : "Private chat unavailable"
    }
    return "Bot and configured chats reachable"
  } catch {
    return "Connection check unavailable"
  }
}
