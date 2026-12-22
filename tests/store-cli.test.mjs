import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"

const CLI = path.join(import.meta.dirname, "..", "src", "store-cli.mjs")

function runCli(dbPath, ops) {
  const input = ops.map((o) => JSON.stringify(o)).join("\n") + "\n"
  const stdout = execFileSync(process.execPath, [CLI, dbPath], { input, encoding: "utf8" })
  return stdout.trim().split("\n").map((l) => JSON.parse(l))
}

test("store-cli batch roundtrip: capture, supersede, search, digest", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cmem-cli-"))
  const db = path.join(dir, "memory.db")
  const project = "proj-cli"

  const results = runCli(db, [
    { op: "capture", project, session: "s1", message: "We use SQLite for the database." },
    { op: "capture", project, session: "s2", message: "We migrated from SQLite to PostgreSQL 16 for the database." },
    { op: "search", project, query: "database", limit: 5 },
    { op: "active", project },
    { op: "digest", project },
  ])

  assert.equal(results[0].saved, 1)
  assert.equal(results[1].saved, 1)
  assert.ok(typeof results[0].ms === "number")

  const hits = results[2].hits
  assert.ok(hits.length > 0)
  assert.ok(hits[0].content.includes("PostgreSQL 16"))
  assert.ok(hits.every((h) => !h.content.startsWith("We use SQLite")))

  const active = results[3].observations
  assert.equal(active.length, 1)

  const digest = results[4].digest
  assert.ok(digest.includes("PostgreSQL 16"))
  assert.ok(!digest.includes("We use SQLite"))
})

test("store-cli isolates projects", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cmem-cli-"))
  const db = path.join(dir, "memory.db")
  const results = runCli(db, [
    { op: "save", project: "proj-a", session: "s1", content: "Always use PostgreSQL 16 for the database." },
    { op: "save", project: "proj-b", session: "s1", content: "Always use MongoDB 7 for the database." },
    { op: "search", project: "proj-a", query: "database" },
    { op: "search", project: "proj-b", query: "database" },
  ])
  assert.ok(results[2].hits.every((h) => !h.content.includes("MongoDB")))
  assert.ok(results[3].hits.every((h) => !h.content.includes("PostgreSQL")))
})
