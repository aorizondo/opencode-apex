/**
 * The rules of the machines settings edited from the panel's Setup view (machines.config.stage, core/machines-config-rpc.ts).
 * Pure: no I/O, no clock. The caller reads the config and the credential store and passes them in. The answer is a
 * refusal or the new record of one settings path, plus warnings. A refusal has a code, a detail, and when the rule knows them
 * a `field` (keys and step positions only), a reason and a `subject`: the person's own short token (a template's inside, a
 * provider or variable name), echoed only when it has the shape SUBJECT_SHAPE. A refusal never carries a stored value.
 * Every rule runs on the server: a confirmation only guards a misclick (docs: research/apex-2.5-oc27/machines-panel-design.md).
 */

import type { MachinesConfigOp } from "../rpc-ui.js"

export const MACHINES_EDIT_REFUSALS = ["in-use", "invalid", "literal-secret", "unknown-provider", "unknown-var", "busy", "conflict"] as const
export type MachinesEditRefusal = (typeof MACHINES_EDIT_REFUSALS)[number]

/**
 * Why a value is refused, next to the refusal's code: the panel says it in the person's language, with the field it names.
 * Each one has a text in gui/machines-config-text.ts (`reason.<code>`).
 */
export const MACHINES_EDIT_REASONS = [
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
export type MachinesEditReason = (typeof MACHINES_EDIT_REASONS)[number]
/**
 * The field a refusal is about, inside the entry being written: keys and step positions, such as `["create", 0, "capture"]`
 * (a phase written as one object is step 0). Keys and positions only, never a value. The token a refusal may name goes in
 * `subject` instead, under SUBJECT_SHAPE.
 */
export type MachinesEditField = (string | number)[]

export const MACHINES_EDIT_WARNINGS = ["cred-missing", "store-locked", "unknown-machine", "var-unbound", "wildcard", "door-fixed-name"] as const
export type MachinesEditWarningCode = (typeof MACHINES_EDIT_WARNINGS)[number]
export interface MachinesEditWarning {
  code: MachinesEditWarningCode
  subject?: string
}

/** The marker the panel shows in place of a literal secret. A value that carries it is refused: it is not a value to store. */
export const MASKED = "[masked]"
/** A name of a machine or a provider: the pattern of core/machines-rpc.ts. */
export const MACHINE_NAME = /^[a-z][a-z0-9-]{1,62}$/
export const MAX_STEPS = 20
export const MAX_STRING = 4096

export type MachineRecord = Record<string, unknown>
/** One scope of the settings: the three records the panel edits. */
export interface MachinesEditScope {
  readonly providers: MachineRecord
  readonly environments: MachineRecord
  readonly credMachines: MachineRecord
}

export interface MachinesEditState {
  /** The global file's records: the base each change is made on. */
  readonly global: MachinesEditScope
  /** What the config holds now (global and personal): the checks read this. */
  readonly effective: MachinesEditScope
  /** Machines that exist in state. */
  readonly recorded: readonly string[]
  /** A machine operation runs. */
  readonly busy: boolean
  /** Variable names bound by the credential store (apex:env). Undefined while the store is locked. */
  readonly bindings?: readonly string[]
  /** Stored credential names. Undefined while the store is locked. */
  readonly credNames?: readonly string[]
  /** The provider each recorded machine runs on, as the manager's state holds it (an up may override the environment's). */
  readonly recordedProviders?: Readonly<Record<string, string>>
  /** door.fixedNames, effective. */
  readonly fixedNames: readonly string[]
}

export interface MachinesEditRequest {
  op: MachinesConfigOp
  name: string
  value?: unknown
}

export type MachinesEditPath = "machines.providers" | "machines.environments" | "cred.env.machines"
export type MachinesEditResult =
  | { ok: true; path: MachinesEditPath; value: MachineRecord; warnings: MachinesEditWarning[] }
  | { ok: false; code: MachinesEditRefusal; detail: string; field?: MachinesEditField; reason?: MachinesEditReason; subject?: string }

type Obj = Record<string, unknown>
const PHASES = ["create", "connect", "suspend", "destroy"] as const
const PROVIDER_KEYS = ["vars", "create", "connect", "suspend", "destroy", "onlineTimeoutMs"]
const ENVIRONMENT_KEYS = ["provider", "vars"]
/** Every key the run-time steps read (machines/manager/actions.ts ExecAction, HttpAction): a provider the config accepts keeps them. */
const EXEC_STEP_KEYS = ["exec", "cwd", "env", "stdin", "capture", "detach", "log", "timeoutMs"]
const HTTP_KEYS = ["url", "method", "headers", "json", "body", "expect", "capture", "timeoutMs"]
const TEMPLATE_ROOTS = ["name", "root", "workerPath", "serverUrl", "linkUrl", "join"]
const TEMPLATE_PREFIXES = ["env.", "vars.", "binding.", "cred."]
/** Keys whose literal values look like secrets (headers, JSON bodies). */
const SECRET_KEY = /authorization|token|key|secret|password|cookie|x-auth/i
/**
 * The only values a machine step resolves under a secret-looking key (machines/manager/actions.ts render, TEMPLATE): one
 * `{{cred.NAME}}` (a stored credential) or `{{env.NAME}}` (`?` allowed). The run-time code does not read a scheme: any text
 * before the template is sent as it is (not a secret). The rule allows a leading Bearer, Basic or Token in any case (the
 * scheme is cut off first; the template part stays case-sensitive, as the run-time TEMPLATE is).
 * Anything else reaches the process as literal text, so it is refused. `env:NAME` and `file:PATH` are refused too.
 */
const SCHEME = /^(?:bearer|basic|token)\s+/i
const RESOLVED_SECRET = /^\{\{\s*(?:cred\.[^{}?]+?|env\.[A-Za-z0-9_.-]+)\??\s*\}\}$/
const TEMPLATE = /\{\{\s*([^{}]*?)\s*\}\}/g

const isObj = (value: unknown): value is Obj => typeof value === "object" && value !== null && !Array.isArray(value)
/** A refusal with the field it names (inside the entry) and its reason. */
interface Fault {
  readonly reason: MachinesEditReason
  readonly field: MachinesEditField
  readonly detail: string
  readonly subject?: string
}
/**
 * The shape of a token a refusal may echo (`subject`, and the detail): a short name or template inside. Anything else (spaces,
 * braces, a long text that could be a pasted secret) is left out; the refusal still names its field.
 */
export const SUBJECT_SHAPE = /^[\w.?-]{1,64}$/
/** The token when it has SUBJECT_SHAPE, else undefined. */
const shown = (token: string | undefined): string | undefined => (token !== undefined && SUBJECT_SHAPE.test(token) ? token : undefined)
const fault = (reason: MachinesEditReason, field: MachinesEditField, detail: string, subject?: string): Fault => {
  const echo = shown(subject)
  return { reason, field, detail, ...(echo !== undefined ? { subject: echo } : {}) }
}
const refuse = (code: MachinesEditRefusal, detail: string, at?: Fault): MachinesEditResult =>
  at ? { ok: false, code, detail, field: at.field, reason: at.reason, ...(at.subject !== undefined ? { subject: at.subject } : {}) } : { ok: false, code, detail }
const invalid = (detail: string, at?: Fault): MachinesEditResult => refuse("invalid", detail, at)
/** An `invalid` refusal from a fault, its field under `prefix`. */
const invalidAt = (at: Fault, prefix: MachinesEditField = []): MachinesEditResult => invalid(at.detail, { ...at, field: [...prefix, ...at.field] })

/** Every string inside a value, at any depth. */
function stringsOf(value: unknown, out: string[] = []): string[] {
  if (typeof value === "string") out.push(value)
  else if (Array.isArray(value)) for (const item of value) stringsOf(item, out)
  else if (isObj(value)) for (const item of Object.values(value)) stringsOf(item, out)
  return out
}

/** The inside of every {{...}} in a string. */
export function templatesOf(text: string): string[] {
  return [...text.matchAll(TEMPLATE)].map((match) => match[1]!)
}

/** The stored credential names a value refers to ({{cred.NAME}}). */
export function credRefsOf(value: unknown): string[] {
  return stringsOf(value).flatMap(templatesOf).filter((token) => token.startsWith("cred.") && token.length > 5).map((token) => token.slice(5))
}

function templateRootOk(template: string): boolean {
  // `{{name?}}` is the optional form of `{{name}}` (machines/manager/actions.ts TEMPLATE): empty when unset.
  const token = template.endsWith("?") ? template.slice(0, -1) : template
  if (TEMPLATE_ROOTS.includes(token)) return true
  return TEMPLATE_PREFIXES.some((prefix) => token.startsWith(prefix) && token.length > prefix.length)
}

/** Every string inside a value with its field, at any depth. */
function* stringsAt(value: unknown, field: MachinesEditField = []): Generator<[string, MachinesEditField]> {
  if (typeof value === "string") yield [value, field]
  else if (Array.isArray(value)) for (const [index, item] of value.entries()) yield* stringsAt(item, [...field, index])
  else if (isObj(value)) for (const [key, item] of Object.entries(value)) yield* stringsAt(item, [...field, key])
}

/** The strings of an entry with their fields. A provider's phase is read as its list of steps (one object is step 0). */
function* entryStringsAt(value: unknown, provider: boolean): Generator<[string, MachinesEditField]> {
  if (!provider || !isObj(value)) return yield* stringsAt(value)
  for (const [key, item] of Object.entries(value)) {
    if ((PHASES as readonly string[]).includes(key)) for (const [index, step] of stepsOf(item).entries()) yield* stringsAt(step, [key, index])
    else yield* stringsAt(item, [key])
  }
}

/** Too long a string, or a template root that is not allowed, with the field it is in. Undefined when the value is fine. */
function textProblem(value: unknown, provider = false): Fault | undefined {
  for (const [text, field] of entryStringsAt(value, provider)) {
    if (text.length > MAX_STRING) return fault("string-long", field, `a string is over ${MAX_STRING} characters`)
    for (const token of templatesOf(text)) {
      if (templateRootOk(token)) continue
      const echo = shown(token)
      return fault("template-root", field, echo !== undefined ? `template {{${echo}}} has a root that is not allowed` : "a template has a root that is not allowed", echo)
    }
  }
  return undefined
}

/** A literal value under a secret-looking key: not a {{cred.X}} or {{env.X}} reference, and not only a scheme around one. */
export function literalSecretOf(key: string, value: unknown): boolean {
  if (!SECRET_KEY.test(key) || typeof value !== "string" || value === "") return false
  return !RESOLVED_SECRET.test(value.replace(SCHEME, ""))
}

const stepsOf = (phase: unknown): unknown[] => (phase === undefined ? [] : Array.isArray(phase) ? phase : [phase])

/** The JSON object of a body string, or undefined. */
function parseObject(text: string): Obj | undefined {
  try {
    const parsed: unknown = JSON.parse(text)
    return isObj(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

/** Keys of one record whose literal value looks like a secret. */
const literalKeysOf = (record: unknown): string[] => (isObj(record) ? Object.entries(record).filter(([key, value]) => literalSecretOf(key, value)).map(([key]) => key) : [])

/**
 * The literal secrets in the HTTP headers and JSON bodies of the providers, as `provider.phase.key` paths. Never a value.
 * Not checked here, by design: an environment's `vars` (and a provider's). They are constants for the steps' templates
 * ({{vars.NAME}}), not secrets: a secret reaches a machine only through cred.env.machines, and a provider step only as
 * {{cred.NAME}}. A literal in `vars` therefore shows in the settings diff; docs/MACHINES.md does not say `vars` are non-secret
 * yet (it should, next to its Secrets section).
 * The settings review shows whole records, so one literal anywhere in them blocks every providers write.
 */
export function literalSecretsOf(providers: MachineRecord): string[] {
  return literalSecretPlaces(providers).map((place) => `${place.provider}.${place.phase}.${place.part}.${place.key}`)
}

/** Where a literal secret sits: the provider, the phase, the step's position, the part (env, headers, json, body) and the key. */
interface SecretPlace {
  readonly provider: string
  readonly phase: string
  readonly index: number
  readonly part: "env" | "headers" | "json" | "body"
  readonly key: string
}

function literalSecretPlaces(providers: MachineRecord): SecretPlace[] {
  const out: SecretPlace[] = []
  for (const [name, provider] of Object.entries(providers)) {
    if (!isObj(provider)) continue
    for (const phase of PHASES) {
      for (const [index, step] of stepsOf(provider[phase]).entries()) {
        if (!isObj(step)) continue
        const at = (part: SecretPlace["part"], keys: string[]) => keys.forEach((key) => out.push({ provider: name, phase, index, part, key }))
        // An exec step's environment is read like a header: a literal under a secret-looking key is refused.
        at("env", literalKeysOf(step.env))
        if (!isObj(step.http)) continue
        const http = step.http
        at("headers", literalKeysOf(http.headers))
        at("json", literalKeysOf(http.json))
        if (isObj(http.body)) at("body", literalKeysOf(http.body))
        else if (typeof http.body === "string") {
          const parsed = parseObject(http.body)
          if (parsed) at("body", literalKeysOf(parsed))
        }
      }
    }
  }
  return out
}

/** The field of a secret place inside its provider (exec env: the step's own; http parts: under http). */
const secretField = (place: SecretPlace): MachinesEditField =>
  place.part === "env" ? [place.phase, place.index, "env", place.key] : [place.phase, place.index, "http", place.part, place.key]

const maskRecord = (record: Obj): Obj => Object.fromEntries(Object.entries(record).map(([key, value]) => [key, literalSecretOf(key, value) ? MASKED : value]))

function maskStep(step: unknown): unknown {
  if (!isObj(step)) return step
  const withEnv: Obj = isObj(step.env) ? { ...step, env: maskRecord(step.env) } : step
  if (!isObj(withEnv.http)) return withEnv
  const http: Obj = { ...withEnv.http }
  if (isObj(http.headers)) http.headers = maskRecord(http.headers)
  if (isObj(http.json)) http.json = maskRecord(http.json)
  if (isObj(http.body)) http.body = maskRecord(http.body)
  else if (typeof http.body === "string") {
    const parsed = parseObject(http.body)
    if (parsed) http.body = JSON.stringify(maskRecord(parsed))
  }
  return { ...withEnv, http }
}

/** The providers as the panel reads them: literal header, JSON and body values that look secret are `[masked]`. */
export function maskedProviders(providers: MachineRecord): MachineRecord {
  return Object.fromEntries(
    Object.entries(providers).map(([name, provider]) => {
      if (!isObj(provider)) return [name, provider]
      const out: Obj = { ...provider }
      for (const phase of PHASES) {
        if (provider[phase] === undefined) continue
        out[phase] = Array.isArray(provider[phase]) ? (provider[phase] as unknown[]).map(maskStep) : maskStep(provider[phase])
      }
      return [name, out]
    }),
  )
}

/** A web-request capture value: a dot path into the JSON answer (machines/manager/actions.ts), nothing else. */
const CAPTURE_PATH = /^[A-Za-z0-9_.-]{1,256}$/
/**
 * Template roots a command's `log` may not use: the run-time appends to the rendered path, so a captured value, a secret
 * or the join string there could steer the file or write a secret into a file name. `?` (optional) changes nothing.
 */
const LOG_FORBIDDEN = (token: string): boolean => {
  const root = token.endsWith("?") ? token.slice(0, -1) : token
  return root === "join" || ["binding.", "cred.", "env."].some((prefix) => root.startsWith(prefix))
}
/** A status list: at least one whole number from 100 to 599. */
const statusList = (value: unknown): boolean => Array.isArray(value) && value.length > 0 && value.every((item) => Number.isInteger(item) && item >= 100 && item <= 599)

const unknownKeyOf = (record: Obj, known: readonly string[]): string | undefined => Object.keys(record).find((key) => !known.includes(key))
const stringRecord = (value: unknown): boolean => isObj(value) && Object.values(value).every((item) => typeof item === "string")

/** What is wrong with one step, its field inside the step. Undefined when the step is fine. */
function stepProblem(step: unknown): Fault | undefined {
  if (!isObj(step)) return fault("shape", [], "a step is an object: exec or http")
  if ("exec" in step) {
    const extra = unknownKeyOf(step, EXEC_STEP_KEYS)
    if (extra !== undefined) return fault("unknown-key", [extra], `an exec step has an unknown key: ${extra}`)
    if (!Array.isArray(step.exec) || step.exec.length === 0 || step.exec.some((item) => typeof item !== "string")) return fault("exec-list", ["exec"], "exec is a list of strings with at least one item")
    if (step.env !== undefined && !stringRecord(step.env)) return fault("text", ["env"], "env is a record of strings")
    if (step.capture !== undefined && step.capture !== "json") return fault("capture-json", ["capture"], 'capture is "json"')
    if (step.detach !== undefined && typeof step.detach !== "boolean") return fault("boolean", ["detach"], "detach is true or false")
    if (step.log !== undefined && typeof step.log !== "string") return fault("text", ["log"], "log is a string")
    if (typeof step.log === "string" && templatesOf(step.log).some(LOG_FORBIDDEN)) {
      return fault("log-template", ["log"], "log may not use {{binding.}}, {{cred.}}, {{env.}} or {{join}}: the file name is rendered from it")
    }
    return undefined
  }
  if ("http" in step) {
    const outer = unknownKeyOf(step, ["http"])
    if (outer !== undefined) return fault("unknown-key", [outer], `an http step has an unknown key: ${outer}`)
    const http = step.http
    if (!isObj(http)) return fault("shape", ["http"], "http is an object")
    const extra = unknownKeyOf(http, HTTP_KEYS)
    if (extra !== undefined) return fault("unknown-key", ["http", extra], `an http step has an unknown key: ${extra}`)
    if (typeof http.url !== "string" || http.url === "") return fault("required", ["http", "url"], "http.url is required")
    if (http.headers !== undefined && !stringRecord(http.headers)) return fault("text", ["http", "headers"], "headers are strings")
    if (http.expect !== undefined && !statusList(http.expect)) return fault("number-list", ["http", "expect"], "expect is a non-empty list of statuses from 100 to 599")
    if (http.capture !== undefined && !stringRecord(http.capture)) return fault("text", ["http", "capture"], "capture is a record of strings")
    // Each capture value is a dot path into the answer: no template, no free text. Not a secret walk: { token: "data.token" } is fine.
    const badPath = isObj(http.capture) ? Object.entries(http.capture).find(([, path]) => !CAPTURE_PATH.test(path as string)) : undefined
    if (badPath) return fault("capture-path", ["http", "capture", badPath[0]], "a capture value is a dot path of letters, digits, dots, dashes and underscores")
    return undefined
  }
  return fault("shape", [], "a step is exec or http")
}

function providerProblem(name: string, value: unknown): MachinesEditResult | undefined {
  if (!isObj(value)) return invalidAt(fault("shape", [], "a provider is an object"))
  const extra = unknownKeyOf(value, PROVIDER_KEYS)
  if (extra !== undefined) return invalidAt(fault("unknown-key", [extra], `a provider has an unknown key: ${extra}`))
  if (value.vars !== undefined && !isObj(value.vars)) return invalidAt(fault("shape", ["vars"], "vars is an object"))
  if (value.onlineTimeoutMs !== undefined && (!Number.isInteger(value.onlineTimeoutMs) || (value.onlineTimeoutMs as number) <= 0)) {
    return invalidAt(fault("positive-integer", ["onlineTimeoutMs"], "onlineTimeoutMs is a positive integer"))
  }
  for (const phase of PHASES) {
    const steps = stepsOf(value[phase])
    if (steps.length > MAX_STEPS) return invalidAt(fault("steps-max", [phase], `more than ${MAX_STEPS} steps in ${phase}`))
    for (const [index, step] of steps.entries()) {
      const problem = stepProblem(step)
      if (problem) return invalidAt({ ...problem, detail: `${phase} step ${index + 1}: ${problem.detail}` }, [phase, index])
    }
  }
  const literal = literalSecretPlaces({ [name]: value })[0]
  if (literal) {
    return refuse("literal-secret", `${name}.${literal.phase}.${literal.part}.${literal.key} holds a literal secret: use a {{cred.NAME}} reference`, fault("literal-secret", secretField(literal), ""))
  }
  const text = textProblem(value, true)
  return text ? invalidAt(text) : undefined
}

function environmentProblem(value: unknown): MachinesEditResult | undefined {
  if (!isObj(value)) return invalidAt(fault("shape", [], "an environment is an object"))
  const extra = unknownKeyOf(value, ENVIRONMENT_KEYS)
  if (extra !== undefined) return invalidAt(fault("unknown-key", [extra], `an environment has an unknown key: ${extra}`))
  if (typeof value.provider !== "string" || value.provider === "") return invalidAt(fault("required", ["provider"], "an environment names its provider"))
  if (value.vars !== undefined && !isObj(value.vars)) return invalidAt(fault("shape", ["vars"], "vars is an object"))
  const text = textProblem(value)
  return text ? invalidAt(text) : undefined
}

/** The provider a machine runs on: the state's when it is recorded, else its environment's. */
const providerNow = (state: MachinesEditState, machine: string): string | undefined =>
  state.recordedProviders && Object.hasOwn(state.recordedProviders, machine) ? state.recordedProviders[machine] : providerOf(state.effective.environments, machine)

const providerOf = (environments: MachineRecord, machine: string): string | undefined => {
  const environment = environments[machine]
  return isObj(environment) && typeof environment.provider === "string" ? environment.provider : undefined
}

/** The checks of one settings operation, in the order the person is told about them. Pure. */
export function checkMachinesEdit(state: MachinesEditState, request: MachinesEditRequest): MachinesEditResult {
  if (state.busy) return refuse("busy", "a machine operation is running: config writes wait until it ends")
  const { op, name, value } = request
  if (typeof name !== "string" || name === "") return invalidAt(fault("name-pattern", [], "a name is required"))
  const warnings: MachinesEditWarning[] = []
  if (state.bindings === undefined || state.credNames === undefined) warnings.push({ code: "store-locked" })
  // Credential references that the store cannot confirm (store locked) are not warned about: nothing is known to be missing.
  const warnMissingRefs = (refs: unknown) => {
    if (state.credNames === undefined) return
    for (const ref of credRefsOf(refs)) if (!state.credNames.includes(ref)) warnings.push({ code: "cred-missing", subject: ref })
  }
  if (op.endsWith(".put")) {
    const masked = [...entryStringsAt(value, op === "provider.put")].find(([text]) => text.includes(MASKED))
    if (masked) return refuse("literal-secret", "the value holds the masked marker: this entry is read-only in the panel", fault("masked", masked[1], ""))
  }

  switch (op) {
    case "provider.put": {
      if (!MACHINE_NAME.test(name)) return invalidAt(fault("name-pattern", [], "a provider name follows the machine-name pattern"))
      const problem = providerProblem(name, value)
      if (problem) return problem
      // The review card shows the whole providers record, so a literal already in it would be shown too.
      const existing = literalSecretPlaces(state.global.providers)[0]
      if (existing) {
        const where = `${existing.provider}.${existing.phase}.${existing.part}.${existing.key}`
        return refuse("literal-secret", `${where} holds a literal secret: move it to a {{cred.NAME}} reference first`, fault("locked", [], "", existing.provider))
      }
      warnMissingRefs(value)
      return { ok: true, path: "machines.providers", value: { ...state.global.providers, [name]: value }, warnings }
    }
    case "provider.remove": {
      if (!Object.hasOwn(state.global.providers, name)) return invalidAt(fault("not-in-config", [], `provider ${name} is not in the global config`))
      const user = state.recorded.find((machine) => providerNow(state, machine) === name)
      if (user !== undefined) return refuse("in-use", `machine ${user} is recorded and uses provider ${name}`, fault("provider-recorded", [], "", user))
      const named = Object.entries(state.effective.environments).find(([, environment]) => isObj(environment) && environment.provider === name)
      // The provider exists and is in use: an environment still names it, and would be left with none.
      if (named !== undefined) return refuse("in-use", `environment ${named[0]} names provider ${name}: it would be left with none`, fault("provider-named", [], "", named[0]))
      const { [name]: _removed, ...rest } = state.global.providers
      const literal = literalSecretPlaces(rest)[0]
      if (literal) {
        const where = `${literal.provider}.${literal.phase}.${literal.part}.${literal.key}`
        return refuse("literal-secret", `${where} holds a literal secret: move it to a {{cred.NAME}} reference first`, fault("locked", [], "", literal.provider))
      }
      return { ok: true, path: "machines.providers", value: rest, warnings }
    }
    case "environment.put": {
      if (!MACHINE_NAME.test(name)) return invalidAt(fault("name-pattern", [], "a machine name follows ^[a-z][a-z0-9-]{1,62}$"))
      const problem = environmentProblem(value)
      if (problem) return problem
      const env = value as Obj
      if (!Object.hasOwn(state.effective.providers, env.provider as string)) {
        const echo = shown(String(env.provider))
        return refuse("unknown-provider", echo !== undefined ? `no provider named ${echo}` : "no provider has that name", fault("unknown-provider", ["provider"], "", echo))
      }
      const current = providerNow(state, name)
      if (state.recorded.includes(name) && current !== undefined && current !== env.provider) {
        return refuse("in-use", `machine ${name} is recorded with provider ${current}: its provider cannot change`, fault("in-use", ["provider"], ""))
      }
      warnMissingRefs(value)
      return { ok: true, path: "machines.environments", value: { ...state.global.environments, [name]: value }, warnings }
    }
    case "environment.remove": {
      if (!Object.hasOwn(state.global.environments, name)) return invalidAt(fault("not-in-config", [], `environment ${name} is not in the global config`))
      if (state.recorded.includes(name)) return refuse("in-use", `machine ${name} is recorded: it cannot be removed`, fault("machine-recorded", [], "", name))
      const { [name]: _removed, ...rest } = state.global.environments
      return { ok: true, path: "machines.environments", value: rest, warnings }
    }
    case "credMachines.put": {
      // The key is a machine's name: own-property only, and the machine-name pattern (no __proto__, dots or slashes).
      if (!MACHINE_NAME.test(name)) return invalidAt(fault("name-pattern", [], "a machine name follows ^[a-z][a-z0-9-]{1,62}$"))
      if (value === "*") warnings.push({ code: "wildcard", subject: name })
      else if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) return invalidAt(fault("names-list", [], "the variables are a list of names, or *"))
      else {
        for (const variable of value as string[]) {
          if (state.bindings === undefined) warnings.push({ code: "var-unbound", subject: variable })
          else if (!state.bindings.includes(variable)) {
            const echo = shown(variable)
            return refuse("unknown-var", echo !== undefined ? `no stored credential binds ${echo}` : "no stored credential binds that variable", fault("unknown-var", [], "", echo))
          }
        }
      }
      const text = textProblem(value)
      if (text) return invalidAt(text)
      if (!Object.hasOwn(state.effective.environments, name)) warnings.push({ code: "unknown-machine", subject: name })
      if (state.fixedNames.includes(name)) warnings.push({ code: "door-fixed-name", subject: name })
      return { ok: true, path: "cred.env.machines", value: { ...state.global.credMachines, [name]: value }, warnings }
    }
    case "credMachines.remove": {
      if (!Object.hasOwn(state.global.credMachines, name)) return invalidAt(fault("not-in-config", [], `${name} has no variables in the global config`))
      const { [name]: _removed, ...rest } = state.global.credMachines
      return { ok: true, path: "cred.env.machines", value: rest, warnings }
    }
    default:
      return invalid("unknown operation")
  }
}
