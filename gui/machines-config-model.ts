/**
 * Setup view of the machines panel (gui/machines-config.ts draws it): the pure rules. The view parses `machines.config.get`
 * into drafts, edits them, runs the checks that mirror the server's refusals before anything is staged, builds the
 * `machines.config.stage` payloads and reads the staged reply. Nothing here draws, calls RPC or sees a secret: a value the
 * server masks stays masked, and a credential's value never reaches this file (only variable names do).
 *
 * Desktop loads gui/ as it is, so this file imports only the settings helpers and the text keys next to it. Tested by
 * test/machines-config-model.test.ts.
 */
import { canConfirm, diffLines, errorOf, IDLE, isRpcUnavailable, nonceOf, pendingOf, reducePending, type PendingState } from "./settings-model"
import type { ConfigKey } from "./machines-config-text"

// --- Wire shapes (copies of rpc-ui.ts: gui/ does not import it) ------------------------------------------------------------

/** The six edits `machines.config.stage` takes. */
export type ConfigOp = "provider.put" | "provider.remove" | "environment.put" | "environment.remove" | "credMachines.put" | "credMachines.remove"

export interface StagePayload {
  op: ConfigOp
  name: string
  value?: unknown
}

/** Refusals of the three machines config methods (rpc-ui.ts MACHINES_*_CODES). Each one has a text in machines-config-text.ts. */
export const REFUSAL_CODES = [
  "disabled",
  "invalid",
  "in-use",
  "busy",
  "unknown-provider",
  "unknown-var",
  "literal-secret",
  "conflict",
  "not-implemented",
  "no-ui",
  "unavailable",
  "locked",
  "exists",
  "not-found",
  "open-already",
] as const

/**
 * Why the server refused a value (core/machines-edit.ts MACHINES_EDIT_REASONS), next to the refusal's code. Each one has a
 * text in machines-config-text.ts (`reason.<code>`).
 */
export const REASON_CODES = [
  "shape",
  "unknown-key",
  "exec-list",
  "text",
  "required",
  "positive-integer",
  "boolean",
  "number-list",
  "capture-json",
  "capture-path",
  "log-template",
  "steps-max",
  "string-long",
  "template-root",
  "masked",
  "literal-secret",
  "name-pattern",
  "not-in-config",
  "names-list",
  "locked",
  "unknown-provider",
  "unknown-var",
  "in-use",
  "provider-recorded",
  "provider-named",
  "machine-recorded",
] as const

/** Reasons whose text names the subject; each has a `reason.<code>.none` text for a refusal that leaves the subject out. */
export const SUBJECT_REASONS = ["template-root", "locked", "unknown-provider", "unknown-var", "provider-recorded", "provider-named", "machine-recorded"] as const

/** Warnings the stage reply may carry next to a review (they do not stop it). */
export const WARNING_CODES = ["cred-missing", "store-locked", "unknown-machine", "var-unbound", "wildcard", "door-fixed-name"] as const

/** Problems the panel finds before it stages anything. Each one mirrors a server refusal. */
export const PROBLEM_CODES = [
  "name-invalid",
  "name-taken",
  "steps-max",
  "step-shape",
  "arg-empty",
  "step-keys",
  "string-long",
  "literal-secret",
  "no-changes",
  "template-root",
  "log-template",
  "provider-missing",
  "provider-in-use",
  "provider-named",
  "machine-recorded",
  "provider-changed-recorded",
  "providers-locked",
  "var-key",
  "var-duplicate",
  "var-unknown",
] as const
export type ProblemCode = (typeof PROBLEM_CODES)[number]
export interface Problem {
  code: ProblemCode
  subject?: string
}

// --- Drafts -----------------------------------------------------------------------------------------------------------------

export const PHASES = ["create", "connect", "suspend", "destroy"] as const
export type Phase = (typeof PHASES)[number]
export type StepKind = "exec" | "http"
/** How a phase was written: one step as an object, several (or any array) as an array, none when the key is absent. */
export type Shape = "none" | "one" | "many"
/** "locked": another provider holds a literal secret, so every provider is read-only (the server refuses provider writes). */
export type ReadOnlyReason = "personal" | "masked" | "unknown" | "locked"

export const NAME_PATTERN = /^[a-z][a-z0-9-]{1,62}$/
export const MAX_STEPS = 20
export const MAX_STRING = 4096

/** One step. Only `argv` (exec) and `method` / `url` (http) are edited; `raw` keeps every other key so a save loses nothing. */
export interface StepDraft {
  kind: StepKind
  argv: string[]
  method: string
  url: string
  raw: Record<string, unknown>
}
export interface VarDraft {
  key: string
  value: unknown
}
export interface ProviderDraft {
  name: string
  phases: Record<Phase, StepDraft[]>
  shapes: Record<Phase, Shape>
  vars: VarDraft[]
  /** Keys the panel does not edit (onlineTimeoutMs, ...), written back as they were. */
  extra: Record<string, unknown>
}
export interface EnvDraft {
  name: string
  provider: string
  vars: VarDraft[]
  extra: Record<string, unknown>
}
export interface ProviderEntry {
  name: string
  raw: unknown
  draft: ProviderDraft
  readOnly?: ReadOnlyReason
}
export interface EnvEntry {
  name: string
  raw: unknown
  draft: EnvDraft
  readOnly?: ReadOnlyReason
}
/** A machine's variables: all of them (`"*"`) or the named ones. */
export interface CredSelection {
  all: boolean
  vars: string[]
}
export interface CredEntry {
  machine: string
  sel: CredSelection
  readOnly?: "personal"
}
export interface SetupModel {
  providers: ProviderEntry[]
  environments: EnvEntry[]
  creds: CredEntry[]
  credVars: string[]
  credNames: string[]
  recorded: string[]
  busy: boolean
  personal: string[]
  /** Providers that hold a literal secret ("[masked]"). While any does, no provider can be written. */
  lockedBy: string[]
}

const TEMPLATE_ROOTS = ["name", "root", "workerPath", "serverUrl", "linkUrl", "env", "vars", "binding", "join", "cred"]
const EXEC_KEYS = ["exec", "cwd", "env", "stdin", "capture", "detach", "log", "timeoutMs"]
const HTTP_KEYS = ["method", "url", "headers", "json", "body", "expect", "capture", "timeoutMs"]
/** Keys whose literal values are secrets: the server's list plus password, cookie and x-auth. Under them only a template is accepted. */
const SECRET_KEY = /authorization|token|key|secret|password|cookie|x-auth/i
/**
 * The one accepted form of a secret, checked as the server does (core/machines-edit.ts): {{cred.NAME}} or {{env.NAME}} (an
 * optional ?), with an optional Bearer, Basic or Token before it, in any letter case.
 */
const SECRET_SCHEME = /^(?:bearer|basic|token)\s+/i
const SECRET_FORM = /^\{\{\s*(?:cred\.[^{}?]+?|env\.[A-Za-z0-9_.-]+)\??\s*\}\}$/
/** True for a value the server takes under a secret-looking key (a template, nothing else). */
export function isSecretForm(value: unknown): boolean {
  return typeof value === "string" && SECRET_FORM.test(value.replace(SECRET_SCHEME, ""))
}
const TEMPLATE = /\{\{\s*([^}]*?)\s*\}\}/g
/** Template roots a command's `log` may not use (core/machines-edit.ts LOG_FORBIDDEN): binding., cred., env. and join, `?` or not. */
const LOG_FORBIDDEN = (inside: string): boolean => {
  const root = inside.trim().replace(/\?$/, "")
  return root === "join" || ["binding.", "cred.", "env."].some((prefix) => root.startsWith(prefix))
}
/** What the server writes in place of a literal secret (core/config.ts masking). */
export const MASK = "[masked]"

const isObj = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value)
const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [])
const omit = (value: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> =>
  Object.fromEntries(Object.entries(value).filter(([key]) => !keys.includes(key)))

/** The door's own credential (core/machines-door-client.ts DOOR_SECRET): listed, never shown, never edited from the panel. */
export const DOOR_CREDENTIAL = "apex-machines-door"

/** True when `path` is set in the personal file, or one of its parents is. A personal value is read-only here. */
export function coveredBy(path: string, personal: readonly string[]): boolean {
  return personal.some((entry) => path === entry || path.startsWith(`${entry}.`))
}

function containsMask(value: unknown): boolean {
  try {
    return (JSON.stringify(value) ?? "").includes(MASK)
  } catch {
    return true
  }
}

function readOnlyOf(path: string, raw: unknown, personal: readonly string[], parsed: boolean): ReadOnlyReason | undefined {
  if (coveredBy(path, personal)) return "personal"
  if (containsMask(raw)) return "masked"
  return parsed ? undefined : "unknown"
}

// --- Parsing ----------------------------------------------------------------------------------------------------------------

function parseStep(value: unknown): StepDraft | undefined {
  if (!isObj(value)) return undefined
  if (Array.isArray(value.exec) && !("http" in value)) {
    if (value.exec.length === 0 || !value.exec.every((item) => typeof item === "string")) return undefined
    return { kind: "exec", argv: [...(value.exec as string[])], method: "", url: "", raw: value }
  }
  if (isObj(value.http) && typeof value.http.url === "string" && !("exec" in value)) {
    const method = typeof value.http.method === "string" ? value.http.method : ""
    return { kind: "http", argv: [], method, url: value.http.url, raw: value }
  }
  return undefined
}

function parseSteps(value: unknown): { steps: StepDraft[]; shape: Shape } | undefined {
  if (value === undefined) return { steps: [], shape: "none" }
  if (Array.isArray(value)) {
    const steps = value.map(parseStep)
    return steps.every((step): step is StepDraft => step !== undefined) ? { steps, shape: "many" } : undefined
  }
  const step = parseStep(value)
  return step ? { steps: [step], shape: "one" } : undefined
}

function parseVars(value: unknown): VarDraft[] | undefined {
  if (value === undefined) return []
  if (!isObj(value)) return undefined
  return Object.entries(value).map(([key, item]) => ({ key, value: item }))
}

export function emptyProvider(name: string): ProviderDraft {
  return {
    name,
    phases: { create: [], connect: [], suspend: [], destroy: [] },
    shapes: { create: "none", connect: "none", suspend: "none", destroy: "none" },
    vars: [],
    extra: {},
  }
}

function parseProviderShape(name: string, raw: unknown): ProviderDraft | undefined {
  if (!isObj(raw)) return undefined
  const phases = emptyProvider(name).phases
  const shapes = emptyProvider(name).shapes
  for (const phase of PHASES) {
    const got = parseSteps(raw[phase])
    if (!got) return undefined
    phases[phase] = got.steps
    shapes[phase] = got.shape
  }
  const vars = parseVars(raw.vars)
  if (!vars) return undefined
  return { name, phases, shapes, vars, extra: omit(raw, [...PHASES, "vars"]) }
}

/** One provider of `machines.config.get`. Unknown or masked shapes stay as `raw` and are read-only. */
export function parseProvider(name: string, raw: unknown, personal: readonly string[]): ProviderEntry {
  const draft = parseProviderShape(name, raw)
  return { name, raw, draft: draft ?? emptyProvider(name), readOnly: readOnlyOf(`machines.providers.${name}`, raw, personal, draft !== undefined) }
}

/** One environment (a machine): its provider and its variables. */
export function parseEnvironment(name: string, raw: unknown, personal: readonly string[]): EnvEntry {
  const vars = isObj(raw) ? parseVars(raw.vars) : undefined
  const ok = isObj(raw) && typeof raw.provider === "string" && vars !== undefined
  const draft: EnvDraft = ok
    ? { name, provider: (raw as Record<string, unknown>).provider as string, vars: vars ?? [], extra: omit(raw as Record<string, unknown>, ["provider", "vars"]) }
    : { name, provider: "", vars: [], extra: {} }
  return { name, raw, draft, readOnly: readOnlyOf(`machines.environments.${name}`, raw, personal, ok) }
}

/** A machine's variables from `cred.env.machines`: "*" is all of them, a list is the named ones. */
export function selectionOf(value: unknown): CredSelection {
  if (value === "*") return { all: true, vars: [] }
  return { all: false, vars: strings(value) }
}

/** The whole setup model from `machines.config.get`. Undefined when the reply is not an object at all. */
export function parseView(view: unknown): SetupModel | undefined {
  if (!isObj(view)) return undefined
  const personal = strings(view.personal)
  const providersRaw = isObj(view.providers) ? view.providers : {}
  const envRaw = isObj(view.environments) ? view.environments : {}
  const credRaw = isObj(view.credMachines) ? view.credMachines : {}
  const recorded = strings(view.recorded).sort()
  const machines = [...new Set([...Object.keys(envRaw), ...Object.keys(credRaw), ...recorded])].sort()
  const parsed = Object.keys(providersRaw).sort().map((name) => parseProvider(name, providersRaw[name], personal))
  const lockedBy = parsed.filter((entry) => containsMask(entry.raw)).map((entry) => entry.name)
  const providers = parsed.map((entry) => (entry.readOnly === undefined && lockedBy.length > 0 ? { ...entry, readOnly: "locked" as const } : entry))
  return {
    providers,
    environments: Object.keys(envRaw).sort().map((name) => parseEnvironment(name, envRaw[name], personal)),
    creds: machines.map((machine) => ({
      machine,
      sel: selectionOf(credRaw[machine]),
      ...(coveredBy(`cred.env.machines.${machine}`, personal) ? { readOnly: "personal" as const } : {}),
    })),
    credVars: strings(view.credVars).sort(),
    credNames: strings(view.credNames).sort(),
    recorded,
    busy: view.busy === true,
    personal,
    lockedBy,
  }
}

/** Refused before staging: while a provider holds a literal secret, every provider write is refused (the whole providers record is checked). */
export function providerWriteProblems(model: SetupModel): Problem[] {
  return model.lockedBy.length > 0 ? [{ code: "providers-locked", subject: model.lockedBy.join(", ") }] : []
}

/** Machines whose variables can be set: every environment, every credential entry and every recorded machine. */
export function machineNames(model: SetupModel): string[] {
  return model.creds.map((entry) => entry.machine)
}

/** The writes stop while a machine operation runs (saving opencode.json reloads apex and would cut it). */
export function writesBlocked(model: SetupModel): "busy" | undefined {
  return model.busy ? "busy" : undefined
}

const stableJson = (value: unknown): string =>
  JSON.stringify(value, (_key, item: unknown) => (isObj(item) ? Object.fromEntries(Object.entries(item).sort(([x], [y]) => (x < y ? -1 : 1))) : item))

/** Every staging control (Add, Remove, Save, Confirm, the credential checkboxes) is off while this is true: no model yet, or an operation runs. */
export function stagingBlocked(model: SetupModel | undefined): boolean {
  return model === undefined || model.busy
}

/** The pending change a new stage (or a close, or a back) replaces: it is cancelled with settings.cancel, so none is left behind. */
export function replacementCancels(review: { pendingID: string } | undefined): string | undefined {
  return review?.pendingID
}

/** Two drafts that would write the same config value: there is nothing to save. */
export function sameContent(a: unknown, b: unknown): boolean {
  return stableJson(a) === stableJson(b)
}

export const isDoorCredential = (name: string): boolean => name === DOOR_CREDENTIAL

// --- Editing (every helper returns a new draft) ------------------------------------------------------------------------------

export function newProvider(name: string): ProviderDraft {
  return emptyProvider(name)
}

export function newEnvironment(name: string, provider: string): EnvDraft {
  return { name, provider, vars: [], extra: {} }
}

/** A blank step of one kind, appended to a phase. Refused (returns the draft) at MAX_STEPS. */
export function addStep(draft: ProviderDraft, phase: Phase, kind: StepKind): ProviderDraft {
  const steps = draft.phases[phase]
  if (steps.length >= MAX_STEPS) return draft
  const step: StepDraft = kind === "exec" ? { kind, argv: [], method: "", url: "", raw: { exec: [] } } : { kind, argv: [], method: "", url: "", raw: { http: { url: "" } } }
  return { ...draft, phases: { ...draft.phases, [phase]: [...steps, step] }, shapes: { ...draft.shapes, [phase]: draft.shapes[phase] === "none" ? "one" : draft.shapes[phase] } }
}

/** Adds an argument at the end of a command (a blank one until it is typed). */
export function addArg(draft: ProviderDraft, phase: Phase, index: number, value = ""): ProviderDraft {
  return replaceStep(draft, phase, index, (step) => ({ ...step, argv: [...step.argv, value] }))
}

export function removeArg(draft: ProviderDraft, phase: Phase, index: number, at: number): ProviderDraft {
  return replaceStep(draft, phase, index, (step) => ({ ...step, argv: step.argv.filter((_, item) => item !== at) }))
}

/** Moves one argument up (delta -1) or down (delta 1); a move past either end changes nothing. Arguments are never re-split. */
export function moveArg(draft: ProviderDraft, phase: Phase, index: number, at: number, delta: -1 | 1): ProviderDraft {
  return replaceStep(draft, phase, index, (step) => {
    const argv = [...step.argv]
    const to = at + delta
    if (to < 0 || to >= argv.length) return step
    const [arg] = argv.splice(at, 1)
    if (arg !== undefined) argv.splice(to, 0, arg)
    return { ...step, argv }
  })
}

export function removeStep(draft: ProviderDraft, phase: Phase, index: number): ProviderDraft {
  return { ...draft, phases: { ...draft.phases, [phase]: draft.phases[phase].filter((_, at) => at !== index) } }
}

/** Moves a step one place up (delta -1) or down (delta 1); a move past either end changes nothing. */
export function moveStep(draft: ProviderDraft, phase: Phase, index: number, delta: -1 | 1): ProviderDraft {
  const steps = [...draft.phases[phase]]
  const to = index + delta
  if (to < 0 || to >= steps.length) return draft
  const [step] = steps.splice(index, 1)
  if (step) steps.splice(to, 0, step)
  return { ...draft, phases: { ...draft.phases, [phase]: steps } }
}

function replaceStep(draft: ProviderDraft, phase: Phase, index: number, change: (step: StepDraft) => StepDraft): ProviderDraft {
  const steps = draft.phases[phase].map((step, at) => (at === index ? change(step) : step))
  return { ...draft, phases: { ...draft.phases, [phase]: steps } }
}

export function setArgv(draft: ProviderDraft, phase: Phase, index: number, argv: string[]): ProviderDraft {
  return replaceStep(draft, phase, index, (step) => ({ ...step, argv }))
}

export function setHttp(draft: ProviderDraft, phase: Phase, index: number, method: string, url: string): ProviderDraft {
  return replaceStep(draft, phase, index, (step) => ({ ...step, method, url }))
}

export function addVar(vars: readonly VarDraft[], key: string, value: unknown): VarDraft[] {
  return [...vars, { key, value }]
}

export function removeVar(vars: readonly VarDraft[], index: number): VarDraft[] {
  return vars.filter((_, at) => at !== index)
}

/** The text a value shows in an editor: a string as it is, anything else as JSON. */
export function textOfValue(value: unknown): string {
  if (typeof value === "string") return value
  try {
    return JSON.stringify(value) ?? ""
  } catch {
    return ""
  }
}

/** The value a saved editor text stands for: an untouched non-string keeps its own JSON value. */
export function valueFromText(original: unknown, text: string): unknown {
  return text === textOfValue(original) ? original : text
}

export function selectVar(sel: CredSelection, name: string, on: boolean): CredSelection {
  const without = sel.vars.filter((item) => item !== name)
  return { all: false, vars: on ? [...without, name].sort() : without }
}

export function selectAll(sel: CredSelection, on: boolean): CredSelection {
  return on ? { all: true, vars: [] } : { all: false, vars: sel.vars }
}

// --- Checks (mirror the server's refusals; the server still checks everything) -------------------------------------------------

export function nameProblem(name: string): Problem | undefined {
  return NAME_PATTERN.test(name) ? undefined : { code: "name-invalid" }
}

/** The keys under which a literal secret sits (headers, JSON values, an exec step's environment), read the way the server reads them. */
export function literalSecretKeys(value: unknown, out: string[] = []): string[] {
  if (Array.isArray(value)) for (const item of value) literalSecretKeys(item, out)
  else if (isObj(value))
    for (const [key, item] of Object.entries(value)) {
      if (SECRET_KEY.test(key) && typeof item === "string") {
        if (!isSecretForm(item)) out.push(key)
      } else literalSecretKeys(item, out)
    }
  return out
}

function stepProblems(step: StepDraft): Problem[] {
  const out: Problem[] = []
  if (step.kind === "exec") {
    out.push(...literalSecretKeys(step.raw.env).map((subject) => ({ code: "literal-secret" as const, subject })))
    if (step.argv.length === 0) out.push({ code: "step-shape" })
    if (step.argv.some((arg) => arg.length === 0)) out.push({ code: "arg-empty" })
    if (Object.keys(step.raw).some((key) => !EXEC_KEYS.includes(key))) out.push({ code: "step-keys" })
    // The log file's name is rendered: no captured value, secret or join string in it (the server refuses them too).
    if (typeof step.raw.log === "string" && [...step.raw.log.matchAll(TEMPLATE)].some((match) => LOG_FORBIDDEN(match[1] ?? ""))) out.push({ code: "log-template" })
    return out
  }
  if (step.url.trim() === "") out.push({ code: "step-shape" })
  if (Object.keys(step.raw).some((key) => key !== "http")) out.push({ code: "step-keys" })
  const http = isObj(step.raw.http) ? step.raw.http : {}
  if (Object.keys(http).some((key) => !HTTP_KEYS.includes(key))) out.push({ code: "step-keys" })
  const secrets = [...literalSecretKeys(http.headers), ...literalSecretKeys(http.json)]
  out.push(...secrets.map((subject) => ({ code: "literal-secret" as const, subject })))
  return out
}

function templateProblems(texts: readonly string[]): Problem[] {
  const out: Problem[] = []
  for (const text of texts) {
    if (text.length > MAX_STRING) out.push({ code: "string-long" })
    for (const match of text.matchAll(TEMPLATE)) {
      // `{{name?}}` is the optional form of `{{name}}`: the same root.
      const root = (match[1] ?? "").replace(/\?$/, "").split(".")[0]?.trim() ?? ""
      if (!TEMPLATE_ROOTS.includes(root)) out.push({ code: "template-root", subject: root })
    }
  }
  return out
}

function varProblems(vars: readonly VarDraft[]): Problem[] {
  const out: Problem[] = []
  const seen = new Set<string>()
  for (const item of vars) {
    if (item.key.trim() === "") out.push({ code: "var-key" })
    else if (seen.has(item.key)) out.push({ code: "var-duplicate", subject: item.key })
    seen.add(item.key)
  }
  return out
}

function providerTexts(draft: ProviderDraft): string[] {
  const texts: string[] = []
  for (const phase of PHASES)
    for (const step of draft.phases[phase]) {
      if (step.kind === "exec") texts.push(...step.argv)
      else {
        texts.push(step.url)
        const headers = isObj(step.raw.http) && isObj(step.raw.http.headers) ? step.raw.http.headers : {}
        texts.push(...Object.values(headers).filter((value): value is string => typeof value === "string"))
      }
    }
  for (const item of draft.vars) if (typeof item.value === "string") texts.push(item.value)
  return texts
}

/** Every problem of a provider draft. `providers` are the names that exist now; `isNew` for a name being added. */
export function providerProblems(draft: ProviderDraft, ctx: { isNew: boolean; providers: readonly string[] }): Problem[] {
  const out: Problem[] = []
  const name = nameProblem(draft.name)
  if (name) out.push(name)
  if (ctx.isNew && ctx.providers.includes(draft.name)) out.push({ code: "name-taken" })
  for (const phase of PHASES) {
    if (draft.phases[phase].length > MAX_STEPS) out.push({ code: "steps-max", subject: phase })
    for (const step of draft.phases[phase]) out.push(...stepProblems(step))
  }
  out.push(...varProblems(draft.vars), ...templateProblems(providerTexts(draft)))
  return out
}

/** Problems of an environment. `previousProvider` is the provider it has now (undefined for a new one). */
export function environmentProblems(
  draft: EnvDraft,
  ctx: { isNew: boolean; providers: readonly string[]; environments: readonly string[]; recorded: readonly string[]; previousProvider?: string },
): Problem[] {
  const out: Problem[] = []
  const name = nameProblem(draft.name)
  if (name) out.push(name)
  if (ctx.isNew && ctx.environments.includes(draft.name)) out.push({ code: "name-taken" })
  if (draft.provider === "" || !ctx.providers.includes(draft.provider)) out.push({ code: "provider-missing", subject: draft.provider })
  if (ctx.recorded.includes(draft.name) && ctx.previousProvider !== undefined && ctx.previousProvider !== draft.provider) out.push({ code: "provider-changed-recorded" })
  out.push(...varProblems(draft.vars), ...templateProblems(draft.vars.flatMap((item) => (typeof item.value === "string" ? [item.value] : []))))
  return out
}

/**
 * Removing a provider: refused while a recorded machine uses it, or while a machine's setup still names it (the server
 * refuses both, core/machines-edit.ts provider.remove: provider-recorded, provider-named).
 */
export function removeProviderProblems(name: string, ctx: { environments: readonly { name: string; provider: string }[]; recorded: readonly string[] }): Problem[] {
  return ctx.environments
    .filter((env) => env.provider === name)
    .map((env) => ({ code: ctx.recorded.includes(env.name) ? ("provider-in-use" as const) : ("provider-named" as const), subject: env.name }))
}

/** Removing an environment: refused while its machine is recorded. */
export function removeEnvironmentProblems(name: string, recorded: readonly string[]): Problem[] {
  return recorded.includes(name) ? [{ code: "machine-recorded", subject: name }] : []
}

/** A variable selection: every name must be one `machines.config.get` lists. */
export function credProblems(sel: CredSelection, credVars: readonly string[]): Problem[] {
  return sel.vars.filter((name) => !credVars.includes(name)).map((name) => ({ code: "var-unknown" as const, subject: name }))
}

// --- Staging payloads ----------------------------------------------------------------------------------------------------

function stepValue(step: StepDraft): Record<string, unknown> {
  if (step.kind === "exec") return { ...step.raw, exec: [...step.argv] }
  const http: Record<string, unknown> = { ...(isObj(step.raw.http) ? step.raw.http : {}), url: step.url.trim() }
  if (step.method.trim() === "") delete http.method
  else http.method = step.method.trim()
  return { ...step.raw, http }
}

/** The provider as the config file holds it (keys the panel does not edit are kept). */
export function providerValue(draft: ProviderDraft): Record<string, unknown> {
  const out: Record<string, unknown> = { ...draft.extra }
  if (draft.vars.length > 0) out.vars = Object.fromEntries(draft.vars.map((item) => [item.key, item.value]))
  for (const phase of PHASES) {
    const steps = draft.phases[phase]
    if (steps.length === 0) continue
    out[phase] = steps.length === 1 && draft.shapes[phase] !== "many" ? stepValue(steps[0] as StepDraft) : steps.map(stepValue)
  }
  return out
}

export function environmentValue(draft: EnvDraft): Record<string, unknown> {
  const out: Record<string, unknown> = { ...draft.extra, provider: draft.provider }
  if (draft.vars.length > 0) out.vars = Object.fromEntries(draft.vars.map((item) => [item.key, item.value]))
  return out
}

export const providerPayload = (draft: ProviderDraft): StagePayload => ({ op: "provider.put", name: draft.name, value: providerValue(draft) })
export const providerRemovePayload = (name: string): StagePayload => ({ op: "provider.remove", name })
export const environmentPayload = (draft: EnvDraft): StagePayload => ({ op: "environment.put", name: draft.name, value: environmentValue(draft) })
export const environmentRemovePayload = (name: string): StagePayload => ({ op: "environment.remove", name })

/** A machine's variables: "*" for all, the sorted names otherwise; no variable at all removes the entry. */
export function credPayload(machine: string, sel: CredSelection): StagePayload {
  if (!sel.all && sel.vars.length === 0) return { op: "credMachines.remove", name: machine }
  return { op: "credMachines.put", name: machine, value: sel.all ? "*" : [...sel.vars].sort() }
}

/** Plain words before "*": every variable of every stored credential goes to the machine. */
export const needsWildcardConfirm = (sel: CredSelection): boolean => sel.all

// --- The staged reply and the review -----------------------------------------------------------------------------------------

export interface Warning {
  code: string
  subject?: string
}

export function warningsOf(value: unknown): Warning[] {
  if (!Array.isArray(value)) return []
  return value
    .filter(isObj)
    .filter((item): item is Record<string, unknown> & { code: string } => typeof item.code === "string")
    .map((item) => ({ code: item.code, ...(typeof item.subject === "string" ? { subject: item.subject } : {}) }))
}

/** A refusal of the server: its code, and when the rule knows them the field (keys and step positions), the reason and a name. */
export interface Refusal {
  code: string
  field?: (string | number)[]
  reason?: string
  subject?: string
}

export type StageOutcome =
  | { kind: "review"; reply: Record<string, unknown>; warnings: Warning[] }
  | ({ kind: "refused" } & Refusal)
  | { kind: "unavailable" }
  | { kind: "unreadable" }

/** The field, reason and subject of a refusal reply, when they have the shape the server sends. */
function refusalOf(code: string, reply: Record<string, unknown>): Refusal {
  const field = Array.isArray(reply.field) && reply.field.every((item) => typeof item === "string" || typeof item === "number") ? (reply.field as (string | number)[]) : undefined
  return {
    code,
    ...(field ? { field } : {}),
    ...(typeof reply.reason === "string" ? { reason: reply.reason } : {}),
    ...(typeof reply.subject === "string" ? { subject: reply.subject } : {}),
  }
}

/** What a `machines.config.stage` reply means: a review to confirm, a refusal (its code and field), or the module not answering. */
export function stageOutcomeOf(reply: unknown): StageOutcome {
  if (isRpcUnavailable(reply)) return { kind: "unavailable" }
  if (!isObj(reply)) return { kind: "unreadable" }
  const failure = errorOf(reply)
  if (failure) return { kind: "refused", ...refusalOf(failure.code, reply) }
  if (typeof reply.code === "string") return { kind: "refused", ...refusalOf(reply.code, reply) }
  const pending = isObj(reply.pending) ? reply.pending : reply
  if (typeof pending.pendingID === "string" && typeof pending.expiresAt === "number") {
    // The settings helpers read the pending part under `pending`: the reply is put in that shape here.
    const normal = { pending: { pendingID: pending.pendingID, expiresAt: pending.expiresAt, nonce: pending.nonce, changes: Array.isArray(pending.changes) ? pending.changes : [] } }
    return { kind: "review", reply: normal, warnings: warningsOf(reply.warnings) }
  }
  return { kind: "unreadable" }
}

export interface Review {
  pendingID: string
  nonce: string
  expiresAt: number
  lines: string[]
  paths: string[]
}

/** The review card's content, or undefined when the reply has no pending id or nonce. The nonce stays out of the state. */
export function reviewOf(reply: Record<string, unknown>): Review | undefined {
  const pending = pendingOf(reply)
  const nonce = nonceOf(reply)
  if (!pending || !nonce) return undefined
  return { pendingID: pending.pendingID, nonce, expiresAt: pending.expiresAt, lines: diffLines(pending.changes), paths: pending.changes.map((change) => change.path) }
}

/** Confirm reply of `settings.confirm`: accepted, or a failure with its code (a retryable one keeps the review open). */
export type ConfirmOutcome = { kind: "accepted" } | { kind: "failed"; code: string; kept?: boolean }

/** Confirm reply of `settings.confirm`: accepted, or a failure with its code and `kept` (true: the backend still holds the change; false: it is gone). */
export function confirmOutcomeOf(reply: unknown): ConfirmOutcome {
  const failure = errorOf(reply)
  if (!failure) return { kind: "accepted" }
  const kept = isObj(reply) && typeof reply.kept === "boolean" ? reply.kept : undefined
  return { kind: "failed", code: failure.code, ...(kept !== undefined ? { kept } : {}) }
}

/** The state of the review flow at `now`: a key for the words, or undefined when nothing needs saying. A refusal shows its own reason. */
export function flowKey(state: PendingState, now: number): ConfigKey | undefined {
  switch (state.phase) {
    case "review":
      if (state.expiresAt !== undefined && now >= state.expiresAt) return "flow.expired"
      return state.code !== undefined ? refusalKey(state.code) : undefined
    case "confirming":
      return "flow.confirming"
    case "accepted":
      return "flow.saved"
    case "cancelled":
      return "flow.cancelled"
    case "failed":
      if (state.code === "expired") return "flow.expired"
      return state.code !== undefined && (REFUSAL_CODES as readonly string[]).includes(state.code) ? refusalKey(state.code) : "flow.failed"
    default:
      return undefined
  }
}

/** Starts a review from a staged reply. */
export function openReview(state: PendingState, review: Review): PendingState {
  return reducePending(state, { type: "pending", pendingID: review.pendingID, expiresAt: review.expiresAt })
}

/** Confirm pressed: an expired review is failed at once (settings.confirm refuses it too). */
export function pressConfirm(state: PendingState, now: number): PendingState {
  if (!canConfirm(state, now) && state.phase === "review" && state.expiresAt !== undefined && now >= state.expiresAt) return reducePending(state, { type: "failed", code: "expired" })
  return reducePending(state, { type: "confirm" })
}

export function pressCancel(state: PendingState): PendingState {
  return reducePending(state, { type: "cancel" })
}

/** Result of a confirm call, applied to the flow. kept: true keeps the review for another Confirm; kept: false ends it (the draft stays in the editor). */
export function applyConfirm(state: PendingState, outcome: ConfirmOutcome): PendingState {
  if (outcome.kind === "accepted") return reducePending(state, { type: "confirmed" })
  if (outcome.kept === true && state.pendingID !== undefined) return { phase: "review", pendingID: state.pendingID, expiresAt: state.expiresAt, code: outcome.code }
  if (outcome.kept === false) return { phase: "failed", code: outcome.code }
  return reducePending(state, { type: "failed", code: outcome.code })
}

/** Seconds left of a review, rounded up, never negative. */
export function secondsLeft(expiresAt: number, now: number): number {
  return Math.max(0, Math.ceil((expiresAt - now) / 1000))
}

// --- Text keys for codes ------------------------------------------------------------------------------------------------------

export const refusalKey = (code: string): ConfigKey => ((REFUSAL_CODES as readonly string[]).includes(code) ? `refusal.${code}` : "refusal.other") as ConfigKey
export const warningKey = (code: string): ConfigKey => ((WARNING_CODES as readonly string[]).includes(code) ? `warning.${code}` : "warning.other") as ConfigKey
export const problemKey = (code: ProblemCode): ConfigKey => `problem.${code}` as ConfigKey

/** The words of a key in the person's language (sayText bound to the window's locale). */
export type Say = (key: ConfigKey, vars?: Record<string, string | number>) => string

/**
 * Where a refused value is, in words: a phase and its step, a command's program or argument, a variable's name, and any
 * other key as it is written, joined by " › ". `["create", 0, "capture"]` reads "Create, step 1 › capture".
 */
export function fieldLabel(field: readonly (string | number)[], t: Say): string {
  const parts: string[] = []
  for (let at = 0; at < field.length; at++) {
    const item = field[at]
    const next = field[at + 1]
    if (at === 0 && typeof item === "string" && (PHASES as readonly string[]).includes(item)) {
      const phase = t(`phase.${item}` as ConfigKey)
      if (typeof next === "number") {
        parts.push(t("field.step", { phase, n: next + 1 }))
        at++
        // An http step's keys sit under `http`: the word adds nothing for the person.
        if (field[at + 1] === "http" && at + 2 < field.length) at++
      } else parts.push(phase)
    } else if (item === "exec" && typeof next === "number") {
      parts.push(next === 0 ? t("argProgram") : t("field.arg", { n: next }))
      at++
    } else if (item === "vars" && typeof next === "string") {
      parts.push(t("field.var", { name: next }))
      at++
    } else if (item === "provider" && at === 0) parts.push(t("field.provider"))
    else parts.push(String(item))
  }
  return parts.join(" › ")
}

/**
 * The line a refusal shows: the field and the reason when the server named them, the reason alone when it names no field,
 * and the code's own text (`refusal.invalid` among them) only when the server said nothing more.
 */
export function refusalLine(refusal: Refusal, t: Say): string {
  const known = refusal.reason !== undefined && (REASON_CODES as readonly string[]).includes(refusal.reason)
  // The server leaves the subject out when it is not a short token: those reasons then read without it.
  const bare = refusal.subject === undefined && (SUBJECT_REASONS as readonly string[]).includes(refusal.reason ?? "")
  const reasonKey = (bare ? `reason.${refusal.reason}.none` : `reason.${refusal.reason}`) as ConfigKey
  const reason = known ? t(reasonKey, refusal.subject !== undefined ? { subject: refusal.subject } : {}) : t(refusalKey(refusal.code))
  if (refusal.field && refusal.field.length > 0) return t("refusal.at", { field: fieldLabel(refusal.field, t), reason })
  return known ? t("refusal.because", { reason }) : reason
}
