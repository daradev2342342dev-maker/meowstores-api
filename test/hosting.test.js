import express from "express"
import { storefrontOrigin, rootHandler } from "../src/storefront.js"
import test from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"

test("Render refuses embedded database even with a development .env", () => {
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", "await import('./src/db.js')"], {
    env: {...process.env, RENDER:"true", NODE_ENV:"development", DATABASE_URL:""},
    encoding:"utf8", timeout:10000,
  })
  assert.equal(child.status, 1)
  assert.match(child.stderr, /Set DATABASE_URL/)
})

test("Only a single HTTPS storefront origin enables production CORS", () => {
  for (const invalid of [undefined, "", " ", "*", "https://*.example.com",
    "http://localhost:5173", "https://user@shop.example", "https://shop.example/path",
    "https://shop.example?other", "https://shop.example/#x", "https://shop.example:bad"])
    assert.equal(storefrontOrigin(invalid), null)
  assert.equal(storefrontOrigin(" https://Shop.example:443/ "), "https://shop.example")
  assert.equal(storefrontOrigin("https://shop.example:8443"), "https://shop.example:8443")
})

test("Render initializes the Supabase client with an empty FRONTEND_URL", () => {
  const child = spawnSync(process.execPath, ["--input-type=module", "-e",
    "const db = await import('./src/db.js'); await db.close(); if (db.local || db.env.NODE_ENV !== 'production') process.exit(1)"
  ], {
    env: {
      ...process.env, RENDER: "true", NODE_ENV: "development", FRONTEND_URL: "",
      DATABASE_URL: "postgres://localhost/store_test", DATABASE_CA: "",
      JWT_SECRET: "x".repeat(48), SUPABASE_URL: "https://store.example",
      SUPABASE_SERVICE_ROLE_KEY: "test-only",
    },
    encoding: "utf8", timeout: 10000,
  })
  assert.equal(child.status, 0)
})

test("API root redirects only to a configured storefront and avoids self redirects", async () => {
  const app = express()
  const server = app.listen(0, "127.0.0.1")
  await new Promise(resolve => server.once("listening", resolve))
  try {
    const base = "http://127.0.0.1:" + server.address().port
    let home = null
    app.get("/", (req, res) => rootHandler(home)(req, res))
    for (home of [null, base]) {
      const r = await fetch(base, {redirect:"manual"})
      assert.equal(r.status, 200)
      assert.equal((await r.json()).health, "/api/health")
    }
    home = "https://shop.example"
    const r = await fetch(base + "/?next=https://untrusted.example", {redirect:"manual"})
    assert.equal(r.status, 302)
    assert.equal(r.headers.get("location"), "https://shop.example/")
    assert.equal((await fetch(base + "/missing")).status, 404)
  } finally {
    server.close()
  }
})
