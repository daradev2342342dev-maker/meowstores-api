import { writeFile } from "node:fs/promises"
import bcrypt from "bcrypt"
import { randomBytes } from "node:crypto"
import { z } from "zod"
import { local, tx, log, close, ensure } from "./db.js"
try {
  ensure(local, "Local development only")
  const first = process.argv[3] === "--first"
  const email = z.email().toLowerCase().parse(process.argv[2])
  const password = randomBytes(20).toString("base64url")
  const hash = await bcrypt.hash(password, 12)
  await tx(async (t) => {
    if (first && (await t("select id from profiles where role='admin' limit 1")).length) {
      console.log("An admin already exists. Access unchanged.")
      return
    }
    const [p] = await t(
      "insert into profiles(email,role) values($1,'admin') returning id",
      email,
    )
    await t("insert into credentials values($1,$2)", p.id, hash)
    await log(t, p.id, "Local admin bootstrap", {})
    if (first) {
      await writeFile(".env.admin.local", `EMAIL=${email}\nPASSWORD=${password}\n`, {
        flag: "wx", mode: 0o600,
      })
    }
  }).then(() => {
    if (!first) console.log("Save this local staff password securely:", password)
  })
} finally {
  await close()
}
