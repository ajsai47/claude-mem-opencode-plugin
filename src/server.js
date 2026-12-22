/**
 * opencode server entrypoint for the Claude-Mem plugin.
 *
 * Contract (verified in anomalyco/opencode packages/core/src/plugin/module.ts):
 * the server module's DEFAULT export must be `{ id: string, effect: fn }`
 * where `effect` is a `(ctx) => Effect<void, never, Scope>` created via
 * `define` from `@opencode/plugin/effect/plugin`.
 *
 * Inside opencode the specifier `@opencode/plugin/effect/plugin` is provided
 * by the host runtime (packages/cli/vite.node.config.ts maps it to the
 * `opencode:plugin-v2-effect-plugin` runtime module). For local testing under
 * plain Node, we fall back to an identity `define` and a locally installed
 * `effect` package.
 */

import { createPluginEffect } from "./plugin-impl.js"

let define
try {
  ;({ define } = await import("@opencode/plugin/effect/plugin"))
} catch {
  define = (plugin) => plugin
}

let Effect
try {
  ;({ Effect } = await import("effect"))
} catch {
  // Minimal shim sufficient for import-time construction in environments
  // without the effect package (the host always provides the real one).
  Effect = null
}

export default define({
  id: "claude-mem",
  effect: createPluginEffect(Effect),
})
