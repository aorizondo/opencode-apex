/**
 * The rules of the machines settings edited from the panel's Setup view (machines.config.stage, core/machines-config-rpc.ts).
 * Pure: no I/O, no clock. The caller reads the config and the credential store and passes them in. The answer is a
 * refusal (a code, and a detail that names keys only, never a value) or the new record of one settings path, plus warnings.
 * Every rule runs on the server: a confirmation only guards a misclick (docs: research/apex-2.5-oc27/machines-panel-design.md).
 */

import type { MachinesConfigOp } from "../rpc-ui.js"

export const MACHINES_EDIT_REFUSALS = ["in-use", "invalid", "literal-secret", "unknown-provider", "unknown-var", "busy", "conflict"] as const
export type MachinesEditRefusal = (typeof MACHINES_EDIT_REFUSALS)[number]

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
  | { ok: false; code: MachinesEditRefusal; detail: string }

type Obj = Record<string, unknown>
const PHASES = ["create", "connect", "suspend", "destroy"] as const
const PROVIDER_KEYS = ["vars", "create", "connect", "suspend", "destroy", "onlineTimeoutMs"]
const ENVIRONMENT_KEYS = ["provider", "vars"]
const EXEC_STEP_KEYS = ["exec", "cwd", "env", "stdin", "timeoutMs"]
const HTTP_KEYS = ["url", "method", "headers", "json", "body", "timeoutMs"]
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
const refuse = (code: MachinesEditRefusal, detail: string): MachinesEditResult => ({ ok: false, code, detail })
const invalid = (detail: string): MachinesEditResult => refuse("invalid", detail)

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

function templateRootOk(token: string): boolean {
  if (TEMPLATE_ROOTS.includes(token)) return true
  return TEMPLATE_PREFIXES.some((prefix) => token.startsWith(prefix) && token.length > prefix.length)
}

/** Too long a string, or a template root that is not allowed. Undefined when the value is fine. */
function textProblem(value: unknown): string | undefined {
  for (const text of stringsOf(value)) {
    if (text.length > MAX_STRING) return `a string is over ${MAX_STRING} characters`
    for (const token of templatesOf(text)) if (!templateRootOk(token)) return `template {{${token}}} has a root that is not allowed`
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
  const out: string[] = []
  for (const [name, provider] of Object.entries(providers)) {
    if (!isObj(provider)) continue
    for (const phase of PHASES) {
      for (const step of stepsOf(provider[phase])) {
        if (!isObj(step)) continue
        // An exec step's environment is read like a header: a literal under a secret-looking key is refused.
        for (const key of literalKeysOf(step.env)) out.push(`${name}.${phase}.env.${key}`)
        if (!isObj(step.http)) continue
        const http = step.http
        for (const key of literalKeysOf(http.headers)) out.push(`${name}.${phase}.headers.${key}`)
        for (const key of literalKeysOf(http.json)) out.push(`${name}.${phase}.json.${key}`)
        if (isObj(http.body)) for (const key of literalKeysOf(http.body)) out.push(`${name}.${phase}.body.${key}`)
        else if (typeof http.body === "string") {
          const parsed = parseObject(http.body)
          if (parsed) for (const key of literalKeysOf(parsed)) out.push(`${name}.${phase}.body.${key}`)
        }
      }
    }
  }
  return out
}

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

function stepProblem(step: unknown): string | undefined {
  if (!isObj(step)) return "a step is an object: exec or http"
  if ("exec" in step) {
    if (Object.keys(step).some((key) => !EXEC_STEP_KEYS.includes(key))) return "an exec step has an unknown key"
    if (!Array.isArray(step.exec) || step.exec.length === 0 || step.exec.some((item) => typeof item !== "string")) return "exec is a list of strings with at least one item"
    if (step.env !== undefined && (!isObj(step.env) || Object.values(step.env).some((item) => typeof item !== "string"))) return "env is a record of strings"
    return undefined
  }
  if ("http" in step) {
    if (Object.keys(step).some((key) => key !== "http")) return "an http step has an unknown key"
    const http = step.http
    if (!isObj(http)) return "http is an object"
    if (Object.keys(http).some((key) => !HTTP_KEYS.includes(key))) return "an http step has an unknown key"
    if (typeof http.url !== "string" || http.url === "") return "http.url is required"
    if (http.headers !== undefined && (!isObj(http.headers) || Object.values(http.headers).some((item) => typeof item !== "string"))) return "headers are strings"
    return undefined
  }
  return "a step is exec or http"
}

function providerProblem(name: string, value: unknown): MachinesEditResult | undefined {
  if (!isObj(value)) return invalid("a provider is an object")
  if (Object.keys(value).some((key) => !PROVIDER_KEYS.includes(key))) return invalid("a provider has an unknown key")
  if (value.vars !== undefined && !isObj(value.vars)) return invalid("vars is an object")
  if (value.onlineTimeoutMs !== undefined && (!Number.isInteger(value.onlineTimeoutMs) || (value.onlineTimeoutMs as number) <= 0)) return invalid("onlineTimeoutMs is a positive integer")
  for (const phase of PHASES) {
    const steps = stepsOf(value[phase])
    if (steps.length > MAX_STEPS) return invalid(`more than ${MAX_STEPS} steps in ${phase}`)
    for (const step of steps) {
      const problem = stepProblem(step)
      if (problem) return invalid(`${phase}: ${problem}`)
    }
  }
  const literal = literalSecretsOf({ [name]: value })
  if (literal.length > 0) return refuse("literal-secret", `${literal[0]} holds a literal secret: use a {{cred.NAME}} reference`)
  const text = textProblem(value)
  return text ? invalid(text) : undefined
}

function environmentProblem(value: unknown): MachinesEditResult | undefined {
  if (!isObj(value)) return invalid("an environment is an object")
  if (Object.keys(value).some((key) => !ENVIRONMENT_KEYS.includes(key))) return invalid("an environment has an unknown key")
  if (typeof value.provider !== "string" || value.provider === "") return invalid("an environment names its provider")
  if (value.vars !== undefined && !isObj(value.vars)) return invalid("vars is an object")
  const text = textProblem(value)
  return text ? invalid(text) : undefined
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
  if (typeof name !== "string" || name === "") return invalid("a name is required")
  const warnings: MachinesEditWarning[] = []
  if (state.bindings === undefined || state.credNames === undefined) warnings.push({ code: "store-locked" })
  // Credential references that the store cannot confirm (store locked) are not warned about: nothing is known to be missing.
  const warnMissingRefs = (refs: unknown) => {
    if (state.credNames === undefined) return
    for (const ref of credRefsOf(refs)) if (!state.credNames.includes(ref)) warnings.push({ code: "cred-missing", subject: ref })
  }
  if (op.endsWith(".put") && stringsOf(value).some((text) => text.includes(MASKED))) {
    return refuse("literal-secret", "the value holds the masked marker: this entry is read-only in the panel")
  }

  switch (op) {
    case "provider.put": {
      if (!MACHINE_NAME.test(name)) return invalid("a provider name follows the machine-name pattern")
      const problem = providerProblem(name, value)
      if (problem) return problem
      // The review card shows the whole providers record, so a literal already in it would be shown too.
      const existing = literalSecretsOf(state.global.providers)
      if (existing.length > 0) return refuse("literal-secret", `${existing[0]} holds a literal secret: move it to a {{cred.NAME}} reference first`)
      warnMissingRefs(value)
      return { ok: true, path: "machines.providers", value: { ...state.global.providers, [name]: value }, warnings }
    }
    case "provider.remove": {
      if (!Object.hasOwn(state.global.providers, name)) return invalid(`provider ${name} is not in the global config`)
      const user = state.recorded.find((machine) => providerNow(state, machine) === name)
      if (user !== undefined) return refuse("in-use", `machine ${user} is recorded and uses provider ${name}`)
      const named = Object.entries(state.effective.environments).find(([, environment]) => isObj(environment) && environment.provider === name)
      if (named !== undefined) return refuse("unknown-provider", `environment ${named[0]} names provider ${name}: it would be left with none`)
      const { [name]: _removed, ...rest } = state.global.providers
      const literal = literalSecretsOf(rest)
      if (literal.length > 0) return refuse("literal-secret", `${literal[0]} holds a literal secret: move it to a {{cred.NAME}} reference first`)
      return { ok: true, path: "machines.providers", value: rest, warnings }
    }
    case "environment.put": {
      if (!MACHINE_NAME.test(name)) return invalid("a machine name follows ^[a-z][a-z0-9-]{1,62}$")
      const problem = environmentProblem(value)
      if (problem) return problem
      const env = value as Obj
      if (!Object.hasOwn(state.effective.providers, env.provider as string)) return refuse("unknown-provider", `no provider named ${String(env.provider)}`)
      const current = providerNow(state, name)
      if (state.recorded.includes(name) && current !== undefined && current !== env.provider) {
        return refuse("in-use", `machine ${name} is recorded with provider ${current}: its provider cannot change`)
      }
      warnMissingRefs(value)
      return { ok: true, path: "machines.environments", value: { ...state.global.environments, [name]: value }, warnings }
    }
    case "environment.remove": {
      if (!Object.hasOwn(state.global.environments, name)) return invalid(`environment ${name} is not in the global config`)
      if (state.recorded.includes(name)) return refuse("in-use", `machine ${name} is recorded: it cannot be removed`)
      const { [name]: _removed, ...rest } = state.global.environments
      return { ok: true, path: "machines.environments", value: rest, warnings }
    }
    case "credMachines.put": {
      // The key is a machine's name: own-property only, and the machine-name pattern (no __proto__, dots or slashes).
      if (!MACHINE_NAME.test(name)) return invalid("a machine name follows ^[a-z][a-z0-9-]{1,62}$")
      if (value === "*") warnings.push({ code: "wildcard", subject: name })
      else if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) return invalid("the variables are a list of names, or *")
      else {
        for (const variable of value as string[]) {
          if (state.bindings === undefined) warnings.push({ code: "var-unbound", subject: variable })
          else if (!state.bindings.includes(variable)) return refuse("unknown-var", `no stored credential binds ${variable}`)
        }
      }
      const text = textProblem(value)
      if (text) return invalid(text)
      if (!Object.hasOwn(state.effective.environments, name)) warnings.push({ code: "unknown-machine", subject: name })
      if (state.fixedNames.includes(name)) warnings.push({ code: "door-fixed-name", subject: name })
      return { ok: true, path: "cred.env.machines", value: { ...state.global.credMachines, [name]: value }, warnings }
    }
    case "credMachines.remove": {
      if (!Object.hasOwn(state.global.credMachines, name)) return invalid(`${name} has no variables in the global config`)
      const { [name]: _removed, ...rest } = state.global.credMachines
      return { ok: true, path: "cred.env.machines", value: rest, warnings }
    }
    default:
      return invalid("unknown operation")
  }
}
