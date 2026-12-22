#!/usr/bin/env node
/**
 * Batch JSONL CLI harness over the real Claude-Mem memory core.
 *
 * Used by play1/opencode/benchmark/run_benchmark.py so the benchmark exercises
 * the actual plugin code (not a reimplementation), and handy for smoke tests.
 *
 * Usage:
 *   node store-cli.mjs <db-path> < ops.jsonl > results.jsonl
 *
 * Input ops (one JSON object per line):
 *   {"op":"capture","project":"...","session":"...","message":"..."}
 *   {"op":"save","project":"...","session":"...","content":"...","topic_key":"...","category":"..."}
 *   {"op":"search","project":"...","query":"...","limit":5}
 *   {"op":"active","project":"..."}
 *   {"op":"digest","project":"...","max_bytes":8192}
 *
 * Output per line: input op echo plus "ms" latency and op-specific results.
 */

import readline from "node:readline"

import {
  ClaudeMemStore,
  extractObservationsFromPrompt,
} from "./memory-core.js"

const dbPath = process.argv[2]
if (!dbPath) {
  process.stderr.write("usage: store-cli.mjs <db-path>\n")
  process.exit(2)
}

const store = new ClaudeMemStore(dbPath)

const rl = readline.createInterface({ input: process.stdin, terminal: false })

for await (const line of rl) {
  const trimmed = line.trim()
  if (!trimmed) continue
  const op = JSON.parse(trimmed)
  const t0 = performance.now()
  const out = { op: op.op }

  if (op.op === "capture") {
    const observations = extractObservationsFromPrompt(op.message ?? "")
    const ids = []
    for (const obs of observations) {
      ids.push(
        store.saveObservation({
          project: op.project,
          sessionId: op.session ?? "unknown",
          sourceEvent: "UserPrompt",
          content: obs.content,
          topicKey: obs.topicKey ?? null,
          category: obs.category ?? null,
          tags: obs.tags ?? [],
          timestamp: op.timestamp ?? null,
        }),
      )
    }
    out.saved = ids.filter((x) => x != null).length
    out.ids = ids
  } else if (op.op === "save") {
    out.id = store.saveObservation({
      project: op.project,
      sessionId: op.session ?? "unknown",
      sourceEvent: op.source_event ?? "memory_save",
      content: op.content ?? "",
      topicKey: op.topic_key ?? null,
      category: op.category ?? null,
      tags: op.tags ?? [],
      timestamp: op.timestamp ?? null,
    })
  } else if (op.op === "search") {
    out.hits = store.search(op.query ?? "", { project: op.project, limit: op.limit ?? 5 })
  } else if (op.op === "active") {
    out.observations = store.activeObservations(op.project)
  } else if (op.op === "digest") {
    out.digest = store.renderDigest(op.project, op.max_bytes ?? 8192)
  } else {
    out.error = `unknown op: ${op.op}`
  }

  out.ms = Math.round((performance.now() - t0) * 1000) / 1000
  process.stdout.write(JSON.stringify(out) + "\n")
}

store.close()
