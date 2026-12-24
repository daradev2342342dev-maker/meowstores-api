import { existsSync, readFileSync, writeFileSync, renameSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { randomBytes } from "node:crypto"
import { parse } from "dotenv"
import { ask, terminal } from "../terminal.js"
import { setField } from "../setup-lib.js"
import { findPair } from "./pairing.js"

async function pair() {
  if (!process.stdin.isTTY) throw Error()
  const file = fileURLToPath(new URL("../../.env", import.meta.url))
  const load = () =>
    readFileSync(
      existsSync(file) ? file : file + ".example",
      "utf8",
    ).replaceAll("\r\n", "\n")
  const env = parse(load())
  console.log("Meow Store | Pair Telegram notifications")
  console.log(
    "Rotate any exposed token in @BotFather. Enter the new token here or keep the configured one with Enter.",
  )
  const token = (await ask("Bot token", true)) || env.TELEGRAM_BOT_TOKEN
  if (!/^\d+:[\w-]{25,}$/.test(token)) throw Error()
  async function call(method, body = {}) {
    const response = await fetch(
      "https://api.telegram.org/bot" + token + "/" + method,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        redirect: "error",
        signal: AbortSignal.timeout(15000),
      },
    )
    if (!response.ok) {
      console.error("Telegram", method, "HTTP", response.status)
      throw Error()
    }
    const data = await response.json()
    if (!data.ok) throw Error()
    return data.result
  }
  const bot = await call("getMe")
  console.log(
    "Open https://t.me/" +
      bot.username +
      " and press Start. Add this bot to your private staff group and allow posting.",
  )
  const savedGroup = env.TELEGRAM_GROUP_ID
  const useSaved = /^-[1-9]\d*$/.test(savedGroup) &&
    (await ask("Press Enter to use group " + savedGroup + " and keep private settings, or type PAIR to link both chats")) === ""
  let targets
  if (useSaved) {
    targets = { group: savedGroup }
  } else if (!(await call("getWebhookInfo")).url) {
    const privateCommand = "/start " + randomBytes(16).toString("hex")
    const groupCommand =
      "/link@" + bot.username + " " + randomBytes(16).toString("hex")
    console.log(
      "From your own account send these two commands. Keep the first one private.",
    )
    console.log("Private chat", privateCommand)
    console.log("Staff group", groupCommand)
    await ask("After sending both, press Enter")
    targets = findPair(
      await call("getUpdates", { limit: 100, timeout: 0 }),
      privateCommand,
      groupCommand,
    )
  } else console.log("An existing webhook is active and will be preserved.")
  if (!targets) {
    console.log(
      "Automatic pairing unavailable. Use numeric IDs from your Telegram account and group.",
    )
    targets = {
      admin: await ask("Private chat ID"),
      group: await ask("Staff group ID (negative)"),
    }
  }
  if ((!useSaved && !/^[1-9]\d*$/.test(targets.admin)) || !/^-[1-9]\d*$/.test(targets.group))
    throw Error()
  const user = useSaved ? null : await call("getChat", { chat_id: targets.admin })
  const group = await call("getChat", { chat_id: targets.group })
  if (
    (!useSaved && (user.type !== "private" || String(user.id) !== targets.admin)) ||
    !["group", "supergroup"].includes(group.type) ||
    String(group.id) !== targets.group
  )
    throw Error()
  const membership = await call("getChatMember", {
    chat_id: targets.group,
    user_id: bot.id,
  })
  if (
    !["member", "administrator", "creator", "restricted"].includes(
      membership.status,
    ) ||
    membership.can_send_messages === false ||
    (membership.status === "member" &&
      group.permissions?.can_send_messages === false)
  )
    throw Error()
  const safe = (s) => String(s).replace(/[\p{Cc}\p{Cf}]/gu, "")
  if (user) console.log(
    "Private admin",
    safe(user.username || user.first_name),
    targets.admin,
  )
  console.log("Staff group", safe(group.title), targets.group)
  if (user) console.log(
    "The selected private account will have Telegram order management permissions. This replaces the notification destinations.",
  )
  if (useSaved) console.log("Saving enables queued and future verified alerts for this group on the local QR server.")
  if ((await ask("Type SAVE to update .env")) !== "SAVE") return
  let text = load()
  for (const [k, v] of Object.entries({
    TELEGRAM_BOT_TOKEN: token,
    ...(useSaved ? {} : { TELEGRAM_ADMIN_IDS: targets.admin }),
    TELEGRAM_GROUP_ID: targets.group,
    TELEGRAM_WEBHOOK_SECRET:
      env.TELEGRAM_WEBHOOK_SECRET || randomBytes(40).toString("hex"),
  }))
    text = setField(text, k, v)
  const temp = file + "." + randomBytes(8).toString("hex")
  writeFileSync(temp, text, { flag: "wx", mode: 0o600 })
  renameSync(temp, file)
  console.log(
    useSaved ? "Saved. The running local QR backend reloads the token automatically for unchanged chats. Check /admin/telegram. Restart production after updating its settings." : "Saved. Restart the backend to load new destinations. Update production settings separately.",
  )
}
try {
  await pair()
} catch {
  console.error(
    "Pairing stopped. Check your new bot token, chat IDs, group access and connection. No settings saved.",
  )
  process.exitCode = 1
} finally {
  terminal.close()
}
