import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import {
  ClaudeMemStore,
  canonicalProject,
  contentHash,
  extractObservationsFromPrompt,
  extractObservationsFromTool,
  inferTopicAndCategory,
  tokenize,
  writeDigestIfChanged,
} from "../src/memory-core.js"

function tmpDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cmem-test-"))
  return path.join(dir, "memory.db")
}

test("canonicalProject namespaces same-named directories by path hash", () => {
  const a = canonicalProject("/tmp/alpha/web")
  const b = canonicalProject("/tmp/beta/web")
  assert.notEqual(a, b)
  assert.ok(a.startsWith("web-"))
  assert.equal(canonicalProject(null, "my-proj"), "my-proj")
  assert.equal(canonicalProject(null, null), "default")
})

test("inferTopicAndCategory maps known topics and falls back to note slugs", () => {
  assert.deepEqual(inferTopicAndCategory("We use PostgreSQL 16 for the database."), ["database", "architecture"])
  assert.deepEqual(inferTopicAndCategory("Run tests with pytest."), ["test_runner", "tooling"])
  const [topic, cat] = inferTopicAndCategory("Xyzzy quux frobnicate")
  assert.ok(topic.startsWith("note:"))
  assert.equal(cat, "note")
})

test("saveObservation deduplicates exact repeats", () => {
  const store = new ClaudeMemStore(tmpDb())
  const p = canonicalProject("/tmp/proj-dedupe")
  const id1 = store.saveObservation({
    project: p, sessionId: "s1", sourceEvent: "UserPrompt",
    content: "Always use PostgreSQL 16 for the database.",
  })
  const id2 = store.saveObservation({
    project: p, sessionId: "s2", sourceEvent: "UserPrompt",
    content: "Always   use PostgreSQL 16   for the database.",
  })
  assert.equal(id1, id2)
  assert.equal(store.activeObservations(p).length, 1)
  store.close()
})

test("saveObservation supersedes stale facts on the same topic", () => {
  const store = new ClaudeMemStore(tmpDb())
  const p = canonicalProject("/tmp/proj-supersede")
  store.saveObservation({
    project: p, sessionId: "s1", sourceEvent: "UserPrompt",
    content: "We use SQLite for the database.",
  })
  store.saveObservation({
    project: p, sessionId: "s2", sourceEvent: "UserPrompt",
    content: "We migrated from SQLite to PostgreSQL 16 for the database.",
  })
  const active = store.activeObservations(p)
  assert.equal(active.length, 1)
  assert.ok(active[0].content.includes("PostgreSQL 16"))

  const hits = store.search("database", { project: p })
  assert.ok(hits.length > 0)
  assert.ok(hits.every((h) => !h.content.startsWith("We use SQLite")))
  store.close()
})

test("search expands synonyms and ranks exact topic matches first", () => {
  const store = new ClaudeMemStore(tmpDb())
  const p = canonicalProject("/tmp/proj-search")
  store.saveObservation({
    project: p, sessionId: "s1", sourceEvent: "UserPrompt",
    content: "Always use PostgreSQL 16 for the database.",
  })
  // "datastore" never appears in the stored text; synonym expansion must find it.
  const hits = store.search("Which datastore should I connect to?", { project: p })
  assert.ok(hits.length > 0)
  assert.ok(hits[0].content.includes("PostgreSQL 16"))
  store.close()
})

test("project isolation: search never crosses project namespaces", () => {
  const store = new ClaudeMemStore(tmpDb())
  const alpha = canonicalProject("/tmp/iso-alpha")
  const beta = canonicalProject("/tmp/iso-beta")
  store.saveObservation({
    project: alpha, sessionId: "s1", sourceEvent: "UserPrompt",
    content: "Always use PostgreSQL 16 for the database.",
  })
  store.saveObservation({
    project: beta, sessionId: "s1", sourceEvent: "UserPrompt",
    content: "Always use MongoDB 7 for the database.",
  })
  const hitsA = store.search("database", { project: alpha })
  const hitsB = store.search("database", { project: beta })
  assert.ok(hitsA.every((h) => !h.content.includes("MongoDB")))
  assert.ok(hitsB.every((h) => !h.content.includes("PostgreSQL")))
  store.close()
})

test("renderDigest is byte-deterministic and excludes superseded facts", () => {
  const store = new ClaudeMemStore(tmpDb())
  const p = canonicalProject("/tmp/proj-digest")
  store.saveObservation({ project: p, sessionId: "s1", sourceEvent: "UserPrompt", content: "We use SQLite for the database." })
  store.saveObservation({ project: p, sessionId: "s2", sourceEvent: "UserPrompt", content: "We migrated from SQLite to PostgreSQL 16 for the database." })
  store.saveObservation({ project: p, sessionId: "s3", sourceEvent: "UserPrompt", content: "Always run unit tests with pytest -q." })
  const d1 = store.renderDigest(p)
  const d2 = store.renderDigest(p)
  assert.equal(d1, d2)
  assert.ok(d1.includes("PostgreSQL 16"))
  assert.ok(!d1.includes("We use SQLite"))
  assert.ok(d1.includes("pytest -q"))
  store.close()
})

test("renderDigest respects byte budget", () => {
  const store = new ClaudeMemStore(tmpDb())
  const p = canonicalProject("/tmp/proj-budget")
  for (let i = 0; i < 50; i++) {
    store.saveObservation({
      project: p, sessionId: "s1", sourceEvent: "UserPrompt",
      content: `Convention number ${i}: always use port ${4000 + i} for service ${i}.`,
    })
  }
  const digest = store.renderDigest(p, 512)
  assert.ok(Buffer.byteLength(digest, "utf8") <= 512)
  store.close()
})

test("extractObservationsFromPrompt splits decision-cue sentences", () => {
  const obs = extractObservationsFromPrompt(
    "We use PostgreSQL 16 for the database. Also, always run tests with pytest -q.",
  )
  assert.equal(obs.length, 2)
  assert.ok(obs[0].content.includes("PostgreSQL 16"))
  assert.ok(obs[1].content.includes("pytest"))
  assert.equal(extractObservationsFromPrompt("hello there").length, 0)
})

test("extractObservationsFromTool captures edits and decision-y shell commands", () => {
  const edits = extractObservationsFromTool("edit", { path: "/repo/src/main.ts" }, null)
  assert.equal(edits.length, 1)
  assert.ok(edits[0].content.includes("main.ts"))
  const cmds = extractObservationsFromTool("bash", { command: "pytest -q tests/" }, null)
  assert.equal(cmds.length, 1)
  assert.equal(extractObservationsFromTool("memory_save", {}, null).length, 0)
})

test("writeDigestIfChanged only rewrites on byte changes", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cmem-digest-"))
  const target = path.join(dir, "digest.md")
  assert.equal(writeDigestIfChanged(target, "hello\n"), true)
  assert.equal(writeDigestIfChanged(target, "hello\n"), false)
  assert.equal(writeDigestIfChanged(target, "hello world\n"), true)
  assert.equal(fs.readFileSync(target, "utf8"), "hello world\n")
})

test("contentHash is insensitive to whitespace/case only", () => {
  assert.equal(contentHash("p", "t", "Hello  World"), contentHash("p", "t", "hello world"))
  assert.notEqual(contentHash("p", "t", "hello world"), contentHash("p", "t", "hello there"))
})

test("tokenize strips punctuation and single chars", () => {
  assert.deepEqual(tokenize("Hi, I'm a Dev!"), ["hi", "dev"])
})
