import { createHmac } from "node:crypto"
import { z } from "zod"
import jwt from "jsonwebtoken"
import { rateLimit } from "express-rate-limit"
import { setTimeout as delay } from "node:timers/promises"
import { key, ensure } from "./db.js"

export const username = z
  .string()
  .trim()
  .regex(/^@?[a-zA-Z0-9_]{3,20}$/)
  .transform((name) => name.replace(/^@/, ""))
const unavailable = "Verification temporarily unavailable"
const cache = new Map()
const recipientKey = createHmac("sha256", key)
  .update("roblox-recipient")
  .digest()
async function request(url, options = {}, thumbnail = false) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const response = await fetch(url, {
        ...options,
        redirect: "error",
        signal: AbortSignal.timeout(3500),
      })
      if (
        response.status === 429 ||
        (response.status >= 400 && response.status < 500)
      )
        break
      if (response.ok) {
        const { data } = await response.json()
        if (Array.isArray(data) && (!thumbnail || data[0]?.state !== "Pending"))
          return data
      }
    } catch {
      /* Retry a transient network or decoding failure once. */
    }
    if (!attempt) await delay(350)
  }
  ensure(false, unavailable, 503)
}

export async function lookup(name, fresh = false) {
  const k = name.toLowerCase()
  const hit = cache.get(k)
  if (!fresh && hit?.expires > Date.now()) return hit.user
  cache.delete(k)
  const rows = await request("https://users.roblox.com/v1/usernames/users", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ usernames: [name], excludeBannedUsers: true }),
  })
  ensure(rows.length, "Roblox username not found", 404)
  const u = rows[0]
  ensure(
    Number.isSafeInteger(u?.id) &&
      u.id > 0 &&
      typeof u.name === "string" &&
      u.name.toLowerCase() === k &&
      typeof u.displayName === "string" &&
      u.displayName.trim(),
    unavailable,
    503,
  )
  const [head] = await request(
    "https://thumbnails.roblox.com/v1/users/avatar-headshot?userIds=" +
      u.id +
      "&size=150x150&format=Png&isCircular=false",
    {},
    true,
  )
  ensure(
    head?.targetId === u.id &&
      head.state === "Completed" &&
      typeof head.imageUrl === "string" &&
      /^https:\/\/[a-z0-9.-]+\.rbxcdn\.com\//i.test(head.imageUrl),
    unavailable,
    503,
  )
  const user = {
    id: u.id,
    username: u.name,
    displayName: u.displayName,
    avatarUrl: head.imageUrl,
  }
  if (cache.size >= 500) cache.delete(cache.keys().next().value)
  cache.set(k, { user, expires: Date.now() + 60000 })
  return user
}
export const limitLookup = rateLimit({
  limit: 25,
  windowMs: 60000,
  standardHeaders: true,
  legacyHeaders: false,
  handler: (_req, res) =>
    res.status(429).json({
      success: false,
      verified: false,
      message: "Too many checks. Try again in a minute.",
    }),
})
export async function checkUsername(req, res) {
  try {
    const name = username.safeParse(req.body?.username)
    ensure(name.success, "Use 3 to 20 letters, numbers or underscores", 400)
    const user = await lookup(name.data)
    const verification = jwt.sign(
      { id: user.id, username: user.username, displayName: user.displayName },
      recipientKey,
      { audience: "roblox-recipient", expiresIn: "10m" },
    )
    res.json({
      success: true,
      verified: true,
      user,
      verification,
      ...(req.path === "/lookup"
        ? { ...user, name: user.username, id: String(user.id) }
        : {}),
    })
  } catch (e) {
    res.status(e.http || 503).json({
      success: false,
      verified: false,
      message: e.http ? e.message : unavailable,
    })
  }
}
export async function recheck(name, id, verification) {
  let confirmed
  const retry = "Check the Roblox username again before confirming."
  try {
    confirmed = jwt.verify(verification, recipientKey, {
      algorithms: ["HS256"],
      audience: "roblox-recipient",
    })
  } catch {
    ensure(false, retry, 409)
  }
  ensure(confirmed.username === name && String(confirmed.id) === id, retry, 409)
  const user = await lookup(name, true)
  ensure(
    user.id === confirmed.id &&
      user.username === name &&
      user.displayName === confirmed.displayName,
    retry,
    409,
  )
  return user
}
