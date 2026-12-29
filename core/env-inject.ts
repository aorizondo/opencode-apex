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
 * Machines (2.4.43). OpenCode runs a command on another machine with the environment of that machine: none of this
 * computer's variables, and no PATH. Such a command is a remote one, and it gets a stored variable only when the person
 * named that machine in `cred.env.machines` (global config only). Where a command runs: its `workdir` names a machine
 * (`gpu:~/x`) or it names none. A session moved with the `cd` tool has no workdir and no name that apex can read, so it
 * gets nothing. An unknown target gets nothing, and the command's text that mentions a variable it did not get is told
 * to the agent by name (one line on the tool result, names only).
 *
 * A name the command's environment already has is never overridden; a dangerous name (core/env-secrets.ts) is refused.
 */

import { Effect } from "effect"
import type { Scope } from "effect"
import type { Plugin } from "@opencode/plugin/effect"
import { SystemPart } from "@opencode/ai/effect"
import { envBindingsOf, envValueOf, type EnvBinding } from "./env-secrets.js"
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

/** What a machine may receive: every variable ("*") or the listed names. */
export type MachineAllowance = "*" | readonly string[]

export interface EnvInjectOptions {
  readonly source: EnvInjectSource
  /** OpenCode's `machines` flag: on, the prompt says the variables are not set on other machines. */
  readonly machinesFlag: () => Promise<HostFlagState>
  /** `cred.env.machines` (global config only): machine name -> the variables it may receive, or "*" for all. */
  readonly machines: () => Readonly<Record<string, MachineAllowance>>
  /** Does redaction protect this process (module on, strict mode)? */
  readonly redactProtects: () => boolean
  /** Makes a value a known secret of the redactor (default: core/cred.ts registerKnownSecret). */
  readonly register?: (value: string) => void
  readonly now?: () => number
}

/** The line that tells the model how to use them. */
export function envSecretsPrompt(names: readonly string[], machinesOn = false): string {
  return [
    "<env-secrets>",
    "These environment variables hold secrets and are set in your shell commands; their values are hidden. Use them as $NAME, never ask for or print the value:",
    ...names.map((name) => `  - ${name}`),
    ...(machinesOn ? ["These variables are not set on other machines unless the person allows it."] : []),
    "</env-secrets>",
  ].join("\n")
}

let storedSource: EnvInjectSource | undefined

/** The entries the machines may read as `{{cred.NAME}}` (cred.ts sets it with the env-inject source; undefined: none). */
export function setStoredSecretSource(source: EnvInjectSource | undefined): void {
  storedSource = source
}

/**
 * The value of a stored entry that names a variable (`apex:env`), for `{{cred.NAME}}` in a machine's steps. The same
 * source as the shell injection: no dialog, and nothing while the store is locked. Undefined when it is not there.
 */
export function storedSecret(name: string): string | undefined {
  if (storedSource === undefined || !storedSource.unlocked()) return undefined
  const entry = storedSource.entries().find((item) => item.name === name)
  return entry === undefined ? undefined : envValueOf(entry)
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

/** Where a command runs. `local`: this computer. `machine`: a named one. `unknown`: a remote command whose name apex cannot read. */
export type Target =
  | { readonly kind: "local" }
  | { readonly kind: "machine"; readonly name: string }
  | { readonly kind: "unknown"; readonly reason: string }

export interface Decision {
  readonly target: Target
  /** The bindings this command receives. */
  readonly bindings: readonly EnvBinding[]
  /** Why, for the log; never a value. */
  readonly reason: string
}

/** A machine name as a workdir writes it: `gpu:~/x`. Two characters at least, so a Windows drive is not one. */
const MACHINE_PREFIX = /^([A-Za-z][A-Za-z0-9._-]{1,62}):/

/**
 * Where the command runs. Local only when the environment carries this server's own variables (PATH, any case) and the
 * workdir, if any, does not name another machine. OpenCode gives a remote command an environment without them.
 */
export function targetOf(env: Readonly<Record<string, string | undefined>>, workdir: string | undefined): Target {
  const named = namedOf(workdir)
  if (named !== undefined && named !== "local") return { kind: "machine", name: named }
  if (envHas(env, "PATH")) return { kind: "local" }
  if (named === undefined) return { kind: "unknown", reason: "the call names no machine and its environment is not this computer's (the session was moved with cd): the machine's name cannot be known" }
  return { kind: "unknown", reason: "the environment is not this computer's (no PATH)" }
}

/** What the command receives, for the target it runs on. Pure: the same inputs always give the same decision. */
export function decideInjection(input: {
  readonly target: Target
  readonly machines: Readonly<Record<string, MachineAllowance>>
  readonly bindings: readonly EnvBinding[]
}): Decision {
  const { target } = input
  if (target.kind === "local") return { target, bindings: input.bindings, reason: "this computer" }
  if (target.kind === "unknown") return { target, bindings: [], reason: target.reason }
  const allowed = Object.hasOwn(input.machines, target.name) ? input.machines[target.name] : undefined
  if (allowed === undefined) return { target, bindings: [], reason: `machine ${target.name} is not in cred.env.machines` }
  if (allowed === "*") return { target, bindings: input.bindings, reason: `machine ${target.name}: every variable allowed` }
  return { target, bindings: input.bindings.filter((binding) => allowed.includes(binding.name)), reason: `machine ${target.name}: the listed variables` }
}

/** The machine a workdir names (`gpu:~/x` gives `gpu`), or undefined for a plain path. */
function namedOf(workdir: string | undefined): string | undefined {
  return workdir === undefined ? undefined : MACHINE_PREFIX.exec(workdir)?.[1]
}

export interface PendingCall {
  readonly command: unknown
  readonly workdir: string | undefined
}

/**
 * Which pending call a shell command is, and where it runs. The candidates are the pending calls with the same command
 * text. This computer (PATH in the environment): the first candidate that names no other machine.
 * Another machine: only the call whose workdir names a machine AND is, to the letter, the directory OpenCode gives this
 * command (`cwd`: the raw workdir of the shell tool, `gpu:~/x`), so a record that names one machine is never used for a
 * command that runs on another, or for one the agent did not start. Failing that, a call that names no machine (its
 * session was moved with `cd`): the machine is unknown. Undefined when no candidate fits: nothing is injected.
 */
export function pairCall(
  calls: readonly PendingCall[],
  command: string,
  env: Readonly<Record<string, string | undefined>>,
  cwd: string | undefined,
): { readonly index: number; readonly target: Target } | undefined {
  const candidates = calls.flatMap((call, index) => (call.command === command ? [{ index, workdir: call.workdir, name: namedOf(call.workdir) }] : []))
  const found = envHas(env, "PATH")
    ? candidates.find((candidate) => candidate.name === undefined || candidate.name === "local")
    : (candidates.find((candidate) => candidate.name !== undefined && candidate.name !== "local" && candidate.workdir === cwd) ??
      candidates.find((candidate) => candidate.name === undefined))
  return found === undefined ? undefined : { index: found.index, target: targetOf(env, found.workdir) }
}

/** The variables a command's text mentions (`$NAME`, `${NAME}`, `$env:NAME`) and does not receive. Names only. */
export function unsentNames(command: string, all: readonly EnvBinding[], sent: readonly EnvBinding[]): string[] {
  const got = new Set(sent.map((binding) => binding.name))
  return all.filter((binding) => !got.has(binding.name) && mentions(command, binding.name)).map((binding) => binding.name)
}

/** The name is an uppercase POSIX name (core/env-secrets.ts), so it needs no escaping. */
function mentions(command: string, name: string): boolean {
  return new RegExp(`\\$(?:\\{(?:env:)?${name}\\}|(?:env:)?${name}(?![A-Za-z0-9_]))`).test(command)
}

/** The one line added to the tool result: names only. */
export function unsentNote(names: readonly string[], target: Target): string {
  const where = target.kind === "machine" ? target.name : "another machine"
  return `apex: ${names.join(", ")} ${names.length === 1 ? "is" : "are"} not set on ${where}: apex does not send stored secrets to other machines. The person can allow it with cred.env.machines.`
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
    /** Tool call id -> the note for its result, set when the command starts and read when the call ends. */
    const unsent = new Map<unknown, { readonly note: string; readonly at: number }>()
    const prune = () => {
      const limit = now() - PENDING_MS
      while (pending.length > 0 && pending[0]!.at < limit) pending.shift()
      for (const [id, item] of unsent) if (item.at < limit) unsent.delete(id)
    }
    const commandOf = (event: Pending["event"]): unknown => (event.input as { command?: unknown } | undefined)?.command
    const workdirOf = (event: Pending["event"]): string | undefined => {
      const workdir = (event.input as { workdir?: unknown } | undefined)?.workdir
      return typeof workdir === "string" ? workdir : undefined
    }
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
        const note = unsent.get(event.id)?.note
        unsent.delete(event.id)
        if (note === undefined || event.status !== "completed") return
        const { content } = event.result
        // A Code Mode script reads the structured output (`(await tools.shell(…)).output`), not the content the model sees of a direct call.
        const structured = (event.result as { output?: unknown }).output
        const text = structured !== null && typeof structured === "object" ? (structured as { output?: unknown }).output : undefined
        event.result = {
          ...event.result,
          ...(typeof text === "string" ? { output: { ...(structured as object), output: `${text}${text === "" || text.endsWith("\n") ? "" : "\n"}${note}\n` } } : {}),
          content: typeof content === "string" ? `${content}\n${note}` : [...(content ?? []), { type: "text" as const, text: note }],
        }
      }),
    )

    yield* ctx.shell.hook("create.before", (invocation) =>
      Effect.promise(async () => {
        prune()
        // Not the agent's shell tool (the person's terminal, an automation, another plugin): no pending call, nothing to inject.
        const paired = pairCall(pending.map((item) => ({ command: commandOf(item.event), workdir: workdirOf(item.event) })), invocation.command, invocation.env, invocation.cwd)
        if (paired === undefined) return
        const record = pending.splice(paired.index, 1)[0]!
        const plan = await planInjection(options)
        explain(plan)
        const decision = decideInjection({ target: paired.target, machines: options.machines(), bindings: plan.bindings })
        const added = injectBindings(invocation.env, decision.bindings, register)
        const missing = unsentNames(invocation.command, plan.bindings, decision.bindings)
        if (decision.target.kind !== "local" && missing.length > 0) {
          unsent.set(record.id, { note: unsentNote(missing, decision.target), at: now() })
        }
        if (added.length > 0) logOnce(`cred.env.inject:active:${decision.reason}`, "info", `[apex.cred.env] injecting ${added.length} variable(s) into a shell command: ${decision.reason}`)
        else if (plan.bindings.length > 0) logOnce(`cred.env.inject:none:${decision.reason}`, "info", `[apex.cred.env] nothing injected into a shell command: ${decision.reason}`)
      }).pipe(Effect.catchCause(() => Effect.void)),
    )

    // Names only, at the end of the system parts, like apex's other fixed appends. Same gates as the injection.
    yield* ctx.session.hook("context", (event) =>
      Effect.promise(async () => {
        registerAll()
        const plan = await planInjection(options)
        explain(plan)
        if (plan.bindings.length === 0) return
        const machinesOn = (await options.machinesFlag()) === "on"
        event.system.push(SystemPart.make(envSecretsPrompt(plan.bindings.map((binding) => binding.name), machinesOn)))
      }).pipe(Effect.catchCause(() => Effect.void)),
    )
  })
}
