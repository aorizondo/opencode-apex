/**
 * An OpenCode `experimental.*` flag, as far as a plugin can tell (2.4.13). The server has no call for "is this flag on", so it is read
 * the way OpenCode itself reads it (opencode-repo packages/core/src/flag/resolve.ts): `OPENCODE_FLAGS` first (a name turns it on, `-name`
 * off, `all` turns on every flag that is not opt-in-only), then the last config document of `GET /api/config` that sets it under
 * `experimental`, then `all_flags: true`. A build that turns the flag on by default (local and dev builds) cannot be told apart from one
 * that has it off: that reads as off.
 *
 * 2.5.1: the reading says WHERE a value comes from (flagReading) and which config files the host loaded (`paths`). The machines flag has
 * its own bridge (installMachinesFlagBridge): apex writes that one key itself under the rules of docs/HOST-FLAGS.md, and the machines
 * module waits for the outcome.
 */
import { serverRequest } from "./memory-fork.js"
import type { Plugin } from "@opencode/plugin/effect"

export type HostFlagState = "on" | "off" | "unknown"

/** A flag's value and where it comes from. */
export interface FlagReading {
  readonly state: HostFlagState
  readonly source: "env" | "config" | "all_flags" | "unset" | "unknown"
  /** The config documents could be read (OPENCODE_FLAGS alone decides without them). */
  readonly known: boolean
  /** Some config document sets the key, to any value. */
  readonly documented: boolean
  /** Some config document sets `all_flags: true`. */
  readonly allFlags: boolean
  /** The file paths the host reports for its config documents (empty when it reports none). */
  readonly paths: readonly string[]
}

const UNREAD: FlagReading = { state: "unknown", source: "unknown", known: false, documented: false, allFlags: false, paths: [] }

type Document = { type?: unknown; path?: unknown; info: { experimental?: Record<string, unknown> } }

function documentsOf(entries: unknown): Document[] | undefined {
  const list = Array.isArray(entries) ? entries : Array.isArray((entries as { data?: unknown } | null)?.data) ? (entries as { data: unknown[] }).data : undefined
  if (!list) return undefined
  return list.filter(
    (entry): entry is Document =>
      typeof entry === "object" && entry !== null && (entry as { type?: unknown }).type === "document" && typeof (entry as { info?: unknown }).info === "object" && (entry as { info: unknown }).info !== null,
  )
}

/** The value of `name` as OpenCode resolves it, and its source. Pure. */
export function flagReading(name: string, env: string | undefined, entries: unknown): FlagReading {
  const items = (env ?? "").split(",").map((item) => item.trim()).filter(Boolean)
  const documents = documentsOf(entries)
  const documented = documents?.some((entry) => entry.info.experimental?.[name] !== undefined) ?? false
  const allFlags = documents?.some((entry) => entry.info.experimental?.all_flags === true) ?? false
  const paths = (documents ?? []).flatMap((entry) => (typeof entry.path === "string" && entry.path !== "" ? [entry.path] : []))
  const base = { known: documents !== undefined, documented, allFlags, paths }
  if (items.includes(`-${name}`)) return { ...base, state: "off", source: "env" }
  if (items.includes(name) || items.includes("all")) return { ...base, state: "on", source: "env" }
  if (!documents) return UNREAD
  // Config documents merge key by key: the last one that SETS the flag decides.
  const setting = documents.findLast((entry) => entry.info.experimental?.[name] !== undefined)?.info.experimental?.[name]
  if (setting !== undefined) return { ...base, state: setting === true ? "on" : "off", source: "config" }
  const allLatest = documents.findLast((entry) => entry.info.experimental?.all_flags !== undefined)?.info.experimental?.all_flags === true
  if (allLatest) return { ...base, state: "on", source: "all_flags" }
  return { ...base, state: "off", source: "unset" }
}

export function hostFlagState(name: string, env: string | undefined, entries: unknown): HostFlagState {
  return flagReading(name, env, entries).state
}

/** Reads the flag from the server, cached a minute (a fresh read skips the cache). `unknown` (config unreadable) is not cached. */
export function createHostFlagReader(ctx: Plugin.Context, name: string, env: () => string | undefined = () => process.env.OPENCODE_FLAGS) {
  let cached: { at: number; reading: FlagReading } | undefined
  return {
    async read(fresh = false): Promise<FlagReading> {
      const decided = flagReading(name, env(), undefined)
      if (decided.source === "env") return decided
      if (!fresh && cached && Date.now() - cached.at < 60_000) return cached.reading
      const reply = await serverRequest(ctx, "GET", "/api/config")
      const reading = reply.ok ? flagReading(name, env(), reply.json) : UNREAD
      if (reading.known) cached = { at: Date.now(), reading }
      return reading
    },
  }
}

/** The flag now, cached a minute. `fresh` asks the server again (after apex wrote the file). */
export function createHostFlag(ctx: Plugin.Context, name: string, env: () => string | undefined = () => process.env.OPENCODE_FLAGS): (fresh?: boolean) => Promise<HostFlagState> {
  const reader = createHostFlagReader(ctx, name, env)
  return async (fresh?: boolean) => (await reader.read(fresh)).state
}

// ---------------------------------------------------------------------------------------------------------------------
// The machines flag: apex's own write (core/host-flags.ts) and the machines module waiting for it. Process-wide, like the busy mark.
// ---------------------------------------------------------------------------------------------------------------------

export type MachinesFlagOutcome = "written" | "refused"

interface OutcomeBox {
  readonly promise: Promise<MachinesFlagOutcome>
  readonly resolve: (outcome: MachinesFlagOutcome) => void
  done: boolean
}

const OUTCOME = Symbol.for("apex.hostFlag.machinesOutcome.v1")
const BRIDGE = Symbol.for("apex.hostFlag.machinesBridge.v1")

function newBox(): OutcomeBox {
  let resolve: (outcome: MachinesFlagOutcome) => void = () => undefined
  const promise = new Promise<MachinesFlagOutcome>((done) => (resolve = done))
  return { promise, resolve, done: false }
}

function outcomeBox(): OutcomeBox {
  const holder = globalThis as Record<symbol, OutcomeBox | undefined>
  return (holder[OUTCOME] ??= newBox())
}

/** Apex's attempt to write the machines flag has ended: "written", or "refused" (not written, no retry in this process). Once. */
export function settleMachinesFlag(outcome: MachinesFlagOutcome): void {
  const box = outcomeBox()
  if (box.done) return
  box.done = true
  box.resolve(outcome)
}

export function machinesFlagDone(): boolean {
  return outcomeBox().done
}

export function machinesFlagSettled(): Promise<MachinesFlagOutcome> {
  return outcomeBox().promise
}

/** Tests only: a fresh outcome for the next scenario of the same process. */
export function resetMachinesFlagOutcome(): void {
  ;(globalThis as Record<symbol, OutcomeBox | undefined>)[OUTCOME] = newBox()
}

/** What host-flags.ts provides: whether a write is wanted now, and a "said once" memory in the state file. */
export interface MachinesFlagBridge {
  wanted(): Promise<boolean>
  /** True when the global config file holds experimental.machines: true (read from the file, not the server's view). */
  inFile(): Promise<boolean>
  /** True the first time for this key; false afterwards (remembered in the state file). */
  remember(key: string): Promise<boolean>
}

const NO_BRIDGE: MachinesFlagBridge = { wanted: async () => false, inFile: async () => false, remember: async () => true }

export function installMachinesFlagBridge(bridge: MachinesFlagBridge): void {
  ;(globalThis as Record<symbol, MachinesFlagBridge | undefined>)[BRIDGE] = bridge
}

export function hasMachinesFlagBridge(): boolean {
  return (globalThis as Record<symbol, MachinesFlagBridge | undefined>)[BRIDGE] !== undefined
}

export function machinesFlagBridge(): MachinesFlagBridge {
  return (globalThis as Record<symbol, MachinesFlagBridge | undefined>)[BRIDGE] ?? NO_BRIDGE
}
