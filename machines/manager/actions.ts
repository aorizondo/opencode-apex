// What a provider's `create`, `connect`, `suspend` and `destroy` are made of: a command to run or an HTTP request to
// send, or a list of them run in order. Each may capture values into the environment's binding, which later actions
// read back through `{{binding.<key>}}`.
//
// Secrets: a value rendered from `{{env.X}}` or `{{join}}` never appears in an error or in the output an error quotes,
// whatever the caller's redact function does. Errors quote the unrendered template, never the rendered one.

import { spawn, type ChildProcess } from "node:child_process"
import fs from "node:fs"
import { MachinesError } from "./errors"

/** A step that runs longer than this is stopped, with its whole process group. Set `timeoutMs` on a step to change it. */
export const DEFAULT_STEP_TIMEOUT_MS = 10 * 60 * 1000
/** The most output of a failed step that an error message quotes, after redaction. */
export const OUTPUT_LIMIT = 300
/** A value a provider captured must match this before a command or a URL is built from it. */
export const SAFE_VALUE = /^[\w.:/@-]{1,256}$/

export interface ExecAction {
  /** The command and its arguments. Never passed through a shell: templates cannot inject one. */
  readonly exec: ReadonlyArray<string>
  readonly cwd?: string
  readonly env?: Readonly<Record<string, string>>
  /** Written to the command's standard input. A join string goes here, not into `exec`, so the process list never shows it. */
  readonly stdin?: string
  /** `json` merges the JSON object the command prints into the binding. */
  readonly capture?: "json"
  /** Leaves the command running, with its output in `log`: for a worker started in place, or a tunnel. */
  readonly detach?: boolean
  readonly log?: string
  readonly timeoutMs?: number
}

export interface HttpAction {
  readonly http: {
    readonly method?: string
    readonly url: string
    readonly headers?: Readonly<Record<string, string>>
    /** Sent as JSON. */
    readonly json?: unknown
    readonly body?: string
    /** Statuses that count as success. Any 2xx when absent. */
    readonly expect?: ReadonlyArray<number>
    /** Binding key to a dot path in the JSON response, such as `{ "serverId": "server.id" }`. */
    readonly capture?: Readonly<Record<string, string>>
    readonly timeoutMs?: number
  }
}

export type Action = ExecAction | HttpAction
export type Steps = Action | ReadonlyArray<Action>
/**
 * Values of the variables a template takes from the environment: `vars.cred` resolves `{{cred.NAME}}` to a stored secret.
 * It returns undefined when the credential is not there or its store is locked; it never opens a dialog.
 */
export type Vars = Readonly<Record<string, unknown>>
export type CredentialResolver = (name: string) => string | undefined
export type Binding = Record<string, unknown>

export interface ExecResult {
  readonly status: number | null
  readonly signal: string | null
  readonly stdout: string
  readonly stderr: string
  readonly timedOut: boolean
}

/** Runs one command to its end, or to `timeoutMs`. Injectable so that tests need no process. */
export type ExecRunner = (
  argv: ReadonlyArray<string>,
  options: {
    readonly cwd?: string
    readonly env: Readonly<Record<string, string>>
    readonly stdin?: string
    readonly timeoutMs: number
  },
) => Promise<ExecResult>

export interface StepContext {
  readonly fetch: typeof fetch
  readonly exec: ExecRunner
  readonly redact: (text: string) => string
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/** `{{name}}` or `{{name?}}`, and `{{cred.NAME}}` (a stored credential: its name may hold spaces). */
const TEMPLATE = /\{\{\s*(cred\.[^{}?]+?|[A-Za-z0-9_.-]+)(\?)?\s*\}\}/g

/** The stored secret a template names, or a step failure that says why it is not there. Never the value in the message. */
const credential = (vars: Vars, name: string): string => {
  const resolve = vars.cred as CredentialResolver | undefined
  const value = typeof resolve === "function" ? resolve(name) : undefined
  if (value === undefined || value === "")
    throw new MachinesError(
      "step-failed",
      `{{cred.${name}}} is not available: no stored credential has that name, or the credential store is locked (unlock it and run the step again)`,
    )
  return value
}

const lookup = (vars: Vars, key: string): unknown =>
  key.split(".").reduce<unknown>(
    (value, part) => (typeof value === "object" && value !== null ? (value as Record<string, unknown>)[part] : undefined),
    vars,
  )

/**
 * Fills `{{name}}` from `vars`, through nested objects and arrays. A name that is not set is an error, so a typo never
 * becomes an empty argument; `{{name?}}` is empty instead when unset. A `binding.` value must match SAFE_VALUE.
 */
export const render = <T>(value: T, vars: Vars): T => {
  if (typeof value === "string")
    return value.replace(TEMPLATE, (_, key: string, optional: string | undefined) => {
      if (key.startsWith("cred.")) return credential(vars, key.slice("cred.".length).trim())
      const found = lookup(vars, key)
      if (found === undefined || found === null) {
        if (optional) return ""
        throw new MachinesError("step-failed", `{{${key}}} is not set`)
      }
      const text = typeof found === "object" ? JSON.stringify(found) : String(found)
      if (key.startsWith("binding.") && !SAFE_VALUE.test(text))
        throw new MachinesError(
          "step-failed",
          `{{${key}}} holds a value the steps do not accept: a captured value may use only letters, digits and . : / @ - _ (1 to 256 characters)`,
        )
      return text
    }) as T
  if (Array.isArray(value)) return value.map((item) => render(item, vars)) as T
  if (typeof value === "object" && value !== null)
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, render(item, vars)])) as T
  return value
}

/** The values a template takes from the environment or the join string: the ones an error must never show. */
const secretsOf = (template: unknown, vars: Vars): string[] => {
  const found = new Set<string>()
  for (const match of (JSON.stringify(template) ?? "").matchAll(/\{\{\s*env\.([A-Za-z0-9_.-]+)\??\s*\}\}/g)) {
    const value = lookup(vars, `env.${match[1]}`)
    if (typeof value === "string" && value.length > 0) found.add(value)
  }
  // A stored secret a template names is a secret too. A missing one is not found here: render reports it.
  for (const match of (JSON.stringify(template) ?? "").matchAll(/\{\{\s*cred\.([^{}?]+?)\??\s*\}\}/g)) {
    try {
      found.add(credential(vars, match[1]!.trim()))
    } catch {}
  }
  if (typeof vars.join === "string" && vars.join.length > 0) found.add(vars.join)
  return [...found]
}

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

const scrub = (text: string, secrets: readonly string[], redact: (text: string) => string) => {
  let out = text
  for (const secret of secrets) {
    if (secret.length >= 4) out = out.split(secret).join("[redacted]")
    else out = out.replace(new RegExp("(?<![A-Za-z0-9_])" + escapeRegExp(secret) + "(?![A-Za-z0-9_])", "g"), "[redacted]")
  }
  return redact(out)
}

/** Every string value a binding holds, nested ones too: none of them may reach an error. */
export const stringsIn = (value: unknown, out: string[] = []): string[] => {
  if (typeof value === "string") {
    if (value.length > 0) out.push(value)
  } else if (Array.isArray(value)) {
    for (const item of value) stringsIn(item, out)
  } else if (isRecord(value)) {
    for (const item of Object.values(value)) stringsIn(item, out)
  }
  return out
}

const clip = (text: string) => text.slice(0, OUTPUT_LIMIT)

const stringEnv = (env: unknown): Record<string, string> =>
  Object.fromEntries(Object.entries(isRecord(env) ? env : {}).filter((entry): entry is [string, string] => typeof entry[1] === "string"))

/** Values an action reads from the environment: the name, the binding, the link address and the provider's vars. */
const actionEnv = (vars: Vars) => {
  const env: Record<string, string> = {}
  if (typeof vars.name === "string") env.APEX_MACHINE_NAME = vars.name
  if (typeof vars.linkUrl === "string") env.APEX_MACHINE_LINK_URL = vars.linkUrl
  env.APEX_MACHINE_BINDING = JSON.stringify(vars.binding ?? {})
  if (isRecord(vars.vars))
    for (const [key, value] of Object.entries(vars.vars))
      env[`APEX_MACHINE_VAR_${key.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`] = String(value)
  return env
}

const killGroup = (child: ChildProcess, signal: NodeJS.Signals) => {
  try {
    if (process.platform === "win32" || child.pid === undefined) child.kill(signal)
    else process.kill(-child.pid, signal)
  } catch {
    try {
      child.kill(signal)
    } catch {}
  }
}

/** The default runner: no shell, its own process group, and the whole group is killed at `timeoutMs`. */
export const runCommand: ExecRunner = (argv, options) =>
  new Promise((resolve, reject) => {
    const [command = "", ...args] = argv
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
      windowsHide: true,
    })
    const stdout: Buffer[] = []
    const stderr: Buffer[] = []
    let timedOut = false
    let settled = false
    let grace: ReturnType<typeof setTimeout> | undefined
    const collected = () => ({
      stdout: Buffer.concat(stdout).toString("utf8"),
      stderr: Buffer.concat(stderr).toString("utf8"),
    })
    const finish = (result: ExecResult) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      clearTimeout(grace)
      resolve(result)
    }
    const timer = setTimeout(() => {
      timedOut = true
      killGroup(child, "SIGKILL")
      // A grandchild that kept the pipes open must not hold the step: report after a short grace.
      grace = setTimeout(() => finish({ status: null, signal: "SIGKILL", ...collected(), timedOut }), 1_000)
    }, options.timeoutMs)
    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk))
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk))
    child.on("error", (cause) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      clearTimeout(grace)
      reject(cause)
    })
    child.on("close", (status, signal) => finish({ status, signal, ...collected(), timedOut }))
    child.stdin.on("error", () => {})
    child.stdin.end(options.stdin)
  })

const runExec = async (action: ExecAction, vars: Vars, context: StepContext, secrets: readonly string[]): Promise<Binding> => {
  const argv = render(action.exec, vars).map(String)
  const label = action.exec[0] ?? "exec"
  if (!argv[0]) throw new MachinesError("step-failed", "exec is empty")
  const cwd = action.cwd === undefined ? undefined : render(action.cwd, vars)
  const env = { ...stringEnv(vars.env), ...actionEnv(vars), ...render(action.env ?? {}, vars) }
  if (action.detach) {
    const log = action.log === undefined ? undefined : fs.openSync(render(action.log, vars), "a", 0o600)
    await new Promise<void>((resolve, reject) => {
      const child = spawn(argv[0]!, argv.slice(1), {
        cwd,
        env,
        detached: true,
        stdio: ["ignore", log ?? "ignore", log ?? "ignore"],
      })
      child.once("error", (cause) => {
        if (log !== undefined) fs.closeSync(log)
        reject(new MachinesError("step-failed", `${label}: ${cause.message}`))
      })
      child.once("spawn", () => {
        if (log !== undefined) fs.closeSync(log)
        child.unref()
        resolve()
      })
    })
    return {}
  }
  const timeoutMs = action.timeoutMs ?? DEFAULT_STEP_TIMEOUT_MS
  const stdin = action.stdin === undefined ? undefined : render(action.stdin, vars)
  const result = await context.exec(argv, { cwd, env, stdin, timeoutMs })
  if (result.timedOut)
    throw new MachinesError("step-failed", `${label} did not finish within ${timeoutMs} ms; its process group was killed`)
  if (result.status !== 0) {
    const output = result.stderr.trim() || result.stdout.trim()
    throw new MachinesError(
      "step-failed",
      `${label} ${result.status === null ? `was killed by ${result.signal}` : `exited with ${result.status}`}${
        output ? `: ${clip(scrub(output, secrets, context.redact))}` : ""
      }`,
    )
  }
  if (action.capture !== "json") return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(result.stdout)
  } catch {
    parsed = undefined
  }
  // The printed text is not quoted: a provider may print what it should not.
  if (!isRecord(parsed)) throw new MachinesError("step-failed", `${label} was expected to print a JSON object`)
  return parsed
}

const runHttp = async (action: HttpAction, vars: Vars, context: StepContext, secrets: readonly string[]): Promise<Binding> => {
  const request = render(action.http, vars)
  const headers: Record<string, string> = { ...request.headers }
  if (request.json !== undefined && !Object.keys(headers).some((key) => key.toLowerCase() === "content-type"))
    headers["content-type"] = "application/json"
  const method = request.method ?? (request.json !== undefined || request.body !== undefined ? "POST" : "GET")
  // The unrendered URL names the request in errors: a rendered one can carry a secret.
  const label = `${method} ${action.http.url}`
  let response: Response
  try {
    response = await context.fetch(request.url, {
      method,
      headers,
      body: request.json !== undefined ? JSON.stringify(request.json) : request.body,
      signal: AbortSignal.timeout(request.timeoutMs ?? DEFAULT_STEP_TIMEOUT_MS),
    })
  } catch (cause) {
    throw new MachinesError(
      "step-failed",
      `${label} could not be reached: ${scrub(cause instanceof Error ? cause.message : String(cause), secrets, context.redact)}`,
    )
  }
  const body = (await response.text()).trim()
  const expected = request.expect ? request.expect.includes(response.status) : response.ok
  if (!expected)
    throw new MachinesError(
      "step-failed",
      `${label} answered ${response.status}${body ? `: ${clip(scrub(body, secrets, context.redact))}` : ""}`,
    )
  if (!request.capture) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(body)
  } catch {
    throw new MachinesError("step-failed", `${label} was expected to answer JSON`)
  }
  return Object.fromEntries(
    Object.entries(request.capture).map(([key, path]) => {
      const found = lookup(parsed as Vars, path)
      if (found === undefined) throw new MachinesError("step-failed", `${label}: the response has no ${path}`)
      return [key, found]
    }),
  )
}

/** The callbacks of a context. What they throw reaches the caller as it is, not as a step failure. */
export interface StepCallbacks {
  /** Called after each step that finished, whatever it captured. */
  readonly onStep?: () => void
  /** Called after a step that captured something, with the binding it leaves. */
  readonly onBinding?: (binding: Binding) => void
}

/**
 * Runs the steps in order and returns the binding with everything they captured. A later step sees what an earlier
 * one captured. A failure names the step, and quotes nothing that a secret could be in.
 */
export const runSteps = async (
  steps: Steps | undefined,
  vars: Vars & { readonly binding: Binding },
  context: StepContext & StepCallbacks,
): Promise<Binding> => {
  let binding: Binding = vars.binding
  const list: ReadonlyArray<Action> = steps === undefined ? [] : Array.isArray(steps) ? steps : [steps as Action]
  for (const [index, action] of list.entries()) {
    const step = index + 1
    const scope = { ...vars, binding }
    // The binding's values are secrets too: a provider's API may return them, and a failing step may print them.
    const secrets = [...secretsOf(action, scope), ...stringsIn(scope.binding)]
    let captured: Binding
    try {
      captured = "exec" in action ? await runExec(action, scope, context, secrets) : await runHttp(action, scope, context, secrets)
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause)
      throw new MachinesError("step-failed", `step ${step}: ${scrub(message, secrets, context.redact)}`, step)
    }
    binding = { ...binding, ...captured }
    context.onStep?.()
    if (Object.keys(captured).length > 0) context.onBinding?.(binding)
  }
  return binding
}