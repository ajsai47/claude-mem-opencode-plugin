import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import serverModule from "../src/server.js"
import {
  buildDigestMessage,
  createPluginEffect,
  extractPromptText,
  CLAUDE_MEM_MCP_COMMAND,
} from "../src/plugin-impl.js"

test("server entrypoint default export matches opencode V2 plugin contract", () => {
  // packages/core/src/plugin/module.ts requires default { id: string, effect: function }
  assert.equal(typeof serverModule, "object")
  assert.equal(serverModule.id, "claude-mem")
  assert.equal(typeof serverModule.effect, "function")
})

test("MCP wiring pins the published claude-mem package", () => {
  assert.deepEqual(CLAUDE_MEM_MCP_COMMAND, ["npx", "-y", "claude-mem@17.18.1", "mcp"])
})

test("extractPromptText walks nested prompt structures", () => {
  assert.equal(extractPromptText("plain text"), "plain text")
  assert.equal(
    extractPromptText({ parts: [{ type: "text", text: "hello" }, { text: "world" }] }),
    "hello\nworld",
  )
  assert.equal(extractPromptText(null), "")
})

test("buildDigestMessage wraps non-empty digests only", () => {
  assert.equal(buildDigestMessage(""), null)
  assert.equal(buildDigestMessage("   \n"), null)
  const msg = buildDigestMessage("# digest\n- fact\n")
  assert.equal(msg.description, "claude-mem project memory digest")
  assert.ok(msg.text.includes("fact"))
})

test("package.json exposes ./server, targets effect@^4.0.0, and excludes tests/ from files", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "..", "package.json"), "utf8"))
  assert.equal(pkg.private, undefined)
  assert.deepEqual(pkg.peerDependencies, { effect: "^4.0.0" })
  assert.deepEqual(pkg.files, ["src", "README.md", "LICENSE"])
  assert.ok(fs.existsSync(path.join(import.meta.dirname, "..", "LICENSE")))
  assert.ok(pkg.exports["./server"])
  const entry = path.join(import.meta.dirname, "..", pkg.exports["./server"])
  assert.ok(fs.existsSync(entry))
})

function makeEffectV4Shim() {
  const makeEff = (run) => ({
    run,
    pipe(...fns) {
      return fns.reduce((acc, fn) => fn(acc), this)
    },
    [Symbol.iterator]() {
      let done = false
      return {
        next: (val) => {
          if (!done) {
            done = true
            return { value: this, done: false }
          }
          return { value: val, done: true }
        },
      }
    },
  })

  const finalizers = []
  const warnings = []

  const runEff = (eff) => {
    if (eff && typeof eff.run === "function") return eff.run()
    return eff
  }

  const Effect = {
    gen(fn) {
      return makeEff(() => {
        const it = fn()
        let nextVal
        while (true) {
          const step = it.next(nextVal)
          if (step.done) return step.value
          nextVal = runEff(step.value)
        }
      })
    },
    sync(thunk) {
      return makeEff(() => thunk())
    },
    succeed(value) {
      return makeEff(() => value)
    },
    void: makeEff(() => undefined),
    addFinalizer(fn) {
      return makeEff(() => {
        finalizers.push(fn)
      })
    },
    orElseSucceed(fallback) {
      return (eff) =>
        makeEff(() => {
          try {
            return runEff(eff)
          } catch {
            return fallback()
          }
        })
    },
    catchCause(handler) {
      return (eff) =>
        makeEff(() => {
          try {
            return runEff(eff)
          } catch (cause) {
            return runEff(handler({ _id: "Cause", cause }))
          }
        })
    },
    logWarning(...args) {
      return makeEff(() => {
        warnings.push(args)
      })
    },
  }

  return { Effect, runEff, finalizers, warnings }
}

test("createPluginEffect runs end-to-end with Effect v4 API shape and fail-open recovery", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-v4-contract-"))
  const prevDb = process.env.CLAUDE_MEM_DB
  const prevHome = process.env.HOME
  const prevMcp = process.env.CLAUDE_MEM_MCP
  process.env.CLAUDE_MEM_DB = path.join(tmpDir, "memory.db")
  process.env.HOME = tmpDir
  delete process.env.CLAUDE_MEM_MCP

  try {
    const { Effect, runEff, finalizers, warnings } = makeEffectV4Shim()
    const hooks = {}
    const tools = []
    const mcps = new Map()
    const storage = new Map()

    const ctx = {
      location: { directory: path.join(tmpDir, "repo") },
      storage: {
        get: (k) => Effect.sync(() => storage.get(k)),
        set: (k, v) => Effect.sync(() => storage.set(k, v)),
      },
      mcp: {
        transform: (fn) => Effect.sync(() => fn({ get: (k) => mcps.get(k), set: (k, v) => mcps.set(k, v) })),
        reload: () => Effect.void,
      },
      tool: {
        transform: (fn) => Effect.sync(() => fn({ add: (t) => tools.push(t) })),
        reload: () => Effect.void,
        hook: (name, fn) => Effect.sync(() => { hooks[`tool:${name}`] = fn }),
      },
      session: {
        hook: (name, fn) => Effect.sync(() => { hooks[`session:${name}`] = fn }),
      },
    }

    const pluginFn = createPluginEffect(Effect)
    runEff(pluginFn(ctx))

    assert.deepEqual(mcps.get("claude-mem"), {
      type: "local",
      command: ["npx", "-y", "claude-mem@17.18.1", "mcp"],
      pool: true,
    })
    assert.deepEqual(tools.map((t) => t.name), ["memory_save", "memory_search", "memory_list", "memory_forget"])

    const saveTool = tools.find((t) => t.name === "memory_save")
    const searchTool = tools.find((t) => t.name === "memory_search")
    const saved = runEff(saveTool.execute({ content: "We use PostgreSQL 16 for the database." }, { sessionID: "s1" }))
    assert.match(saved.content, /^Saved memory #/)
    const found = runEff(searchTool.execute({ query: "PostgreSQL" }))
    assert.match(found.content, /PostgreSQL 16/)

    const stepMessages = []
    runEff(hooks["session:experimental.step"]({ first: true, messages: stepMessages }))
    assert.equal(stepMessages.length, 1)
    assert.match(stepMessages[0].text, /PostgreSQL 16/)

    runEff(hooks["session:prompt"]({ sessionID: "s1", prompt: "We migrated to Redis for caching." }))
    runEff(hooks["tool:execute.after"]({ status: "completed", tool: "edit", sessionID: "s1", input: { filePath: "app.ts" } }))
    assert.deepEqual(storage.get("claude-mem/state"), { captured_prompts: 1, captured_tools: 1 })

    // Verify fail-open catchCause + logWarning path when MCP/tool registration fails
    const failingCtx = {
      ...ctx,
      mcp: {
        transform: () => Effect.sync(() => { throw new Error("mcp boom") }),
        reload: () => Effect.void,
      },
      tool: {
        ...ctx.tool,
        transform: () => Effect.sync(() => { throw new Error("tool boom") }),
      },
    }
    runEff(pluginFn(failingCtx))
    assert.equal(warnings.length, 2)

    // Execute registered finalizers (store.close())
    assert.equal(finalizers.length, 2)
    for (const fin of finalizers) runEff(fin())
  } finally {
    if (prevDb === undefined) delete process.env.CLAUDE_MEM_DB
    else process.env.CLAUDE_MEM_DB = prevDb
    if (prevHome === undefined) delete process.env.HOME
    else process.env.HOME = prevHome
    if (prevMcp !== undefined) process.env.CLAUDE_MEM_MCP = prevMcp
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})
