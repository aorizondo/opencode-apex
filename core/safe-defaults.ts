/**
 * `swarm.safeDefaults`: the settings the maintainer tuned by hand in opencode.json, shipped with the plugin. On by
 * default since 2.5.0, from the global config only.
 *
 * Two parts: this file fills in the advisor and lane settings the person did not set; core/risk-classes.ts asks before
 * the risky calls (the switch turns on the classes that ask by default).
 */

import type { ApexConfig } from "./config.js"

/** The advisor settings `safeDefaults` fills in, only for the keys the person did not set. */
export const SAFE_ADVISOR = {
  timeoutMs: 45_000,
  conversationMessages: 5,
  actions: ["shell", "execute", "write", "edit", "external_directory"],
} as const

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value)

/**
 * The config with the safe settings filled in. Zod defaults hide whether a key was set, so `raw` (the layers as
 * written, ApexConfigLoadResult.raw) says which keys the person gave. Without `safeDefaults` it returns `config`
 * itself, untouched.
 *
 * - `advisor.timeoutMs`, `conversationMessages`, `actions`: only the unset ones (the advisor block is global-only).
 * - `swarm.strictLanes`: true unless the person's own global config sets it. A repository's `strictLanes: false` does
 *   not count (it would loosen the lanes), and a `true` from anywhere already means true.
 */
export function withSafeSettings(config: ApexConfig, raw: { merged: Record<string, unknown>; global: Record<string, unknown> } | undefined): ApexConfig {
  if (!config.swarm?.safeDefaults) return config
  const advisorRaw = isObject(raw?.merged?.advisor) ? (raw!.merged.advisor as Record<string, unknown>) : {}
  const swarmGlobal = isObject(raw?.global?.swarm) ? (raw!.global.swarm as Record<string, unknown>) : {}
  const personStrict = typeof swarmGlobal.strictLanes === "boolean" ? swarmGlobal.strictLanes : undefined
  return {
    ...config,
    advisor: {
      ...config.advisor,
      ...(advisorRaw.timeoutMs === undefined ? { timeoutMs: SAFE_ADVISOR.timeoutMs } : {}),
      ...(advisorRaw.conversationMessages === undefined ? { conversationMessages: SAFE_ADVISOR.conversationMessages } : {}),
      ...(advisorRaw.actions === undefined ? { actions: [...SAFE_ADVISOR.actions] } : {}),
    },
    swarm: { ...config.swarm, strictLanes: personStrict ?? true },
  }
}
