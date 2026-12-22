# Claude-Mem Plugin for opencode

A native opencode **V2 Effect plugin** (`@opencode/plugin/effect/plugin` `define({ id, effect })`, default export from the package's `./server` entrypoint — the exact contract enforced by `packages/core/src/plugin/module.ts` in `anomalyco/opencode`) that adds automatic, project-scoped, supersede-safe cross-session memory.

## Why this plugin exists

opencode's first-party `home_memory` feature (`packages/core/src/plugin/home-memory.ts`, still flagged/in-progress) is a **file-folder workspace**: the agent gets a `memory/` directory plus `memory/projects/<name>/` folders and is told to keep notes there "so grep finds them". Extraction runs in a maintenance pass **at most once per day** (and the very first run only records a watermark — nothing is extracted), nothing is injected automatically, there is **no supersede/staleness semantics** in the substrate (the maintenance prompt merely asks the model to tidy up), and there is **no retrieval ranking** — recall is manual grep over markdown files.

This plugin fixes those gaps using opencode's native extension points:

1. **Passive capture** — `session.hook("prompt")` and `tool.hook("execute.after")` capture decisions, corrections, file edits and shell commands as they happen (no daily lag).
2. **Supersede-safe storage** — a project-scoped SQLite + FTS5 store with exact dedup and topic-key superseding (`src/memory-core.js`). Stale facts are deactivated the moment a replacement fact lands.
3. **Automatic injection** — `session.hook("experimental.step")` injects a deterministic, canonically sorted project digest as a step message on the first step of each turn. Byte-stable across turns → friendly to provider prompt caches.
4. **Native tools** — `memory_save`, `memory_search`, `memory_list`, `memory_forget` registered through `tool.transform` (synonym-expanded BM25 search).
5. **Official MCP wiring** — `mcp.transform` registers the published Claude-Mem MCP server (`npx -y claude-mem@17.18.1 mcp`, pooled) for the full Claude-Mem tool catalog. Disable with `CLAUDE_MEM_MCP=0`; override the local DB location with `CLAUDE_MEM_DB`.

## Install (local, unpublished)

The plugin is a plain npm package whose `exports` map exposes `./server` — the resolution rule in `Host.resolve` (`packages/plugin/src/host.ts`).

```bash
# From a checkout of this repo:
opencode plugin add /path/to/play1/opencode/plugin

# Or add the absolute path to opencode.json:
{
  "plugins": ["/path/to/play1/opencode/plugin"]
}
```

## Validation tests

```bash
cd play1/opencode/plugin
npm install effect --no-save   # peer dep, needed only for the contract test
node --test tests/
```

## Benchmark

A deterministic local head-to-head (memory off vs home_memory vs Claude-Mem) lives in `../benchmark/` and exercises this exact memory core through `src/store-cli.mjs`. See `../benchmark/RESULTS.md`.
