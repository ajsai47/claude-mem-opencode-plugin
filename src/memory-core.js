/**
 * Claude-Mem memory core for the opencode plugin.
 *
 * Pure JavaScript (no opencode/Effect imports) so it is unit-testable under
 * plain Node and reusable from the opencode Effect plugin entrypoint, the
 * benchmark CLI harness, and future hosts.
 *
 * Storage: SQLite + FTS5 project-scoped observations with exact deduplication,
 * topic-key superseding, synonym-expanded BM25 search, and byte-deterministic
 * digest rendering.
 *
 * SQLite driver selection:
 *   - `bun:sqlite` when running inside opencode's Bun runtime.
 *   - `node:sqlite` (Node >= 22.5) otherwise.
 * Both expose the same Database/Statement surface used here
 * (exec, prepare().run/.all/.get).
 */

import { createRequire } from "node:module"
import { createHash } from "node:crypto"
import fs from "node:fs"
import path from "node:path"

const require = createRequire(import.meta.url)

// ---------------------------------------------------------------------------
// SQLite driver
// ---------------------------------------------------------------------------

export function openDatabase(dbPath) {
  if (dbPath !== ":memory:") fs.mkdirSync(path.dirname(dbPath), { recursive: true })
  if (globalThis.Bun) {
    try {
      const { Database } = require("bun:sqlite")
      return new Database(dbPath)
    } catch {
      // fall through to node:sqlite
    }
  }
  const { DatabaseSync } = require("node:sqlite")
  return new DatabaseSync(dbPath)
}

// ---------------------------------------------------------------------------
// Deterministic memory heuristics
// ---------------------------------------------------------------------------

export const TOPIC_PATTERNS = [
  ["database", "architecture", /\b(postgres(?:ql)?|sqlite|mysql|mariadb|mongodb|duckdb|cockroachdb|supabase|database|db)\b/i],
  ["test_runner", "tooling", /\b(pytest|unittest|vitest|jest|mocha|playwright|cargo\s+test|go\s+test|test\s+runner|tests?\s+with)\b/i],
  ["package_manager", "tooling", /\b(pnpm|yarn|npm|bun|uv|poetry|pipenv|pip|cargo|package\s+manager)\b/i],
  ["deploy_branch", "workflow", /\b(deploy(?:ment)?\s+branch|release\s+branch|production\s+branch|deploy(?:s|ing)?\s+from|branch\s+for\s+prod)\b/i],
  ["auth_scheme", "architecture", /\b(jwt|oauth2?|oidc|session\s+cookies?|passkeys?|api\s+keys?|mtls|auth(?:entication)?)\b/i],
  ["api_version", "architecture", /\b(api\s+v\d+|\/v\d+\/|graphql|grpc|rest\s+api|trpc|api\s+version)\b/i],
  ["server_port", "config", /\b(port\s+\d{2,5}|localhost:\d{2,5}|127\.0\.0\.1:\d{2,5}|listen(?:s|ing)?\s+on\s+\d{2,5})\b/i],
  ["linter_formatter", "tooling", /\b(ruff|black|flake8|eslint|biome|prettier|rustfmt|clippy|gofmt|linter|formatter)\b/i],
  ["ci_provider", "workflow", /\b(github\s+actions|gitlab\s+ci|buildkite|circleci|jenkins|ci\s+pipeline)\b/i],
  ["cache_store", "architecture", /\b(redis|valkey|memcached|in-memory\s+cache|cache\s+store)\b/i],
  ["code_style", "convention", /\b(snake_case|camelCase|PascalCase|tabs|spaces|strict\s+typing|type\s+hints|conventional\s+commits|squashed?\s+commits?)\b/i],
  ["logging", "architecture", /\b(structlog|tracing|pino|winston|zap|json\s+logs?|structured\s+logging)\b/i],
]

export const SYNONYM_GROUPS = [
  new Set(["db", "database", "postgres", "postgresql", "sqlite", "mysql", "mongodb", "duckdb", "sql", "storage", "datastore"]),
  new Set(["test", "tests", "testing", "pytest", "unittest", "vitest", "jest", "playwright", "runner", "suite"]),
  new Set(["pkg", "package", "packages", "manager", "pnpm", "npm", "yarn", "bun", "uv", "poetry", "pip", "deps", "dependencies"]),
  new Set(["deploy", "deployment", "release", "production", "prod", "branch", "ship", "rollout"]),
  new Set(["auth", "authentication", "authorization", "login", "jwt", "oauth", "oauth2", "oidc", "cookie", "cookies", "passkey", "token"]),
  new Set(["api", "endpoint", "version", "rest", "graphql", "grpc", "trpc", "schema", "protocol"]),
  new Set(["port", "listen", "localhost", "bind", "server", "http", "socket"]),
  new Set(["lint", "linter", "format", "formatter", "style", "ruff", "black", "eslint", "biome", "prettier", "clippy"]),
  new Set(["ci", "pipeline", "workflow", "actions", "buildkite", "circleci", "gitlab"]),
  new Set(["cache", "caching", "redis", "valkey", "memcached", "kv"]),
  new Set(["convention", "conventions", "naming", "commits", "typing", "hints", "rules"]),
  new Set(["log", "logs", "logging", "telemetry", "structlog", "tracing", "pino", "json"]),
]

export const SYNONYM_LOOKUP = {}
for (const group of SYNONYM_GROUPS) {
  for (const term of group) {
    SYNONYM_LOOKUP[term] = new Set([...(SYNONYM_LOOKUP[term] ?? []), ...group])
  }
}

export const DECISION_CUE_RE = /\b(use|using|uses|prefer|always|never|follow|enforce|require|target|ship|switch(?:ed|ing)?\s+to|migrat(?:ed|ing)\s+to|upgrad(?:ed|ing)\s+to|moved?\s+to|changed?\s+to|instead\s+of|convention|decision|standard|must|default|listen(?:s|ing)?\s+on|deploy(?:s|ing)?\s+from|run(?:s|ning)?\s+on|port\s+\d+)\b/i

export const SUPERSEDE_CUE_RE = /\b(?:switch(?:ed|ing)?|migrat(?:ed|ing)?|upgrad(?:ed|ing)?|moved?|changed?)\b[^.!?\n]{0,60}\b(?:from|to)\b|\b(?:instead\s+of|no\s+longer|replaced?|deprecated|now\s+use(?:s|ing)?|update(?:d)?\s+to)\b/i

export const STOPWORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "by", "do", "does", "for",
  "from", "how", "i", "in", "is", "it", "of", "on", "or", "our", "should",
  "that", "the", "this", "to", "use", "using", "we", "what", "which", "with",
])

export function canonicalProject(workingDir, project) {
  if (project && project.trim()) return project.trim()
  if (workingDir && workingDir.trim()) {
    let resolved
    try {
      resolved = path.resolve(workingDir)
    } catch {
      resolved = workingDir.trim()
    }
    const name = path.basename(resolved) || resolved
    // Same-named directories (two clones of "web") must not share a namespace.
    const hash = createHash("sha256").update(resolved, "utf8").digest("hex").slice(0, 10)
    return `${name}-${hash}`
  }
  return "default"
}

export function tokenize(text) {
  return (text.toLowerCase().match(/[a-z0-9_./:-]+/g) ?? []).filter((t) => t.length > 1)
}

export function inferTopicAndCategory(text) {
  for (const [topic, category, pattern] of TOPIC_PATTERNS) {
    if (pattern.test(text)) return [topic, category]
  }
  const tokens = tokenize(text).filter((t) => !STOPWORDS.has(t)).slice(0, 4)
  const slug = tokens.length ? tokens.join("_") : "general"
  return [`note:${slug}`, "note"]
}

export function contentHash(project, topicKey, content) {
  const normalized = content.trim().toLowerCase().split(/\s+/).join(" ")
  return createHash("sha256").update(`${project}\0${topicKey}\0${normalized}`, "utf8").digest("hex")
}

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

export class ClaudeMemStore {
  constructor(dbPath) {
    this.dbPath = dbPath
    this.db = openDatabase(dbPath)
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS observations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        project TEXT NOT NULL,
        session_id TEXT NOT NULL,
        source_event TEXT NOT NULL,
        category TEXT NOT NULL,
        topic_key TEXT NOT NULL,
        content TEXT NOT NULL,
        tags TEXT NOT NULL DEFAULT '',
        content_sha TEXT NOT NULL,
        active INTEGER NOT NULL DEFAULT 1,
        superseded_by INTEGER,
        created_at REAL NOT NULL,
        updated_at REAL NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_obs_project_active
        ON observations(project, active, category, topic_key);
      CREATE INDEX IF NOT EXISTS idx_obs_sha
        ON observations(project, content_sha);
      CREATE VIRTUAL TABLE IF NOT EXISTS observations_fts USING fts5(
        content,
        topic_key,
        category,
        tags,
        content='observations',
        content_rowid='id',
        tokenize='porter unicode61'
      );
      CREATE TRIGGER IF NOT EXISTS obs_ai AFTER INSERT ON observations BEGIN
        INSERT INTO observations_fts(rowid, content, topic_key, category, tags)
        VALUES (new.id, new.content, new.topic_key, new.category, new.tags);
      END;
      CREATE TRIGGER IF NOT EXISTS obs_ad AFTER DELETE ON observations BEGIN
        INSERT INTO observations_fts(observations_fts, rowid, content, topic_key, category, tags)
        VALUES ('delete', old.id, old.content, old.topic_key, old.category, old.tags);
      END;
      CREATE TRIGGER IF NOT EXISTS obs_au AFTER UPDATE ON observations BEGIN
        INSERT INTO observations_fts(observations_fts, rowid, content, topic_key, category, tags)
        VALUES ('delete', old.id, old.content, old.topic_key, old.category, old.tags);
        INSERT INTO observations_fts(rowid, content, topic_key, category, tags)
        VALUES (new.id, new.content, new.topic_key, new.category, new.tags);
      END;
    `)
  }

  close() {
    this.db.close()
  }

  saveObservation({
    project,
    sessionId,
    sourceEvent,
    content,
    topicKey = null,
    category = null,
    tags = [],
    timestamp = null,
    supersedeSameTopic = true,
  }) {
    const cleaned = content.trim().split(/\s+/).join(" ")
    if (!cleaned) return null

    const [inferredTopic, inferredCategory] = inferTopicAndCategory(cleaned)
    const topic = topicKey ?? inferredTopic
    const cat = category ?? inferredCategory
    const tagStr = [...new Set(tags)].sort().join(" ")
    const sha = contentHash(project, topic, cleaned)
    const now = timestamp ?? Date.now() / 1000

    // Deduplicate exact active match in the same project.
    const existing = this.db
      .prepare("SELECT id FROM observations WHERE project = ? AND content_sha = ? AND active = 1")
      .get(project, sha)
    if (existing != null) {
      this.db.prepare("UPDATE observations SET updated_at = ? WHERE id = ?").run(now, existing.id)
      return Number(existing.id)
    }

    const insert = this.db
      .prepare(
        `INSERT INTO observations
          (project, session_id, source_event, category, topic_key, content, tags, content_sha, active, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
      )
      .run(project, sessionId, sourceEvent, cat, topic, cleaned, tagStr, sha, now, now)
    const newId = Number(insert.lastInsertRowid)

    // Supersede prior active observations on the same structured topic.
    if (supersedeSameTopic && !topic.startsWith("note:")) {
      this.db
        .prepare(
          `UPDATE observations
           SET active = 0, superseded_by = ?, updated_at = ?
           WHERE project = ? AND topic_key = ? AND active = 1 AND id != ?`,
        )
        .run(newId, now, project, topic, newId)
    }
    return newId
  }

  activeObservations(project) {
    return this.db
      .prepare(
        `SELECT id, project, session_id, source_event, category, topic_key, content, tags, created_at, updated_at
         FROM observations
         WHERE project = ? AND active = 1
         ORDER BY category ASC, topic_key ASC, id ASC`,
      )
      .all(project)
  }

  search(query, { project, limit = 5, includeSuperseded = false } = {}) {
    const rawTokens = tokenize(query).filter((t) => !STOPWORDS.has(t))
    if (!rawTokens.length) return this.activeObservations(project).slice(0, limit)

    const expandedTerms = new Set(rawTokens)
    for (const tok of rawTokens) {
      const syns = SYNONYM_LOOKUP[tok]
      if (syns) for (const s of syns) expandedTerms.add(s)
    }
    const [inferredTopic] = inferTopicAndCategory(query)

    const ftsTerms = [...expandedTerms]
      .filter((t) => /^[a-z0-9_]+$/.test(t))
      .sort()
      .map((t) => `"${t.replace(/"/g, "")}"`)
    const candidates = new Map()
    const activeClause = includeSuperseded ? "" : "AND o.active = 1"

    if (ftsTerms.length) {
      const rows = this.db
        .prepare(
          `SELECT o.*, bm25(observations_fts) AS bm25_score
           FROM observations_fts
           JOIN observations o ON observations_fts.rowid = o.id
           WHERE observations_fts MATCH ?
             AND o.project = ?
             ${activeClause}
           ORDER BY bm25_score ASC, o.updated_at DESC
           LIMIT ?`,
        )
        .all(ftsTerms.join(" OR "), project, Math.max(limit * 4, 20))
      for (const row of rows) candidates.set(Number(row.id), row)
    }

    if (!inferredTopic.startsWith("note:")) {
      const rows = this.db
        .prepare(
          `SELECT o.*, 0.0 AS bm25_score
           FROM observations o
           WHERE o.project = ? AND o.topic_key = ? ${activeClause}
           ORDER BY o.updated_at DESC
           LIMIT ?`,
        )
        .all(project, inferredTopic, limit)
      for (const row of rows) {
        if (!candidates.has(Number(row.id))) candidates.set(Number(row.id), row)
      }
    }

    const rawSet = new Set(rawTokens)
    const scored = []
    for (const item of candidates.values()) {
      const itemTokens = new Set(tokenize(`${item.content} ${item.topic_key} ${item.tags}`))
      let exactHits = 0
      for (const t of rawSet) if (itemTokens.has(t)) exactHits++
      let synonymHits = 0
      for (const t of expandedTerms) {
        if (!rawSet.has(t) && itemTokens.has(t)) synonymHits++
      }
      const topicBonus = !inferredTopic.startsWith("note:") && item.topic_key === inferredTopic ? 3.0 : 0.0
      const bm25Component = Math.max(0.0, -Number(item.bm25_score ?? 0.0))
      const activeBonus = Number(item.active ?? 1) === 1 ? 2.0 : -5.0
      const score = topicBonus + 2.0 * exactHits + 0.9 * synonymHits + bm25Component + activeBonus
      scored.push([score, item])
    }

    // Deterministic tie-breaking: score DESC, updated_at DESC, id DESC
    scored.sort((a, b) => {
      if (b[0] !== a[0]) return b[0] - a[0]
      if (Number(b[1].updated_at) !== Number(a[1].updated_at)) return Number(b[1].updated_at) - Number(a[1].updated_at)
      return Number(b[1].id) - Number(a[1].id)
    })
    return scored.slice(0, limit).map(([score, item]) => ({ ...item, score: Math.round(score * 1e4) / 1e4 }))
  }

  renderDigest(project, maxBytes = 8192) {
    const obs = this.activeObservations(project)
    if (!obs.length) return ""
    const lines = [
      `# Claude-Mem Project Digest (${project})`,
      "Active project conventions, architecture decisions, and current preferences.",
      "Older superseded facts are excluded. Use claude-mem memory tools for deep history.",
      "",
    ]
    let currentCategory = null
    for (const item of obs) {
      if (item.category !== currentCategory) {
        lines.push(`## ${item.category}`)
        currentCategory = item.category
      }
      lines.push(`- [${item.topic_key}] ${item.content}`)
    }
    const text = lines.join("\n").replace(/\s+$/, "") + "\n"
    const encoded = Buffer.from(text, "utf8")
    if (encoded.length <= maxBytes) return text
    const suffix = "\n... (truncated to digest budget)\n"
    const cut = Math.max(0, maxBytes - Buffer.byteLength(suffix, "utf8"))
    return encoded.subarray(0, cut).toString("utf8").replace(/�+$/, "").replace(/\s+$/, "") + suffix
  }
}

export function renderDigestText(store, project, maxBytes = 8192) {
  return store.renderDigest(project, maxBytes)
}

// ---------------------------------------------------------------------------
// Observation extraction from opencode hook inputs
// ---------------------------------------------------------------------------

const CAPTURED_TOOL_NAMES = new Set([
  "edit", "write", "multiedit", "applypatch", "bash", "shell", "terminal",
])

export function extractObservationsFromPrompt(text) {
  const msg = (text ?? "").trim()
  if (!msg || (!DECISION_CUE_RE.test(msg) && !SUPERSEDE_CUE_RE.test(msg))) return []
  const out = []
  for (let sentence of msg.split(/(?<=[.!?])\s+|\n+/)) {
    sentence = sentence.trim()
    if (sentence.length >= 12 && (DECISION_CUE_RE.test(sentence) || SUPERSEDE_CUE_RE.test(sentence))) {
      const [topic, cat] = inferTopicAndCategory(sentence)
      out.push({ content: sentence, topicKey: topic, category: cat, tags: ["user-prompt"] })
    }
  }
  return out
}

export function extractObservationsFromTool(toolName, input, resultText) {
  const name = (toolName ?? "").toLowerCase()
  if (name.startsWith("claude-mem") || name.startsWith("memory_")) return []
  const out = []
  if (["edit", "write", "multiedit", "applypatch"].includes(name)) {
    const filePath =
      (input && typeof input === "object" && (input.path ?? input.file_path ?? input.filePath)) || ""
    if (filePath) {
      out.push({
        content: `Edited file ${filePath}`,
        topicKey: `file:${path.basename(String(filePath))}`,
        category: "files",
        tags: ["file-edit"],
      })
    }
    return out
  }
  if (CAPTURED_TOOL_NAMES.has(name)) {
    const command = (input && typeof input === "object" && (input.command ?? input.cmd)) || ""
    const cmd = String(command).trim().split(/\s+/).join(" ")
    const topical = TOPIC_PATTERNS.some(([, , pattern]) => pattern.test(cmd))
    if (cmd && cmd.length >= 8 && (DECISION_CUE_RE.test(cmd) || topical)) {
      out.push({
        content: `Ran shell command: ${cmd.slice(0, 200)}`,
        topicKey: `cmd:${tokenize(cmd).slice(0, 3).join("_")}`,
        category: "commands",
        tags: ["shell"],
      })
    }
  }
  return out
}

// ---------------------------------------------------------------------------
// Digest file writer (byte-stable atomic updates)
// ---------------------------------------------------------------------------

export function writeDigestIfChanged(digestPath, content) {
  fs.mkdirSync(path.dirname(digestPath), { recursive: true })
  const newBytes = Buffer.from(content, "utf8")
  if (fs.existsSync(digestPath)) {
    try {
      if (fs.readFileSync(digestPath).equals(newBytes)) return false
    } catch {
      // rewrite on read failure
    }
  }
  const tmp = path.join(
    path.dirname(digestPath),
    `.claude-mem-digest-${process.pid}-${Math.random().toString(36).slice(2)}.tmp`,
  )
  fs.writeFileSync(tmp, newBytes)
  fs.renameSync(tmp, digestPath)
  return true
}
