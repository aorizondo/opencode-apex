/**
 * Plugin side of the provisioning door (machines/door, supervised by the daemon). Talks to the daemon's control API the
 * way core/cred-proxy-client.ts does, and keeps the door's token in apex's credentials store under one name. No tool is
 * registered here: the machines module wires these. Unofficial: not affiliated with or supported by OpenCode.
 */

import { randomBytes } from "node:crypto"
import { join } from "node:path"
import type { DaemonPaths } from "../daemon/shared.js"
import { type CredFile, registeredCredFile } from "./cred-store.js"
import { DaemonError, ensureDaemon } from "./daemon-client.js"
import { machinesStateDir } from "./machines-core.js"

/** The credentials-store name of the door's token. */
export const DOOR_SECRET = "apex-machines-door"

/** machines.door, as the configuration holds it. */
export interface DoorSettings {
  readonly enabled: boolean
  readonly host?: string
  readonly port?: number
  /** Where hosts reach the door. Unset: the daemon's tunnel route. */
  readonly publicUrl?: string
  readonly open: boolean
  readonly fixed: "names" | "any" | "off"
  readonly fixedNames: readonly string[]
  readonly tokenInQuery: boolean
}

/** What the door needs besides its settings: the machines configuration and the server, with the password resolved. */
export interface DoorInputs {
  readonly settings: DoorSettings
  /** The machines configuration (MachinesConfig, JSON). */
  readonly machines: unknown
  readonly configDir: string
  /** Default: machinesStateDir(). The log is door.log in it. */
  readonly stateDir?: string
  readonly bundledWorker: string
  readonly server: { readonly url: string; readonly username?: string; readonly password?: string }
  /** Names that receive secrets (cred.env.machines) and must never be taken over or drawn at random. */
  readonly protectedNames: readonly string[]
}

/** Where the token lives. Both calls throw a DoorClientError when the store is locked or absent; neither opens a dialog. */
export interface DoorTokenStore {
  read(): Promise<string | undefined>
  write(value: string): Promise<void>
}

export interface DoorClientOptions {
  readonly version: string
  readonly paths?: DaemonPaths
  /** The token store. Default: `credentials` below, through credentialsDoorStore. */
  readonly store?: DoorTokenStore
  /** The apex credentials file (core/cred-store.ts CredFile), or null when there is none (locked or absent). Default: the file cred.ts registered for `directory`. */
  readonly credentials?: CredFile | null
  /** The plugin's directory: picks the credentials file cred.ts registered for it. Without it and without `credentials`, the store is locked. */
  readonly directory?: string
}

export interface DoorView {
  readonly state: "stopped" | "starting" | "running" | "restarting" | "failed" | "daemon-down"
  readonly port: number | null
  readonly route: string | null
  readonly publicUrl?: string
  readonly restarts: number
  readonly lastError: string | null
}

/** A door error. `code` `locked`: the token's credentials store is locked or absent (the panel answers `locked`); `other` otherwise. */
export class DoorClientError extends Error {
  readonly code: "locked" | "other"
  /** The daemon's HTTP status when the error came from the daemon (a 4xx: 404 when it does not know the route). */
  readonly status?: number

  constructor(message: string, code: "locked" | "other" = "other", status?: number) {
    super(message)
    this.code = code
    this.status = status
  }
}

const RESTART_NOTE = "the door lives in the apex daemon: if it restarted, the door comes back on its own when it was on"

const LOCKED = "the door's token is kept in the credentials store, which is locked or not open: unlock it, then try again"

/**
 * The token as a stored credential in the apex credentials file, written the way apex_cred_add writes one
 * (CredFile.write with a KdbxEntryRecord, a kind "generic" and the token as its password). The file is read on
 * every call, so the token outlives a restart and the in-memory index follows by its own change event.
 */
export function credentialsDoorStore(file: CredFile | null): DoorTokenStore {
  const need = (): CredFile => {
    if (!file) throw new DoorClientError(LOCKED, "locked")
    return file
  }
  return {
    async read() {
      const credentials = need()
      try {
        return await credentials.read((kdbx) => kdbx.get(DOOR_SECRET)?.password || undefined)
      } catch {
        throw new DoorClientError(LOCKED, "locked")
      }
    },
    async write(value) {
      const credentials = need()
      try {
        await credentials.write((kdbx) => {
          kdbx.set({
            name: DOOR_SECRET,
            username: "",
            password: value,
            url: "",
            notes: "apex machines door token: created by apex, read by the door; do not edit",
            fields: {},
            protectedFields: [],
            kind: "generic",
          })
        })
      } catch {
        throw new DoorClientError(LOCKED, "locked")
      }
    },
  }
}

const storeOf = (options: DoorClientOptions): DoorTokenStore =>
  options.store ?? credentialsDoorStore(options.credentials !== undefined ? options.credentials : options.directory === undefined ? null : registeredCredFile(options.directory))

const newToken = () => randomBytes(32).toString("base64url")

async function call<T>(options: DoorClientOptions, method: string, path: string, body?: unknown, spawn = true): Promise<T> {
  let daemon: Awaited<ReturnType<typeof ensureDaemon>>
  try {
    daemon = await ensureDaemon({ version: options.version, spawn, paths: options.paths })
  } catch (error) {
    throw new DoorClientError(`apex daemon did not start: ${(error as Error).message}`)
  }
  if (!daemon) throw new DoorClientError("apex daemon is not running")
  try {
    return await daemon.request<T>(method, path, body)
  } catch (error) {
    // A 4xx of the daemon carries a message without any secret value: it is passed on as it is.
    if (error instanceof DaemonError && error.status !== undefined && error.status < 500) throw new DoorClientError(error.message, "other", error.status)
    const reason = error instanceof DaemonError ? error.message : "apex daemon unreachable"
    throw new DoorClientError(`${reason}; ${RESTART_NOTE}`)
  }
}

/** The door's state as the daemon reports it. `daemon-down` when the daemon is not running (nothing is started). */
export async function doorStatus(options: DoorClientOptions): Promise<DoorView> {
  try {
    const wire = await call<Omit<DoorView, "state"> & { state: DoorView["state"]; publicUrl?: string }>(options, "GET", "/v1/machines-door", undefined, false)
    return wire
  } catch (error) {
    if (error instanceof DoorClientError && /not running/.test(error.message))
      return { state: "daemon-down", port: null, route: null, restarts: 0, lastError: null }
    // A daemon older than the plugin does not know the door's route: no door runs there.
    if (error instanceof DoorClientError && error.status === 404) return { state: "stopped", port: null, route: null, restarts: 0, lastError: null }
    throw error
  }
}

/** The stored token, or a new one written to the store first. Throws, and writes nothing, when the store is unusable. */
async function tokenFor(options: DoorClientOptions, settings: DoorSettings): Promise<string | undefined> {
  if (settings.open) return undefined
  const store = storeOf(options)
  const existing = await store.read()
  if (existing) return existing
  const token = newToken()
  // The store first: a token the daemon holds but the store does not would lock the person out after a restart.
  await store.write(token)
  return token
}

function payloadOf(inputs: DoorInputs, token: string | undefined) {
  const { settings } = inputs
  return {
    ...(token ? { token } : {}),
    tokenInQuery: settings.tokenInQuery,
    ...(settings.host ? { host: settings.host } : {}),
    port: settings.port ?? 0,
    ...(settings.publicUrl ? { publicUrl: settings.publicUrl } : {}),
    policy: {
      open: settings.open,
      fixed: settings.fixed,
      fixedNames: [...settings.fixedNames],
      protectedNames: [...inputs.protectedNames],
    },
    machines: inputs.machines,
    configDir: inputs.configDir,
    stateDir: inputs.stateDir ?? machinesStateDir(),
    bundledWorker: inputs.bundledWorker,
    server: inputs.server,
    logFile: join(inputs.stateDir ?? machinesStateDir(), "door.log"),
  }
}

/** Starts the door now (a token is made on first use). Publishes it on a tunnel route unless `publicUrl` is set. */
export async function startDoor(inputs: DoorInputs, options: DoorClientOptions): Promise<DoorView> {
  const token = await tokenFor(options, inputs.settings)
  return call<DoorView>(options, "POST", "/v1/machines-door/start", {
    payload: payloadOf(inputs, token),
    publish: inputs.settings.publicUrl === undefined,
  })
}

/** Starts the door when `machines.door.enabled` is on and it is not running yet. Does nothing otherwise. */
export async function ensureDoor(inputs: DoorInputs, options: DoorClientOptions): Promise<DoorView | null> {
  if (!inputs.settings.enabled) return null
  const current = await doorStatus(options)
  if (current.state === "running") return current
  return startDoor(inputs, options)
}

/** Stops the door and forgets it in the daemon. The token stays in the store, for the next start. */
export async function stopDoor(options: DoorClientOptions): Promise<DoorView> {
  return call<DoorView>(options, "POST", "/v1/machines-door/stop", {}, false)
}

/** A new token: stored first, then given to the running door, which restarts on the same port. */
export async function rotateDoorToken(options: DoorClientOptions): Promise<DoorView> {
  const token = newToken()
  // The store first: if it is locked the call fails here and the running door keeps its token.
  await storeOf(options).write(token)
  return call<DoorView>(options, "POST", "/v1/machines-door/rotate", { token })
}
