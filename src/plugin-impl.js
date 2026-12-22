/**
 * opencode V2 Effect plugin body for Claude-Mem.
 *
 * Exports `createPluginEffect(Effect)` — a factory that takes the host's
 * Effect module and returns the plugin `effect` function. Keeping Effect
 * injected makes the body testable without pinning a copy of effect here.
 *
 * Wiring (all native opencode V2 plugin surfaces, verified against
 * anomalyco/opencode @ packages/plugin/src/effect/*):
 *   - ctx.mcp.transform: registers the official Claude-Mem MCP server
 *     (`npx -y claude-mem@17.18.1 mcp`) so the full Claude-Mem tool catalog is
 *     available to the agent. Disable with CLAUDE_MEM_MCP=0.
 *   - ctx.tool.transform: adds local-first memory_save / memory_search /
 *     memory_list / memory_forget tools backed by the same SQLite store.
 *   - ctx.session.hook("experimental.step"): injects the deterministic
 *     project digest as a step message on the first step of each turn.
 *   - ctx.session.hook("prompt") + ctx.tool.hook("execute.after"):
 *     passive capture of user decisions, file edits and shell commands.
 *   - ctx.storage: persists capture counters under `claude-mem/state`.
 *
 * Fail-open: every hook body is wrapped so a memory failure never breaks a
 * session turn.
 */

import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import {
  ClaudeMemStore,
  canonicalProject,
  extractObservationsFromPrompt,
  extractObservationsFromTool,
  renderDigestText,
} from "./memory-core.js"

export const CLAUDE_MEM_MCP_COMMAND = ["npx", "-y", "claude-mem@17.18.1", "mcp"]

export function defaultDbPath() {
  const override = process.env.CLAUDE_MEM_DB
  if (override) return override
  return path.join(os.homedir(), ".claude-mem", "opencode-memory.db")
}

/** Walk any prompt-ish structure and collect human-authored text. */
export function extractPromptText(value) {
  const parts = []
  const walk = (v, depth) => {
    if (depth > 6 || v == null) return
    if (typeof v === "string") {
      parts.push(v)
      return
    }
    if (Array.isArray(v)) {
      for (const item of v) walk(item, depth + 1)
      return
    }
    if (typeof v === "object") {
      for (const key of ["text", "content", "message", "parts", "body"]) {
        if (key in v) walk(v[key], depth + 1)
      }
    }
  }
  walk(value, 0)
  return parts.join("\n").trim()
}

/** Build the injection message for `experimental.step`, or null when empty. */
export function buildDigestMessage(digest) {
  if (!digest || !digest.trim()) return null
  return {
    text: digest,
    description: "claude-mem project memory digest",
    metadata: { source: "claude-mem" },
  }
}

export function createPluginEffect(Effect) {
  return function claudeMemEffect(ctx) {
    return Effect.gen(function* () {
      const directory = ctx.location?.directory ?? process.cwd()
      const project = canonicalProject(directory)
      const store = new ClaudeMemStore(defaultDbPath())
      yield* Effect.addFinalizer(() => Effect.sync(() => store.close()))

      const bumpCounter = (key) =>
        Effect.gen(function* () {
          const current = yield* ctx.storage.get("claude-mem/state").pipe(Effect.orElseSucceed(() => undefined))
          const state = current && typeof current === "object" ? current : {}
          yield* ctx.storage
            .set("claude-mem/state", { ...state, [key]: (Number(state[key]) || 0) + 1 })
            .pipe(Effect.catchCause(() => Effect.void))
        }).pipe(Effect.catchCause(() => Effect.void))

      const captureAll = (sourceEvent, sessionId, observations) =>
        Effect.sync(() => {
          let saved = 0
          for (const obs of observations) {
            const id = store.saveObservation({
              project,
              sessionId: String(sessionId ?? "unknown"),
              sourceEvent,
              content: obs.content,
              topicKey: obs.topicKey ?? null,
              category: obs.category ?? null,
              tags: obs.tags ?? [],
            })
            if (id != null) saved++
          }
          return saved
        }).pipe(Effect.catchCause(() => Effect.succeed(0)))

      // 1. Register the official Claude-Mem MCP server for deep-history tools.
      if (process.env.CLAUDE_MEM_MCP !== "0") {
        yield* ctx.mcp
          .transform((editor) => {
            if (!editor.get("claude-mem")) {
              editor.set("claude-mem", {
                type: "local",
                command: CLAUDE_MEM_MCP_COMMAND,
                pool: true,
              })
            }
          })
          .pipe(Effect.catchCause((cause) => Effect.logWarning("claude-mem mcp registration failed", { cause })))
        yield* ctx.mcp.reload().pipe(Effect.catchCause(() => Effect.void))
      }

      // 2. Local-first memory tools.
      yield* ctx.tool
        .transform((editor) => {
          editor.add({
            name: "memory_save",
            description:
              "Save a project fact, decision, convention or preference to Claude-Mem memory. Automatically deduplicates and supersedes stale facts on the same topic.",
            input: {
              type: "object",
              properties: {
                content: { type: "string", description: "The fact to remember, in one sentence." },
                tags: { type: "array", items: { type: "string" }, description: "Optional tags." },
              },
              required: ["content"],
              additionalProperties: false,
            },
            execute: (input, context) =>
              Effect.sync(() => {
                const id = store.saveObservation({
                  project,
                  sessionId: String(context.sessionID ?? "unknown"),
                  sourceEvent: "memory_save",
                  content: String(input.content ?? ""),
                  tags: Array.isArray(input.tags) ? input.tags.map(String) : [],
                })
                return {
                  content: id != null ? `Saved memory #${id}.` : "Nothing to save.",
                }
              }),
          })
          editor.add({
            name: "memory_search",
            description:
              "Search Claude-Mem project memory (synonym-expanded BM25 over active, non-superseded facts).",
            input: {
              type: "object",
              properties: {
                query: { type: "string" },
                limit: { type: "integer", minimum: 1, maximum: 20 },
              },
              required: ["query"],
              additionalProperties: false,
            },
            execute: (input) =>
              Effect.sync(() => {
                const hits = store.search(String(input.query ?? ""), {
                  project,
                  limit: Math.min(Math.max(Number(input.limit) || 5, 1), 20),
                })
                return {
                  content: hits.length
                    ? hits.map((h) => `- [${h.topic_key}] ${h.content}`).join("\n")
                    : "No matching memories.",
                }
              }),
          })
          editor.add({
            name: "memory_list",
            description: "List all active Claude-Mem memories for this project.",
            input: { type: "object", properties: {}, additionalProperties: false },
            execute: () =>
              Effect.sync(() => ({
                content:
                  store
                    .activeObservations(project)
                    .map((h) => `- [${h.topic_key}] ${h.content}`)
                    .join("\n") || "No memories yet.",
              })),
          })
          editor.add({
            name: "memory_forget",
            description: "Deactivate every active memory matching a query (supersede-style removal).",
            input: {
              type: "object",
              properties: { query: { type: "string" } },
              required: ["query"],
              additionalProperties: false,
            },
            execute: (input) =>
              Effect.sync(() => {
                const hits = store.search(String(input.query ?? ""), { project, limit: 20 })
                let removed = 0
                for (const hit of hits) {
                  store.db
                    .prepare("UPDATE observations SET active = 0, updated_at = ? WHERE id = ? AND active = 1")
                    .run(Date.now() / 1000, hit.id)
                  removed++
                }
                return { content: `Deactivated ${removed} memor${removed === 1 ? "y" : "ies"}.` }
              }),
          })
        })
        .pipe(Effect.catchCause((cause) => Effect.logWarning("claude-mem tool registration failed", { cause })))
      yield* ctx.tool.reload().pipe(Effect.catchCause(() => Effect.void))

      // 3. Inject the deterministic digest on the first step of each turn.
      yield* ctx.session.hook("experimental.step", (input) =>
        Effect.gen(function* () {
          if (!input.first) return
          const digest = yield* Effect.sync(() => store.renderDigest(project)).pipe(
            Effect.catchCause(() => Effect.succeed("")),
          )
          const message = buildDigestMessage(digest)
          if (message) input.messages.push(message)
        }).pipe(Effect.catchCause(() => Effect.void)),
      )

      // 4. Passive capture: user prompts.
      yield* ctx.session.hook("prompt", (input) =>
        Effect.gen(function* () {
          const text = extractPromptText(input.prompt)
          const saved = yield* captureAll("UserPrompt", input.sessionID, extractObservationsFromPrompt(text))
          if (saved > 0) yield* bumpCounter("captured_prompts")
        }).pipe(Effect.catchCause(() => Effect.void)),
      )

      // 5. Passive capture: file edits and shell commands.
      yield* ctx.tool.hook("execute.after", (input) =>
        Effect.gen(function* () {
          if (input.status !== "completed") return
          const observations = extractObservationsFromTool(input.tool, input.input, null)
          const saved = yield* captureAll(`Tool:${input.tool}`, input.sessionID, observations)
          if (saved > 0) yield* bumpCounter("captured_tools")
        }).pipe(Effect.catchCause(() => Effect.void)),
      )

      // Keep a digest file in sync for inspection / external use.
      yield* Effect.sync(() => {
        const digestPath = path.join(os.homedir(), ".claude-mem", "opencode-digest.md")
        fs.mkdirSync(path.dirname(digestPath), { recursive: true })
        fs.writeFileSync(digestPath, renderDigestText(store, project), "utf8")
      }).pipe(Effect.catchCause(() => Effect.void))
    })
  }
}
