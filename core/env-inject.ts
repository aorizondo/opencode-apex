/**
 * Shell injection of .kdbx secrets (2.4.14, `cred.env.inject`, opt-in).
 *
 * Every .kdbx entry that names an environment variable (core/env-secrets.ts) is put into the environment of the
 * AGENT's shell commands, and only the names are listed in the prompt (`<env-secrets>`, one line on using `$NAME`).
 * The model never sees a value; what a command prints comes back through the redactor as a marker.
 *
 * Which shells. The `shell` hook `create.before` fires for EVERY command OpenCode starts: the agent's `shell` tool (also
 * inside Code Mode and in the background), the person's `!command` in a session, an automation's shell action and
 * anything that calls `POST /shell`. The hook carries no session, tool call or caller, so apex tells the agent's
 * command apart by pairing it with the `execute.before` hook of the `shell` tool, which does: that hook records the
 * call, and `create.before` consumes the record whose command text is equal (`execute.after` drops one that never ran). A command with no record (the person's
 * terminal, an automation, another plugin) gets nothing. Limits: another plugin that rewrites `input.command` between
 * the two hooks makes the pair fail (nothing is injected, and the model's `$NAME` is then empty); the person typing the
 * very same text as a command the agent has queued in the same few milliseconds could take its record.
 *
 * Gates, all or nothing (the same answer for the prompt and for the injection):
 *  - the store is unlocked (the file read, the password resolves). Locked: nothing is injected and nothing is asked
 *    from inside the hook;
 *  - OpenCode's own `experimental.env_secrets` is not on (it injects its own table; the mirror, core/env-mirror.ts,
 *    is how the two meet);
 *  - redaction is on, in strict mode: an injected value is registered as a known secret of the redactor (any length
 *    from MIN_ENV_VALUE) BEFORE it enters an environment, so its echo comes back as a marker. Without that, nothing is
 *    injected and the log says why once.
 * A name the command's environment already has is never overridden; a dangerous name (core/env-secrets.ts) is refused.
 */

import { Effect } from "effect"
import type { Scope } from "effect"
import type { Plugin } from "@opencode/plugin/effect"
import { SystemPart } from "@opencode/ai/effect"
import { envBindingsOf, type EnvBinding } from "./env-secrets.js"
import { registerKnownSecret, type CredEntry } from "./cred.js"
import { featureOff, hostHas, logOnce } from "./compat.js"
import type { HostFlagState } from "./host-flag.js"

/** Tools whose command text is paired with the shell hook. */
const SHELL_TOOLS: ReadonlySet<string> = new Set(["shell", "bash"])
/**
 * How long an `execute.before` record may wait for its `create.before`. The person's permission is asked BETWEEN the two, so it is
 * long; a call that ends without starting a command (denied, stopped) drops its record in `execute.after`.
 */
const PENDING_MS = 60 * 60_000

export interface EnvInjectSource {
  /** Entries of the store (the process's synced index). */
  readonly entries: () => CredEntry[]
  /** False while the file cannot be read or its password does not resolve. */
  readonly unlocked: () => boolean
}

export interface EnvInjectOptions {
  readonly source: EnvInjectSource
  /** OpenCode's own `env_secrets` flag. */
  readonly hostFlag: () => Promise<HostFlagState>
  /** Does redaction protect this process (module on, strict mode)? */
  readonly redactProtects: () => boolean
  /** Makes a value a known secret of the redactor (default: core/cred.ts registerKnownSecret). */
  readonly register?: (value: string) => void
  readonly now?: () => number
}

/** The line that tells the model how to use them. */
export function envSecretsPrompt(names: readonly string[]): string {
  return [
    "<env-secrets>",
    "These environment variables hold secrets and are set in your shell commands; their values are hidden. Use them as $NAME, never ask for or print the value:",
    ...names.map((name) => `  - ${name}`),
    "</env-secrets>",
  ].join("\n")
}

export interface InjectPlan {
  readonly bindings: readonly EnvBinding[]
  /** Why nothing (or less) is injected, for the log; never a value. */
  readonly notes: readonly string[]
}

/** What may be injected right now. Async only for the host flag. */
export async function planInjection(options: EnvInjectOptions): Promise<InjectPlan> {
  if (!options.source.unlocked()) return { bindings: [], notes: ["the credential store is locked (file unreadable or password unresolved): nothing is injected"] }
  if (!options.redactProtects()) {
    return { bindings: [], notes: ["redaction is off or in warn mode (redact module, redact.mode strict): an injected value would come back unmasked, so nothing is injected"] }
  }
  if ((await options.hostFlag()) === "on") return { bindings: [], notes: ["OpenCode's own env_secrets flag is on: it injects its own secrets, so apex does not"] }
  const { bindings, skipped } = envBindingsOf(options.source.entries())
  return {
    bindings,
    notes: skipped.map((item) => `entry "${item.entryName}" names ${item.name}: ${item.reason}; skipped`),
  }
}

function envHas(env: Record<string, string | undefined>, name: string): boolean {
  const upper = name.toUpperCase()
  return Object.keys(env).some((key) => key.toUpperCase() === upper)
}

/** Adds each binding the environment does not have. Returns the names added. */
export function injectBindings(env: Record<string, string | undefined>, bindings: readonly EnvBinding[], register: (value: string) => void): string[] {
  const added: string[] = []
  for (const binding of bindings) {
    if (envHas(env, binding.name)) continue
    // Known to the redactor first: if this line is reached the value is always covered.
    register(binding.value)
    env[binding.name] = binding.value
    added.push(binding.name)
  }
  return added
}

interface Pending {
  readonly id: unknown
  /** The hook's own event: read late, so that a later hook that changes the command (a restored marker) still pairs. */
  readonly event: { readonly input?: unknown }
  readonly at: number
}

export function registerEnvInject(ctx: Plugin.Context, options: EnvInjectOptions): Effect.Effect<void, never, Scope.Scope> {
  return Effect.gen(function* () {
    if (!hostHas(ctx, "shell.hook")) return featureOff("cred.env.inject", "this OpenCode has no shell hooks")
    const register = options.register ?? registerKnownSecret
    const now = options.now ?? Date.now
    const pending: Pending[] = []
    const prune = () => {
      const limit = now() - PENDING_MS
      while (pending.length > 0 && pending[0]!.at < limit) pending.shift()
    }
    const commandOf = (event: Pending["event"]): unknown => (event.input as { command?: unknown } | undefined)?.command
    /**
     * The values are known to the redactor before any is injected: after a restart the stored history can already hold one, and one
     * shorter than `cred.minLength` is not in the store's own patterns. Now for the first request, and again on every step.
     */
    const registerAll = () => {
      if (!options.source.unlocked() || !options.redactProtects()) return
      for (const binding of envBindingsOf(options.source.entries()).bindings) register(binding.value)
    }
    registerAll()
    const explain = (plan: InjectPlan) => {
      for (const note of plan.notes) logOnce(`cred.env.inject:${note}`, "info", `[apex.cred.env] ${note}`)
    }

    yield* ctx.tool.hook("execute.before", (event) =>
      Effect.sync(() => {
        if (!SHELL_TOOLS.has(event.tool)) return
        const command = commandOf(event)
        if (typeof command !== "string" || command === "") return
        prune()
        pending.push({ id: event.id, event, at: now() })
      }),
    )
    yield* ctx.tool.hook("execute.after", (event) =>
      Effect.sync(() => {
        if (!SHELL_TOOLS.has(event.tool)) return
        const index = pending.findIndex((item) => item.id !== undefined && item.id === event.id)
        if (index >= 0) pending.splice(index, 1)
      }),
    )

    yield* ctx.shell.hook("create.before", (invocation) =>
      Effect.promise(async () => {
        prune()
        const index = pending.findIndex((item) => commandOf(item.event) === invocation.command)
        // Not the agent's shell tool (the person's terminal, an automation, another plugin): nothing to inject.
        if (index < 0) return
        pending.splice(index, 1)
        const plan = await planInjection(options)
        explain(plan)
        const added = injectBindings(invocation.env, plan.bindings, register)
        if (added.length > 0) logOnce(`cred.env.inject:active`, "info", `[apex.cred.env] injecting ${plan.bindings.length} variable(s) into the agent's shell commands`)
      }).pipe(Effect.catchCause(() => Effect.void)),
    )

    // Names only, at the end of the system parts, like apex's other fixed appends. Same gates as the injection.
    yield* ctx.session.hook("context", (event) =>
      Effect.promise(async () => {
        registerAll()
        const plan = await planInjection(options)
        explain(plan)
        if (plan.bindings.length === 0) return
        event.system.push(SystemPart.make(envSecretsPrompt(plan.bindings.map((binding) => binding.name))))
      }).pipe(Effect.catchCause(() => Effect.void)),
    )
  })
}
