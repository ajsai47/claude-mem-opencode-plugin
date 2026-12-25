# Claude-Mem Plugin for opencode

A native opencode **V2 Effect plugin** (`@opencode/plugin/effect/plugin` `define({ id, effect })`, default export from the package root and `./server` entrypoint — the exact contract enforced by `packages/core/src/plugin/module.ts` in `anomalyco/opencode`) that adds [Claude-Mem](https://github.com/thedotmack/claude-mem) automatic, project-scoped, supersede-safe cross-session memory.

## Prerequisites

- **opencode** (Bun runtime) or **Node.js >= 22.5.0** (required for `node:sqlite` when running outside Bun).
- Optional for full MCP tool catalog: **Node.js / `npx`** on `PATH` for `npx -y claude-mem@17.18.1 mcp` (disable with `CLAUDE_MEM_MCP=0`).

## Why this plugin exists

opencode's first-party `home_memory` feature (`packages/core/src/plugin/home-memory.ts`, still flagged/in-progress) is a **file-folder workspace** with daily-at-most maintenance extraction and manual grep recall. This plugin replaces those gaps using opencode's native extension points:

1. **Passive capture** — `session.hook("prompt")` and `tool.hook("execute.after")` capture decisions, corrections, file edits and shell commands as they happen (no daily lag).
2. **Supersede-safe storage** — a project-scoped SQLite + FTS5 store with exact dedup and topic-key superseding (`src/memory-core.js`). Stale facts are deactivated the moment a replacement fact lands.
3. **Automatic injection** — `session.hook("experimental.step")` injects a deterministic, canonically sorted project digest as a step message on the first step of each turn (prompt-cache friendly).
4. **Native tools** — `memory_save`, `memory_search`, `memory_list`, `memory_forget` registered through `tool.transform` (synonym-expanded BM25 search).
5. **Official MCP wiring** — `mcp.transform` registers the published Claude-Mem MCP server (`npx -y claude-mem@17.18.1 mcp`, pooled). Disable with `CLAUDE_MEM_MCP=0`; override the local DB location with `CLAUDE_MEM_DB`.

## Install

```bash
npm install claude-mem-opencode-plugin
```

Or register the package in `opencode.json`:

```json
{
  "plugins": ["claude-mem-opencode-plugin"]
}
```

## 30-Second Proof It Works

Verify local SQLite capture, superseding, and search with zero API keys (requires Node.js >= 22.5.0 or Bun):

```bash
node --input-type=module -e '
  import { ClaudeMemStore } from "claude-mem-opencode-plugin/memory-core";
  const store = new ClaudeMemStore(":memory:");
  store.saveObservation({ project: "demo", sessionId: "s1", sourceEvent: "prompt", content: "We use MySQL for primary storage." });
  store.saveObservation({ project: "demo", sessionId: "s2", sourceEvent: "prompt", content: "We migrated to PostgreSQL 17." });
  console.log(store.search("database", { project: "demo", limit: 3 }).map(r => r.content));
  store.close();
'
```

## Validation tests (from a git checkout)

```bash
npm install effect --no-save   # peer dep, needed only for the contract test
node --test tests/
```

## Links

- Upstream Claude-Mem: <https://github.com/thedotmack/claude-mem>
- Plugin repository: <https://github.com/ajsai47/claude-mem-opencode-plugin>
