/**
 * RPC of the machines Setup view and of its credential entry (rpc-ui.ts): `machines.config.get`, `machines.config.stage` and
 * `machines.cred.ask`. Registered by ui.ts after core/machines-rpc.ts, so these handlers replace that file's stubs.
 *
 * - get: the providers, environments and credential-machine records as the config holds them (literal header, JSON and
 *   body values that look secret are `[masked]`), the credential NAMES and variable NAMES, the recorded machines, busy,
 *   and the paths the personal file sets (read-only in the panel).
 * - stage: the rules of core/machines-edit.ts, then the existing settings service in GLOBAL scope. Its pending reply goes
 *   back unchanged; the person confirms it with settings.confirm. Refused while a machine operation runs. A refusal of the
 *   rules carries `field` (keys and step positions inside the entry), `reason` and `subject` when the rule knows them.
 * - cred.ask: the entry dialog of apex_cred_add / apex_cred_edit (core/cred-tools.ts openEntryRequest). The value the
 *   person types never comes back: the answer is `{ ok, requestID }`.
 *
 * Every rule runs here, never only in the panel (the RPC has no caller identity). Handlers never throw.
 */

import { readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { parse as parseJsonc } from "jsonc-parser"
import { MACHINES_CONFIG_OPS } from "../rpc-ui.js"
import { openCodeGlobalDir, readApexEntries } from "./config.js"
import { openEntryRequest, storeOfDirectory } from "./cred-tools.js"
import { envBindingsOf } from "./env-secrets.js"
import { checkMachinesEdit, maskedProviders, type MachinesEditPath, type MachinesEditRequest } from "./machines-edit.js"
import type { MachinesDesk, MachinesPort, MachinesRow } from "./machines-rpc.js"
import { personalProjectFile } from "./project-config.js"
import type { ConfirmGuardAnswer, ConfirmGuardRequest, SettingsService } from "./settings.js"

type Obj = Record<string, unknown>
type Answer = Obj
type Handler = (input: any) => Promise<Answer>

const isObj = (value: unknown): value is Obj => typeof value === "object" && value !== null && !Array.isArray(value)
const obj = (value: unknown): Obj => (isObj(value) ? value : {})

/** What the config files hold: the global file's apex options and the personal file's keys. */
export interface MachinesConfigSource {
  global(): Promise<Obj>
  personal(): Promise<Obj>
}

/** The default source: the global apex entry of OpenCode's config, and the personal file of this project. */
export function configSourceOf(input: { projectDir: string; home: string; projectId?: string; configDir?: string; env?: Record<string, string | undefined> }): MachinesConfigSource {
  return {
    async global() {
      const entries = await readApexEntries({ projectDir: input.projectDir, home: input.home, configDir: input.configDir, env: input.env, systemDir: null, projectless: true })
      return entries.find((entry) => entry.source === "global")?.options ?? {}
    },
    async personal() {
      const file = personalProjectFile(openCodeGlobalDir({ home: input.home, configDir: input.configDir, env: input.env }), input.projectId)
      if (!file) return {}
      try {
        const parsed: unknown = parseJsonc(await readFile(file, "utf-8"))
        return isObj(parsed) ? parsed : {}
      } catch {
        return {}
      }
    },
  }
}

export interface MachinesConfigRpcOptions {
  readonly desk: MachinesDesk
  /** The settings service of the settings page (core/settings-rpc.ts). Only global scope is used here. */
  readonly settings: Pick<SettingsService, "set"> & Partial<Pick<SettingsService, "addConfirmGuard">>
  /** The credential UI: its open requests (cred-ui list). */
  readonly cred: { list(input: { directory?: unknown; sessionID?: unknown }): readonly { requestID: string; kind: string; name: string }[] }
  readonly directory: string
  readonly home?: string
  readonly projectId?: string
  /** Injected in tests. Default: configSourceOf over the files of `directory`. */
  readonly source?: MachinesConfigSource
}

export interface MachinesConfigRpcHandlers {
  readonly handlers: Record<string, Handler>
}

/** Codes `machines.config.stage` may answer for a refused settings write (rpc-ui.ts MACHINES_CONFIG_STAGE_CODES). */
/** The settings paths a machines change writes: their pending changes are checked again at confirm (the guard below). */
const MACHINES_PATHS: readonly MachinesEditPath[] = ["machines.providers", "machines.environments", "cred.env.machines"]
/** What stage keeps with its pending change (settings.set's internal meta): the request the guard checks again. */
interface StagedMeta {
  readonly op: string
  readonly name: string
  readonly value: unknown
}

const refusal = (code: string, message: string, keep: boolean): ConfirmGuardAnswer => ({ ok: false, code, message, keep })

const STAGE_CODES: readonly string[] = ["in-use", "busy", "unknown-provider", "unknown-var", "literal-secret", "conflict"]

/** Paths the personal file sets under machines.* and cred.env.machines: the panel shows them read-only. */
function personalPathsOf(personal: Obj): string[] {
  const out: string[] = []
  const machines = obj(personal.machines)
  for (const [key, value] of Object.entries(machines)) {
    out.push(`machines.${key}`)
    if (isObj(value)) for (const sub of Object.keys(value)) out.push(`machines.${key}.${sub}`)
  }
  if (obj(obj(personal.cred).env).machines !== undefined) out.push("cred.env.machines")
  return out
}

export function createMachinesConfigRpc(options: MachinesConfigRpcOptions): MachinesConfigRpcHandlers {
  const source = options.source ?? configSourceOf({ projectDir: options.directory, home: options.home ?? homedir(), projectId: options.projectId })

  /** The global records (the base of a write) and the effective ones (global, personal wins per key), with the personal paths. */
  async function config() {
    const global = await source.global()
    const personal = await source.personal()
    const gm = obj(global.machines)
    const pm = obj(personal.machines)
    const gCred = obj(obj(obj(global.cred).env).machines)
    const pCred = obj(obj(obj(personal.cred).env).machines)
    const fixed = { ...obj(gm.door), ...obj(pm.door) }.fixedNames
    return {
      global: { providers: obj(gm.providers), environments: obj(gm.environments), credMachines: gCred },
      effective: {
        providers: { ...obj(gm.providers), ...obj(pm.providers) },
        environments: { ...obj(gm.environments), ...obj(pm.environments) },
        credMachines: { ...gCred, ...pCred },
      },
      fixedNames: Array.isArray(fixed) ? fixed.filter((item): item is string => typeof item === "string") : [],
      personal: personalPathsOf(personal),
    }
  }

  /** Credential names and bound variable names of the open store; undefined when no store is open. */
  function credState(): { names: string[]; bindings: string[] } | undefined {
    const store = storeOfDirectory(options.directory)
    if (!store) return undefined
    const entries = store.entries()
    return { names: entries.map((entry) => entry.name), bindings: envBindingsOf(entries).bindings.map((binding) => binding.name) }
  }

  /** Busy is read as busy when the port cannot tell (fail closed). */
  const busyOf = (port: MachinesPort): boolean => (port.busy ? port.busy() : true)

  /**
   * The manager is built by the port's snapshot (sync readers answer nothing before it): awaited before recorded() and busy()
   * are read. False when the snapshot fails: the caller answers `unavailable` (fail closed).
   */
  async function settled(port: MachinesPort): Promise<readonly MachinesRow[] | undefined> {
    try {
      return await port.snapshot()
    } catch {
      return undefined
    }
  }

  /** The provider each recorded machine runs on, from the snapshot rows (not from its environment: an up may override it). */
  const recordedProvidersOf = (port: MachinesPort, rows: readonly MachinesRow[]): Record<string, string> => {
    const names = new Set(port.recorded?.() ?? [])
    return Object.fromEntries(rows.filter((row) => names.has(row.name)).map((row) => [row.name, row.provider]))
  }

  /**
   * The guard of settings.confirm for the machines paths, on the state NOW (not the state at stage). Everything it needs
   * travels with the pending change: `meta` (the request) and each change's base hash (settings.ts). With no live port
   * (module off, or the machines flag not on) only the base is compared. With a live port, fail closed: a failed snapshot
   * or a port without busy() refuses. `busy` and an unreadable state keep the change pending (the person can
   * confirm again); a conflict or a rule refusal drops it, so the view stages again. A change with no meta (staged from
   * the settings page) gets the busy, state and conflict checks only.
   */
  async function confirmGuard(pending: ConfirmGuardRequest): Promise<ConfirmGuardAnswer> {
    const touched = pending.changes.filter((change) => MACHINES_PATHS.includes(change.path as MachinesEditPath))
    // The record must still be the one each change was staged on: a newer write (or none to compare with) refuses.
    const moved = (): ConfirmGuardAnswer => refusal("conflict", "the machines settings changed since this change was staged: stage it again", false)
    const port = options.desk.live()
    // No live port (module off, or OpenCode's machines flag not on): there is no machine state to protect, so only the base is compared.
    if (!port) return touched.some((change) => change.base === undefined || change.base !== change.current) ? moved() : { ok: true }
    const rows = await settled(port)
    if (!rows) return refusal("unavailable", "the machines could not be listed: the change stays pending", true)
    if (!port.busy || port.busy()) return refusal("busy", "a machine operation is running: the change stays pending until it ends", true)
    if (touched.some((change) => change.base === undefined || change.base !== change.current)) return moved()
    const meta = pending.meta as StagedMeta | undefined
    if (meta === undefined) return { ok: true }
    const cfg = await config()
    const cred = credState()
    const checked = checkMachinesEdit(
      {
        global: cfg.global,
        effective: cfg.effective,
        recorded: port.recorded?.() ?? [],
        recordedProviders: recordedProvidersOf(port, rows),
        busy: false,
        bindings: cred?.bindings,
        credNames: cred?.names,
        fixedNames: cfg.fixedNames,
      },
      { op: meta.op as MachinesEditRequest["op"], name: meta.name, value: meta.value },
    )
    if (!checked.ok) return refusal(checked.code, checked.detail, false)
    return { ok: true }
  }
  options.settings.addConfirmGuard?.(MACHINES_PATHS, confirmGuard)

  const handlers: Record<string, Handler> = {
    "machines.config.get": async () => {
      const port = options.desk.live()
      if (!port) return { error: "the machines module is off", code: "disabled" }
      if (!(await settled(port))) return { error: "the machines could not be listed", code: "unavailable" }
      const cfg = await config()
      const cred = credState()
      return {
        providers: maskedProviders(cfg.effective.providers),
        environments: cfg.effective.environments,
        credMachines: cfg.effective.credMachines,
        credVars: cred?.bindings ?? [],
        credNames: cred?.names ?? [],
        recorded: port.recorded?.() ?? [],
        busy: busyOf(port),
        personal: cfg.personal,
      }
    },

    "machines.config.stage": async (input) => {
      const port = options.desk.live()
      if (!port) return { error: "the machines module is off", code: "disabled" }
      // The manager's state is read only after it is built: a failed build refuses the write (fail closed).
      const rows = await settled(port)
      if (!rows) return { error: "the machines could not be listed: the write is refused", code: "unavailable" }
      // Fail closed: a port without busy() cannot prove that no operation runs, so the write waits.
      if (!port.busy || port.busy()) return { error: "a machine operation is running: config writes wait until it ends", code: "busy" }
      const op = input?.op
      if (typeof op !== "string" || !(MACHINES_CONFIG_OPS as readonly string[]).includes(op)) return { error: "unknown operation", code: "invalid" }
      const cfg = await config()
      const cred = credState()
      const checked = checkMachinesEdit(
        {
          global: cfg.global,
          effective: cfg.effective,
          recorded: port.recorded?.() ?? [],
          recordedProviders: recordedProvidersOf(port, rows),
          busy: false,
          bindings: cred?.bindings,
          credNames: cred?.names,
          fixedNames: cfg.fixedNames,
        },
        { op: op as never, name: typeof input?.name === "string" ? input.name : "", value: input?.value },
      )
      if (!checked.ok) {
        // The field (keys and step positions only) and the reason let the panel say which value is wrong and why. The subject is
        // the person's own short token (core/machines-edit.ts SUBJECT_SHAPE), never a stored value.
        const where = { ...(checked.field ? { field: checked.field } : {}), ...(checked.reason ? { reason: checked.reason } : {}), ...(checked.subject !== undefined ? { subject: checked.subject } : {}) }
        return { error: checked.detail, code: checked.code, ...where }
      }
      // The settings service asks the person to confirm: the change is staged, never written here.
      const reply = await options.settings.set({ scope: "global", changes: [{ path: checked.path, value: checked.value }] }, { meta: { op, name: input.name, value: input?.value } satisfies StagedMeta })
      if (typeof reply.error === "string") {
        const code = typeof reply.code === "string" && STAGE_CODES.includes(reply.code) ? reply.code : "invalid"
        return { error: "the settings service refused the change", code }
      }
      if (reply.status !== "pending") return { error: "the change was not staged for the person's review", code: "invalid" }
      return checked.warnings.length > 0 ? { ...reply, warnings: checked.warnings } : reply
    },

    "machines.cred.ask": async (input) => {
      const mode = input?.mode
      if (mode !== "add" && mode !== "edit") return { ok: false, error: "mode is add or edit" }
      const sessionID = typeof input?.sessionID === "string" ? input.sessionID : ""
      if (sessionID === "") return { ok: false, error: "sessionID is required" }
      // The directory is this plugin's own: a caller cannot open a dialog for another one.
      // Store not open: `locked`. An open store whose form no window answered: `no-ui` (openEntryRequest answers locked for both).
      if (!storeOfDirectory(options.directory)) return { ok: false, code: "locked" }
      const answer = await openEntryRequest({
        directory: options.directory,
        sessionID,
        mode,
        name: typeof input?.name === "string" ? input.name : undefined,
        open: () => options.cred.list({ directory: options.directory }),
      })
      if (answer.ok) return { ok: true, requestID: answer.requestID }
      return { ok: false, code: answer.code === "locked" ? "no-ui" : answer.code }
    },
  }
  return { handlers }
}
