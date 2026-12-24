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
