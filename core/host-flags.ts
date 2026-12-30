/**
 * Host flags (2.4.42, docs/HOST-FLAGS.md): apex reads, proposes and (in `manage` mode) writes OpenCode's `experimental.*` flags in the
 * person's GLOBAL opencode.json(c). There is no OpenCode call that changes a flag, so the config file is the only way.
 *
 * Rules, all tested in test/host-flags-*.test.ts:
 *  - `hostFlags.mode` "off" (default): nothing is read or written.
 *  - A flag the person already wrote is never touched, whatever its value. Flags apex wrote are remembered in a state file with their
 *    value; if the person changes one, it becomes theirs. State and config are read and written under one lock, shared by every process.
 *  - What the person undid stays undone: only their own `apply` sets it again, never an automatic one.
 *  - `OPENCODE_FLAGS` beats the file: a flag it names (or `all`, for flags that are not opt-in only) is not written.
 *  - A flag the installed OpenCode does not know (version unknown, older than `since`, newer than `lastSeen`) is never written.
 *  - One write per batch, through core/settings-jsonc.ts: comments and format kept, backup, hash check, lock, read-back.
 *  - Only the global user file; never a repository's. Several files: the last one with an `experimental` block, else the last one.
 *    OpenCode 2.7.0 reads each `experimental.<key>` from the highest-priority config that sets that key, not the whole block
 *    (docs/HOST-FLAGS.md): a key set in a higher-priority file wins over the one apex writes.
 */

import { createHash } from "node:crypto"
import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { access, realpath } from "node:fs/promises"
import { constants } from "node:fs"
import { applyEdits, findNodeAtLocation, modify, parse as parseJsonc, parseTree, type ParseError } from "jsonc-parser"
import { DEPRECATED_HOST_FLAGS, HOST_FLAG_RULES, hostKnows, type FlagModule, type HostFlagRule } from "./host-flags-table.js"
import { compareVersions, MIN_HOST_VERSION } from "./compat.js"
import { commitEdit, readConfigText, SettingsWriteError, sha256, withLock } from "./settings-jsonc.js"
import type { FlagReading } from "./host-flag.js"

/** The one flag apex writes by itself (2.5.1, docs/HOST-FLAGS.md "The one exception: machines"). Never in an automatic plan for all flags. */
export const MACHINES_FLAG_ONLY: readonly string[] = ["machines"]

export type HostFlagsMode = "off" | "suggest" | "manage"
export type Modules = Readonly<Partial<Record<FlagModule, boolean>>>

export type LineStatus =
  | "will-set" // absent: apex would write it
  | "will-update" // apex wrote it earlier; the table now wants another value
  | "will-remove" // apex wrote it earlier and the table no longer wants it
  | "ok" // apex wrote it and it is as wanted
  | "yours-same" // the person wrote the wanted value
  | "yours-differs" // the person wrote another value: left alone
  | "env" // OPENCODE_FLAGS decides
  | "module-off" // apex's own module is off: the flag stays as it is
  | "default-off" // off in every build unless named: nothing to write
  | "unsupported" // this OpenCode does not know the flag (or its version is unknown)
  | "not-proposed"
  | "needs-other" // needs another flag that is not on
  | "undone" // the person ran undo: only their own apply sets it again

export interface FlagLine {
  readonly name: string
  readonly wanted: boolean
  /** The value in the file (undefined: absent). */
  readonly current: boolean | undefined
  readonly status: LineStatus
  /** Who fixed the value now: "you" (written by the person), "apex", "environment", or "" (nobody). */
  readonly setBy: "you" | "apex" | "environment" | ""
  readonly reason: { readonly en: string; readonly es: string }
  /** A short explanation of why nothing is written, when status says so. */
  readonly note?: string
}

export interface FlagChange {
  readonly name: string
  /** undefined removes the key. */
  readonly value: boolean | undefined
}

export interface OwnedFlag {
  readonly value: boolean
  readonly at: number
}

export interface HostFlagsState {
  readonly version: 1
  /** The file apex wrote to. */
  readonly file: string
  /** The `experimental` block did not exist before apex wrote: remove it when it ends up empty. */
  readonly createdBlock: boolean
  readonly flags: Readonly<Record<string, OwnedFlag>>
  /** Flags the person gave back with undo: an automatic write leaves them alone. Their own apply clears the list. */
  readonly undone?: readonly string[]
  /** Hash of the last proposal told to the person (suggest mode), so it is said once. */
  readonly announced?: string
  /** Notices already said once (machines-written, machines-off): said again only if this is missing. */
  readonly told?: readonly string[]
}

export const EMPTY_STATE: HostFlagsState = { version: 1, file: "", createdBlock: false, flags: {} }

export interface PlanInput {
  readonly hostVersion: string | undefined
  readonly env: string | undefined
  /** The `experimental` block OpenCode reads: the one of the last global file that has one. undefined: no block anywhere. */
  readonly block: Record<string, unknown> | undefined
  readonly state: HostFlagsState
  readonly modules: Modules
  readonly usesBifrost?: boolean
  /** Where apex's memory lives (2.4.42): decides what a `home_memory` the person turned on means. */
  readonly memoryStore?: "apex" | "opencode"
  readonly rules?: readonly HostFlagRule[]
}

export interface Plan {
  readonly lines: readonly FlagLine[]
  readonly changes: readonly FlagChange[]
  /** Keys in the file that this OpenCode no longer knows: reported, never removed. */
  readonly obsolete: readonly string[]
  /** Names apex remembered but whose file value changed or vanished: they stop being tracked. */
  readonly released: readonly string[]
}

function envDecides(env: string | undefined, rule: HostFlagRule): boolean {
  const items = (env ?? "").split(",").map((item) => item.trim()).filter(Boolean)
  if (items.includes(rule.name) || items.includes(`-${rule.name}`)) return true
  return items.includes("all") && !rule.optInOnly
}

function bool(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined
}

/** The decision for every flag. Pure. */
export function planHostFlags(input: PlanInput): Plan {
  const rules = input.rules ?? HOST_FLAG_RULES
  const block = input.block ?? {}
  const undone = new Set(input.state.undone ?? [])
  const lines: FlagLine[] = []
  const changes: FlagChange[] = []
  const released: string[] = []
  // What each flag ends up as for the people who need another flag (requires).
  const resulting = new Map<string, boolean | undefined>()
  const line = (rule: HostFlagRule, status: LineStatus, setBy: FlagLine["setBy"], note?: string) => {
    const current = bool(block[rule.name])
    lines.push({ name: rule.name, wanted: rule.value, current, status, setBy, reason: rule.reason, ...(note ? { note } : {}) })
  }

  // The state is trusted only for flags whose value in the target file is still what apex wrote.
  const owned = new Set<string>()
  const gone = new Set<string>()
  for (const [name, entry] of Object.entries(input.state.flags)) {
    if (bool(block[name]) === entry.value) owned.add(name)
    else if (block[name] === undefined) gone.add(name) // the person deleted it: their decision, apex does not put it back
    else released.push(name)
  }

  const ordered = [...rules].sort((a, b) => Number(Boolean(a.requires)) - Number(Boolean(b.requires)))
  for (const rule of ordered) {
    const mine = owned.has(rule.name)
    const current = bool(block[rule.name])
    const stop = (status: LineStatus, setBy: FlagLine["setBy"], note?: string) => {
      resulting.set(rule.name, current)
      line(rule, status, setBy, note)
    }
    const remove = (note: string) => {
      changes.push({ name: rule.name, value: undefined })
      resulting.set(rule.name, undefined)
      line(rule, "will-remove", "apex", note)
    }
    if (rule.needs === "bifrost" && !input.usesBifrost) {
      stop("not-proposed", current !== undefined ? "you" : "", "apex cannot tell whether you use it")
      continue
    }
    const known = hostKnows(rule, input.hostVersion)
    if (known !== "known") {
      if (mine && known === "removed") remove("this OpenCode no longer has the flag")
      else stop("unsupported", current !== undefined ? (mine ? "apex" : "you") : "", known === "unknown-host" ? "the OpenCode version is unknown" : known === "too-old" ? "this OpenCode is too old for it" : "this OpenCode no longer has it")
      continue
    }
    if (envDecides(input.env, rule)) {
      stop("env", "environment", "OPENCODE_FLAGS decides")
      continue
    }
    if (rule.module && !input.modules[rule.module]) {
      if (mine) remove("the apex module that does this is off")
      else stop("module-off", current !== undefined ? "you" : "", "the apex module that does this is off")
      continue
    }
    if (rule.requires && resulting.get(rule.requires) !== true && !(rule.requires && input.env?.split(",").map((s) => s.trim()).includes(rule.requires))) {
      if (mine) remove(`it needs ${rule.requires}`)
      else stop("needs-other", current !== undefined ? "you" : "", `it needs ${rule.requires} on`)
      continue
    }
    if (gone.has(rule.name)) {
      stop("yours-differs", "you", "you removed it")
      continue
    }
    if (current !== undefined && !mine) {
      // 2.4.42: `home_memory` on by the person's choice. With the store in OpenCode's folder both would write and inject the same files:
      // apex steps back (no automatic writing, no recall injection) while the flag is on, and says so.
      const stepsBack = rule.name === "home_memory" && current === true && input.memoryStore === "opencode"
      stop(current === rule.value ? "yours-same" : "yours-differs", "you", stepsBack ? "memory store is opencode: apex steps back (no automatic writing, no recall) while this is on" : undefined)
      continue
    }
    if (mine) {
      if (current === rule.value) stop("ok", "apex")
      else {
        changes.push({ name: rule.name, value: rule.value })
        resulting.set(rule.name, rule.value)
        line(rule, "will-update", "apex")
      }
      continue
    }
    if (!rule.value && rule.optInOnly) {
      stop("default-off", "", "off already unless someone names it")
      continue
    }
    if (undone.has(rule.name)) {
      stop("undone", "you", "you undid it; /apex-flags apply sets it again")
      continue
    }
    changes.push({ name: rule.name, value: rule.value })
    resulting.set(rule.name, rule.value)
    line(rule, "will-set", "")
  }

  // Keys the person has that this OpenCode dropped (flags past their last release, deprecated keys). Reported only.
  const obsolete: string[] = []
  for (const key of Object.keys(block)) {
    if (DEPRECATED_HOST_FLAGS.includes(key)) obsolete.push(key)
    else {
      const rule = rules.find((candidate) => candidate.name === key)
      if (rule && hostKnows(rule, input.hostVersion) === "removed") obsolete.push(key)
    }
  }
  return { lines, changes, obsolete, released }
}

// ---------------------------------------------------------------------------------------------------------------------
// Editing the file
// ---------------------------------------------------------------------------------------------------------------------

const PARSE = { allowTrailingComma: true, disallowComments: false } as const

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function errorsOf(text: string): ParseError[] {
  const errors: ParseError[] = []
  parseJsonc(text, errors, PARSE)
  return errors
}

function formatOf(text: string) {
  const eol = text.includes("\r\n") ? "\r\n" : "\n"
  const indent = /^([ \t]+)"/m.exec(text)?.[1]
  if (!indent) return { insertSpaces: true, tabSize: 2, eol }
  if (indent.startsWith("\t")) return { insertSpaces: false, tabSize: 1, eol }
  return { insertSpaces: true, tabSize: indent.length, eol }
}

/** The `experimental` block of a config text. undefined: none. Throws SettingsWriteError when the text cannot be edited safely. */
export function experimentalOf(text: string): Record<string, unknown> | undefined {
  if (text.trim() === "") return undefined
  if (errorsOf(text).length > 0) throw new SettingsWriteError("unparsable", "the config file does not parse")
  const root = parseJsonc(text, [], PARSE)
  if (!isObject(root)) throw new SettingsWriteError("unparsable", "the config file root is not an object")
  const block = root.experimental
  if (block === undefined) return undefined
  if (!isObject(block)) throw new SettingsWriteError("invalid", "experimental in the config file is not an object")
  return block
}

/**
 * The text with the changes applied to `experimental`, nothing else touched (comments, order and format kept). Removing the last key of a
 * block apex created removes the block. Verifies before returning; throws SettingsWriteError, writes nothing.
 */
export function planFlagEdit(before: string, changes: readonly FlagChange[], options: { dropEmptyBlock?: boolean } = {}): string {
  const source = before.trim() === "" ? "{}" : before
  const block = experimentalOf(source)
  const format = formatOf(source)
  let text = source
  const set = (path: (string | number)[], value: unknown) => {
    text = applyEdits(text, modify(text, path, value, { formattingOptions: format }))
  }
  for (const change of changes) {
    if (change.value === undefined && (block === undefined || !(change.name in block))) continue
    set(["experimental", change.name], change.value)
  }
  if (options.dropEmptyBlock) {
    const node = findNodeAtLocation(parseTree(text, [], PARSE)!, ["experimental"])
    if (node && node.type === "object" && (node.children?.length ?? 0) === 0) set(["experimental"], undefined)
  }
  if (errorsOf(text).length > 0) throw new SettingsWriteError("verify", "the edited config does not parse: not written")
  // Nothing outside `experimental` moved, and the block is exactly as requested.
  const beforeRoot = (parseJsonc(source, [], PARSE) ?? {}) as Record<string, unknown>
  const afterRoot = (parseJsonc(text, [], PARSE) ?? {}) as Record<string, unknown>
  const { experimental: beforeBlock, ...beforeRest } = beforeRoot
  const { experimental: afterBlock, ...afterRest } = afterRoot
  if (JSON.stringify(sortKeys(beforeRest)) !== JSON.stringify(sortKeys(afterRest))) throw new SettingsWriteError("verify", "the edit changed content outside experimental: not written")
  const expected: Record<string, unknown> = { ...(isObject(beforeBlock) ? beforeBlock : {}) }
  for (const change of changes) {
    if (change.value === undefined) delete expected[change.name]
    else expected[change.name] = change.value
  }
  const dropped = options.dropEmptyBlock && Object.keys(expected).length === 0
  if (dropped ? afterBlock !== undefined : JSON.stringify(sortKeys(afterBlock)) !== JSON.stringify(sortKeys(expected))) {
    throw new SettingsWriteError("verify", "the edited experimental block differs from the request: not written")
  }
  return text
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys)
  if (isObject(value)) return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sortKeys(value[key])]))
  return value
}

// ---------------------------------------------------------------------------------------------------------------------
// The service: files, state, one write
// ---------------------------------------------------------------------------------------------------------------------

export interface HostFlagsDeps {
  /** Folder of the global opencode.json(c). */
  readonly globalDir: string
  /** Where apex remembers what it wrote. */
  readonly stateFile: string
  readonly env: () => string | undefined
  readonly hostVersion: () => string | undefined
  readonly modules: () => Modules
  readonly now?: () => number
  /** True while a session works: an automatic write waits. */
  readonly busy?: () => boolean
  readonly usesBifrost?: () => boolean
  readonly memoryStore?: () => "apex" | "opencode"
}

export interface ApplyResult {
  readonly written: boolean
  readonly code: "written" | "nothing" | "busy" | "refused" | "conflict" | "error" | "moved"
  readonly changes: readonly FlagChange[]
  readonly file?: string
  readonly backup?: string
  readonly message?: string
}

export interface View {
  readonly file: string
  readonly lines: readonly FlagLine[]
  readonly obsolete: readonly string[]
  readonly problem?: string
}

const FILES = ["opencode.json", "opencode.jsonc"] as const

/** Process-wide: two instances (locations) of apex in one process never write at once. */
const chain = Symbol.for("apex.hostFlags.chain.v1")
function serial<T>(run: () => Promise<T>): Promise<T> {
  const holder = globalThis as Record<symbol, Promise<unknown> | undefined>
  const next = (holder[chain] ?? Promise.resolve()).then(run, run)
  holder[chain] = next.catch(() => undefined)
  return next
}

export async function readState(file: string): Promise<HostFlagsState> {
  try {
    const parsed = JSON.parse(await readFile(file, "utf-8")) as Partial<HostFlagsState>
    if (parsed?.version !== 1 || typeof parsed.file !== "string" || !isObject(parsed.flags)) return EMPTY_STATE
    const flags: Record<string, OwnedFlag> = {}
    for (const [name, entry] of Object.entries(parsed.flags)) {
      if (isObject(entry) && typeof entry.value === "boolean") flags[name] = { value: entry.value, at: typeof entry.at === "number" ? entry.at : 0 }
    }
    const undone = Array.isArray(parsed.undone) ? parsed.undone.filter((name): name is string => typeof name === "string") : []
    const told = Array.isArray(parsed.told) ? parsed.told.filter((name): name is string => typeof name === "string") : []
    return { version: 1, file: parsed.file, createdBlock: parsed.createdBlock === true, flags, ...(undone.length > 0 ? { undone } : {}), ...(typeof parsed.announced === "string" ? { announced: parsed.announced } : {}), ...(told.length > 0 ? { told } : {}) }
  } catch {
    return EMPTY_STATE
  }
}

/** Nothing written by apex, but what the person undid is still remembered. */
function emptied(undone: readonly string[] | undefined, told?: readonly string[]): HostFlagsState {
  return { ...EMPTY_STATE, ...(undone && undone.length > 0 ? { undone } : {}), ...(told && told.length > 0 ? { told } : {}) }
}

/** The rules an apply decides on. automatic: every flag except the machines flag (its own gate, machinesGate). only: those names. */
function rulesOf(options: { automatic?: boolean; only?: readonly string[] }): readonly HostFlagRule[] | undefined {
  if (options.only) return HOST_FLAG_RULES.filter((rule) => options.only!.includes(rule.name))
  if (options.automatic) return HOST_FLAG_RULES.filter((rule) => !MACHINES_FLAG_ONLY.includes(rule.name))
  return undefined
}

/**
 * Why apex must NOT write `experimental.machines` now (docs/HOST-FLAGS.md, "The one exception: machines"). undefined: it may.
 * Every condition is checked here; the planner adds the file's own checks (the person's value, undo, a deleted key).
 */
/** Why the automatic machines write must not happen on this file (2.5.1), or undefined. Checked just before the write. */
async function machinesWriteRefusal(file: string, loaded: readonly string[], hostVersion: string | undefined): Promise<string | undefined> {
  if ((compareVersions(hostVersion, MIN_HOST_VERSION) ?? -1) < 0) return `OpenCode is older than ${MIN_HOST_VERSION} or its version is unknown`
  try {
    await access(file, constants.F_OK)
  } catch {
    return "there is no global opencode.json: apex does not create one for the machines flag"
  }
  try {
    await access(file, constants.W_OK)
  } catch {
    return "the global opencode.json is read-only"
  }
  if (loaded.length > 0) {
    const target = await realpath(file).catch(() => file)
    const same = await Promise.all(loaded.map((path) => realpath(path).catch(() => path)))
    if (!same.includes(target)) return "OpenCode loads its config from another file: apex does not write this one"
  }
  return undefined
}

export function machinesGate(input: { readonly reading: FlagReading; readonly ci: boolean; readonly hostVersion: string | undefined; readonly state: HostFlagsState }): string | undefined {
  const { reading, state } = input
  const rule = HOST_FLAG_RULES.find((candidate) => candidate.name === "machines")!
  if (reading.source === "env") return "OPENCODE_FLAGS decides"
  if (!reading.known) return "the OpenCode config cannot be read"
  if ((compareVersions(input.hostVersion, MIN_HOST_VERSION) ?? -1) < 0) return `OpenCode is older than ${MIN_HOST_VERSION} (apex's minimum) or its version is unknown`
  if (hostKnows(rule, input.hostVersion) !== "known") return "this OpenCode version does not have the flag"
  if (reading.documented) return "a config document sets experimental.machines"
  if (reading.allFlags) return "a config document sets all_flags"
  if (input.ci) return "CI is set (any value)"
  if (state.undone?.includes("machines")) return "you undid it"
  if (state.flags.machines) return "you removed the key apex wrote"
  return undefined
}

async function writeState(file: string, state: HostFlagsState): Promise<void> {
  await mkdir(dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  await writeFile(tmp, JSON.stringify(state, null, 2), { mode: 0o600 })
  await rename(tmp, file)
}

export function createHostFlags(deps: HostFlagsDeps) {
  const now = deps.now ?? (() => Date.now())

  /**
   * One at a time, in this process and among every OpenCode on the machine that shares the state file: the state and the config are read
   * and written under the same lock, so a process that loses the race never puts back what it read before the other one wrote.
   */
  function exclusive<T>(failed: (message: string) => T, run: () => Promise<T>): Promise<T> {
    return serial(async () => {
      let entered = false
      try {
        await mkdir(dirname(deps.stateFile), { recursive: true })
        return await withLock(deps.stateFile, () => {
          entered = true
          return run()
        })
      } catch (error) {
        if (entered) throw error
        return failed(error instanceof SettingsWriteError ? "another OpenCode is changing the flags: try again" : `the state folder cannot be written: ${error instanceof Error ? error.message : String(error)}`)
      }
    })
  }

  /** Which file to write: the one with an `experimental` block (the later when both have one), else the last existing, else a new opencode.json. */
  async function target(): Promise<{ file: string; text: string; block: Record<string, unknown> | undefined }> {
    const items: { file: string; text: string; block: Record<string, unknown> | undefined }[] = []
    for (const name of FILES) {
      const file = join(deps.globalDir, name)
      const text = await readConfigText(file)
      if (text.trim() === "" && !(await exists(file))) continue
      items.push({ file, text, block: experimentalOf(text) })
    }
    const withBlock = items.filter((item) => item.block !== undefined)
    const chosen = withBlock.at(-1) ?? items.at(-1) ?? { file: join(deps.globalDir, FILES[0]), text: "", block: undefined }
    return chosen
  }

  /** True when the global config file holds experimental.machines: true. Read from the file itself (the host's view lags). */
  async function machinesInFile(): Promise<boolean> {
    try {
      return (await target()).block?.machines === true
    } catch {
      return false
    }
  }

  async function exists(file: string): Promise<boolean> {
    try {
      await readFile(file)
      return true
    } catch {
      return false
    }
  }

  function inputFor(t: Awaited<ReturnType<typeof target>>, state: HostFlagsState, rules?: readonly HostFlagRule[]): PlanInput {
    return {
      hostVersion: deps.hostVersion(),
      env: deps.env(),
      block: t.block,
      state,
      modules: deps.modules(),
      usesBifrost: deps.usesBifrost?.() ?? false,
      ...(deps.memoryStore ? { memoryStore: deps.memoryStore() } : {}),
      ...(rules ? { rules } : {}),
    }
  }

  async function view(): Promise<View> {
    try {
      const t = await target()
      const state = await readState(deps.stateFile)
      const movedMessage = state.file && state.file !== t.file && Object.keys(state.flags).length > 0 ? `apex wrote flags in ${state.file}; run undo before changing files` : undefined
      const plan = planHostFlags(inputFor(t, state.file === t.file ? state : { ...EMPTY_STATE, ...(state.undone ? { undone: state.undone } : {}) }))
      return { file: t.file, lines: plan.lines, obsolete: plan.obsolete, ...(movedMessage ? { problem: movedMessage } : {}) }
    } catch (error) {
      return { file: "", lines: [], obsolete: [], problem: error instanceof SettingsWriteError ? `${error.message}: nothing was touched` : "could not read the config" }
    }
  }

  /** Applies the plan in ONE write. `automatic` waits while a session works. */
  function apply(options: { automatic?: boolean; only?: readonly string[]; loaded?: readonly string[] } = {}): Promise<ApplyResult> {
    return exclusive<ApplyResult>((message) => ({ written: false, code: "error", changes: [], message }), async () => {
      if (options.automatic && deps.busy?.()) return { written: false, code: "busy", changes: [] }
      for (let attempt = 0; attempt < 2; attempt++) {
        let t: Awaited<ReturnType<typeof target>>
        try {
          t = await target()
        } catch (error) {
          return { written: false, code: "refused", changes: [], message: error instanceof Error ? error.message : String(error) }
        }
        // The automatic machines write (2.5.1): only on a supported host, into a file that exists, is writable, and is the one
        // OpenCode loads. It never creates the global file.
        if (options.automatic && options.only?.includes("machines")) {
          const refusal = await machinesWriteRefusal(t.file, options.loaded ?? [], deps.hostVersion())
          if (refusal) return { written: false, code: "refused", changes: [], file: t.file, message: refusal }
        }
        const stored = await readState(deps.stateFile)
        // The person's own apply asks for everything again, also what they undid.
        const { undone, ...rest } = stored
        const state: HostFlagsState = options.automatic ? stored : rest
        if (state.file && state.file !== t.file && Object.keys(state.flags).length > 0) {
          return { written: false, code: "moved", changes: [], file: t.file, message: `apex wrote flags in ${state.file}; undo them before the file changes` }
        }
        const plan = planHostFlags(inputFor(t, state, rulesOf(options)))
        const released = plan.released.length > 0 || state.undone !== undone
        if (plan.changes.length === 0 && !released) return { written: false, code: "nothing", changes: [] }
        // Flags that fell out of the state (the person changed or deleted them) are saved without touching the file.
        const keep = { ...state.flags }
        for (const name of plan.released) delete keep[name]
        if (plan.changes.length === 0) {
          await writeState(deps.stateFile, { ...state, flags: keep })
          return { written: false, code: "nothing", changes: [] }
        }
        const createdBlock = state.file === t.file && Object.keys(state.flags).length > 0 ? state.createdBlock : t.block === undefined
        let after: string
        try {
          after = planFlagEdit(t.text, plan.changes, { dropEmptyBlock: createdBlock })
        } catch (error) {
          return { written: false, code: "refused", changes: [], file: t.file, message: error instanceof Error ? error.message : String(error) }
        }
        const owned = { ...keep }
        for (const change of plan.changes) {
          if (change.value === undefined) delete owned[change.name]
          else owned[change.name] = { value: change.value, at: now() }
        }
        const next: HostFlagsState = { version: 1, file: t.file, createdBlock, flags: owned, ...(state.undone ? { undone: state.undone } : {}), ...(state.told ? { told: state.told } : {}) }
        // State first: if the write then fails, the remembered values are not in the file and are harmless.
        await writeState(deps.stateFile, Object.keys(owned).length > 0 ? next : emptied(state.undone, state.told))
        try {
          await commitEdit(t.file, sha256(t.text), after)
        } catch (error) {
          await writeState(deps.stateFile, stored)
          if (error instanceof SettingsWriteError && error.code === "conflict" && attempt === 0) continue
          return { written: false, code: error instanceof SettingsWriteError && error.code === "conflict" ? "conflict" : "error", changes: [], file: t.file, message: error instanceof Error ? error.message : String(error) }
        }
        return { written: true, code: "written", changes: plan.changes, file: t.file, backup: `${t.file}.apex.bak` }
      }
      return { written: false, code: "conflict", changes: [] }
    })
  }

  /** Gives back exactly what apex wrote: a flag still at apex's value is removed; one the person changed is left. */
  function undo(): Promise<ApplyResult & { left: readonly string[] }> {
    return exclusive<ApplyResult & { left: readonly string[] }>((message) => ({ written: false, code: "error", changes: [], left: [], message }), async () => {
      const state = await readState(deps.stateFile)
      const names = Object.keys(state.flags)
      if (names.length === 0 || !state.file) return { written: false, code: "nothing", changes: [], left: [] }
      // Names apex wrote that the person deleted since: undo does not write them back either (they go to `undone`).
      for (let attempt = 0; attempt < 2; attempt++) {
        let text: string
        let block: Record<string, unknown> | undefined
        try {
          text = await readConfigText(state.file)
          block = experimentalOf(text)
        } catch (error) {
          return { written: false, code: "refused", changes: [], left: [], file: state.file, message: error instanceof Error ? error.message : String(error) }
        }
        const mine = names.filter((name) => typeof block?.[name] === "boolean" && block[name] === state.flags[name]!.value)
        const left = names.filter((name) => !mine.includes(name))
        const changes: FlagChange[] = mine.map((name) => ({ name, value: undefined }))
        if (changes.length > 0) {
          let after: string
          try {
            after = planFlagEdit(text, changes, { dropEmptyBlock: state.createdBlock })
          } catch (error) {
            return { written: false, code: "refused", changes: [], left, file: state.file, message: error instanceof Error ? error.message : String(error) }
          }
          try {
            await commitEdit(state.file, sha256(text), after)
          } catch (error) {
            if (error instanceof SettingsWriteError && error.code === "conflict" && attempt === 0) continue
            return { written: false, code: "error", changes: [], left, file: state.file, message: error instanceof Error ? error.message : String(error) }
          }
        }
        const gone = names.filter((name) => block?.[name] === undefined)
        await writeState(deps.stateFile, emptied([...new Set([...(state.undone ?? []), ...mine, ...gone])], state.told))
        return { written: changes.length > 0, code: changes.length > 0 ? "written" : "nothing", changes, left, file: state.file, ...(changes.length > 0 ? { backup: `${state.file}.apex.bak` } : {}) }
      }
      return { written: false, code: "conflict", changes: [], left: [] }
    })
  }

  async function announced(hash: string): Promise<boolean> {
    // A lock that cannot be taken: not said now, the next idle session tries again.
    return exclusive<boolean>(() => true, async () => {
      const state = await readState(deps.stateFile)
      if (state.announced === hash) return true
      await writeState(deps.stateFile, { ...state, announced: hash })
      return false
    })
  }

  /** Remembers a notice: true the first time for this key (said), false after (already said). */
  async function once(key: string): Promise<boolean> {
    return exclusive<boolean>(() => false, async () => {
      const state = await readState(deps.stateFile)
      const told = state.told ?? []
      if (told.includes(key)) return false
      await writeState(deps.stateFile, { ...state, told: [...told, key] })
      return true
    })
  }

  return { view, apply, undo, announced, once, readState: () => readState(deps.stateFile), machinesInFile }
}

export type HostFlagsService = ReturnType<typeof createHostFlags>

/** A short stable hash of what a plan would write: the same proposal is told once. */
export function proposalHash(changes: readonly FlagChange[]): string {
  return createHash("sha256").update(changes.map((change) => `${change.name}=${String(change.value)}`).join(",")).digest("hex").slice(0, 16)
}

