/**
 * Stuck-agent watcher (WORKBENCH.md D7, §2 "Stuck rules and remediation ladder"). Registered from index.ts.
 *
 * Phase 0: a registration stub. With `maintenance.stuck.mode: "off"` it does nothing. Otherwise it logs once that
 * the watcher is not built yet. W5b subscribes to the bus here, backfills recent execution events from the session
 * log on start, and runs the pure rules in core/stuck-rules.ts.
 */
import { Effect, type Scope } from "effect"
import type { Plugin } from "@opencode/plugin/effect"
import type { ApexConfig } from "./core/config.js"

export function registerMaintenance(_ctx: Plugin.Context, config: ApexConfig["maintenance"]): Effect.Effect<void, never, Scope.Scope> {
  return Effect.sync(() => {
    if (config.stuck.mode === "off") return
    const label = config.stuck.mode === "shadow" ? "shadow mode" : `${config.stuck.mode} mode`
    console.info(`maintenance: ${label}, watcher not implemented yet`)
  })
}
