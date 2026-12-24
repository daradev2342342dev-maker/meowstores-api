import { q, local, key, authClient, ensure } from "./db.js"
import { z } from "zod"
import bcrypt from "bcrypt"
import jwt from "jsonwebtoken"
import { randomUUID } from "node:crypto"
import { rateLimit } from "express-rate-limit"
export async function loginRequired(req, res, next) {
  let token
  try {
    token = jwt.verify(req.get("authorization")?.replace(/^Bearer\s+/i, ""), key, {
      algorithms: ["HS256"],
    })
  } catch {
    return res.status(401).set("WWW-Authenticate", 'Bearer realm="Meow Store admin"').json({
      code: "STAFF_SESSION_REQUIRED",
      error: "Sign in at /admin or send the bearer token from POST /api/staff/login.",
      storefrontPath: "/admin",
    })
  }
  const [user] = await q(
    "select p.* from sessions s join profiles p on p.id=s.user_id where s.id=$1 and s.user_id=$2 and expires_at>now()",
    token.jti,
    token.sub,
  )
  ensure(user?.role === "admin", "Session expired", 401)
  req.session = token.jti
  req.user = user
  next()
}
export function authRoutes(api) {
  const throttle = rateLimit({ windowMs: 600000, limit: 20 })
  const credentials = z.object({
    email: z.email().max(254).toLowerCase(),
    password: z
      .string()
      .min(10)
      .refine((p) => Buffer.byteLength(p) <= 72),
  })
  api.post(["/staff/login", "/login"], throttle, async (req, res) => {
    const input = credentials.parse(req.body)
    let id
    if (local) {
      const [row] = await q(
        "select id,hash from profiles join credentials using(id) where email=$1",
        input.email,
      )
      if (row && (await bcrypt.compare(input.password, row.hash))) id = row.id
    } else {
      const client = authClient()
      const { data } = await client.auth.signInWithPassword(input)
      id = data.user?.id
      if (id) await client.auth.signOut({ scope: "local" })
    }
    ensure(id, "Check email, password and email verification", 401)
    ensure(
      (await q("select id from profiles where id=$1 and role='admin'", id))
        .length,
      "Staff access required",
      403,
    )
    const jti = randomUUID()
    await q(
      "insert into sessions values($1,$2,now()+interval '1 hour')",
      jti,
      id,
    )
    res.json({ token: jwt.sign({ sub: id, jti }, key, { expiresIn: "1h" }) })
  })
  api.get("/staff/me", loginRequired, (req, res) => res.json(req.user))
  api.post("/staff/logout", loginRequired, async (req, res) => {
    await q("delete from sessions where id=$1 or expires_at<now()", req.session)
    res.sendStatus(204)
  })
}
