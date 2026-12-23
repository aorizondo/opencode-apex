/**
 * Early output of shell commands (`shell.unbuffer`, opt-in): a few harmless variables added to the environment of each
 * command OpenCode starts, through the `shell` hook `create.before` (packages/plugin/src/effect/shell.ts: it can change
 * `env`, as well as `cwd`, `timeout` and `shell`).
 *
 * Why: OpenCode captures a command's output through a file, not a terminal, and many programs buffer their output when
 * stdout is not a terminal, so lines arrive in big late chunks. These variables ask the program to flush as it writes.
 * Each one only changes WHEN output is written, never WHAT: nothing that adds colour, progress bars or another format.
 *
 *   PYTHONUNBUFFERED=1  Python (also every tool written in it: pip, pytest, ansible…) flushes stdout and stderr on each write.
 *   GIT_FLUSH=1         git flushes its output after each write (documented in git(1): "helps when piping").
 *
 * Left out on purpose: FORCE_COLOR and friends (change the text), NODE_OPTIONS and RUBYOPT (code the person may rely on),
 * and LD_PRELOAD or `stdbuf` wrappers (not in this release). Node, Go, Rust and Java already write as they go; C programs
 * (grep, sed, awk, most coreutils) buffer in libc and need `stdbuf -oL` by hand, see docs/CONFIG.md.
 *
 * A variable the person or the session already set is never touched, and one the command sets itself
 * (`PYTHONUNBUFFERED=0 python x.py`) wins at exec as always.
 *
 * Run: bun test/shell-env.test.ts
 */

import { Effect } from "effect"
import type { Scope } from "effect"
import type { Plugin } from "@opencode/plugin/effect"
import { featureOff, hostHas } from "./compat.js"

export const UNBUFFER_ENV: Readonly<Record<string, string>> = {
  PYTHONUNBUFFERED: "1",
  GIT_FLUSH: "1",
}

/** Adds each variable that is not there yet. Names compare case-insensitively (Windows environments are). Returns the names added. */
export function addUnbufferEnv(env: Record<string, string | undefined>, wanted: Readonly<Record<string, string>> = UNBUFFER_ENV): string[] {
  const present = new Set(Object.keys(env).map((key) => key.toUpperCase()))
  const added: string[] = []
  for (const [key, value] of Object.entries(wanted)) {
    if (present.has(key.toUpperCase())) continue
    env[key] = value
    added.push(key)
  }
  return added
}

/** Registers the hook. A host without `shell.hook` (OpenCode before 2.6) logs one line and goes on. */
export function registerShellEnv(ctx: Plugin.Context): Effect.Effect<void, never, Scope.Scope> {
  return Effect.gen(function* () {
    if (!hostHas(ctx, "shell.hook")) return featureOff("shell.unbuffer", "this OpenCode has no shell hooks")
    yield* ctx.shell.hook("create.before", (input) => Effect.sync(() => void addUnbufferEnv(input.env)))
  })
}
