// Updates this worker in place, from its own update source, in one of two ways:
//
// - When the home asks (`opencode machine update <name> --to x.y.z`). The worker answers at once with `downloading`,
//   fetches and checks the file, lets running commands finish (`drain`) or stops them (`force`), and restarts. A host
//   started with `refuseRemote` turns these requests down instead (`reason: "refused"`).
// - By itself (`auto`): on every connection to the home, at most once per `checkEveryMs`, it reads the manifest and,
//   when the source offers a newer version, fetches and checks it, then waits for a moment that disturbs nobody before
//   restarting: no command running, every finished command's output already collected by the home, and the home quiet
//   for a while. It never refuses work to get there; new work just makes it wait longer.
//
// The source is never an address the home names: a manifest (`{ version, sha256, path }`, served by the update source at
// /ree/worker.json) and the file beside it. A file is used only when its SHA-256 matches and it starts and reports the
// version expected. The new file takes the old one's place, the old one stays as `<file>.previous`, and `restart`
// hands over to it.

import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import type { ProcessTable } from "./processes"
import { commandEnvironment } from "./settings"

const VERSION = /^\d+\.\d+\.\d+$/

/** Whether `a` is a later `major.minor.patch` than `b`. */
export const newer = (a: string, b: string) => {
  const x = a.split(".").map(Number)
  const y = b.split(".").map(Number)
  for (let index = 0; index < 3; index++) if (x[index]! !== y[index]!) return x[index]! > y[index]!
  return false
}

export interface Manifest {
  readonly version: string
  /** Hex SHA-256 of the file. */
  readonly sha256: string
  /** Path of the file on the same host as the manifest; its query (the token) is kept. */
  readonly path: string
}

export interface UpdaterOptions {
  /** The version this process runs. */
  readonly current: string
  /**
   * The manifest's URL. A token may be in its query (`?token=`, hosts set up by the door of ree); otherwise it is
   * `token`, sent as `Authorization: Bearer`. No source: no update of either kind.
   */
  readonly source?: string
  /** The update token, when it is not in the source's query. Never in a log line or on a command line. */
  readonly token?: string
  /** The built worker file this process runs from, which an update replaces. */
  readonly script: string
  readonly table: ProcessTable
  /** Sends to the home on whichever connection is up. */
  readonly send: (message: unknown) => void
  /** Called once the new file is in place and nothing is running: hand over to it. */
  readonly restart: () => void
  /** Turn down every update the home asks for. */
  readonly refuseRemote?: boolean
  /** Look for a newer version on every connection, and update to it when that disturbs nobody. */
  readonly auto?: boolean
  /** Whether the home has been quiet long enough for a self-update to restart now. */
  readonly quiet?: () => boolean
  /** The least time between two self-update checks, so a flapping connection does not flood the source. */
  readonly checkEveryMs?: number
  readonly log?: (message: string) => void
  /** How long a drain, or a self-update waiting for its moment, waits between checks. */
  readonly pollMs?: number
}

/** An update that will not happen, with the `reason` the home is told. */
export class UpdateRefusal extends Error {
  constructor(
    readonly reason: string,
    message: string,
  ) {
    super(message)
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

const runsVersion = (file: string) =>
  new Promise<string>((resolve, reject) =>
    execFile(process.execPath, [file, "version"], { timeout: 15_000, env: commandEnvironment() }, (error, stdout) =>
      error ? reject(error) : resolve(String(stdout).trim()),
    ),
  )

const failure = (cause: unknown) =>
  cause instanceof UpdateRefusal ? cause : new UpdateRefusal("failed", cause instanceof Error ? cause.message : String(cause))

export class Updater {
  private busy = false
  private cancelled = false
  private lastCheck = Number.NEGATIVE_INFINITY

  constructor(private readonly options: UpdaterOptions) {}

  /** Answers one `update` message from the home. */
  handle(message: { readonly req?: unknown; readonly version?: unknown; readonly mode?: unknown }) {
    const req = typeof message.req === "number" ? message.req : undefined
    const reply = (fields: Record<string, unknown>) =>
      this.options.send({ type: "update", ...(req === undefined ? {} : { req }), ...fields })
    const version = String(message.version ?? "")
    const mode = message.mode === "force" ? "force" : "drain"
    const refusal = this.refuse(version)
    if (refusal) return reply({ ok: false, reason: refusal.reason, message: refusal.message })
    if (version === this.options.current) return reply({ ok: true, state: "up-to-date" })
    this.busy = true
    reply({ ok: true, state: "downloading" })
    this.options.log?.(`updating to ${version} (${mode}), as the home asked`)
    void this.remote(version, mode, reply).catch((cause) => {
      this.busy = false
      this.options.table.refuseStarts(undefined)
      const refused = failure(cause)
      this.options.log?.(`update to ${version} failed: ${refused.message}`)
      reply({ ok: false, reason: refused.reason, message: refused.message })
    })
  }

  /**
   * Called on every connection to the home. With `auto`, looks for a newer version in the background and, when there
   * is one, updates to it at the first moment that disturbs nobody. Never delays the connection it is called for.
   */
  connected() {
    const { auto, source, checkEveryMs = 60_000 } = this.options
    if (!auto || !source || this.busy || this.cancelled || !this.selfContained()) return
    if (Date.now() - this.lastCheck < checkEveryMs) return
    this.lastCheck = Date.now()
    this.busy = true
    void this.automatic().catch((cause) => {
      this.busy = false
      this.options.table.refuseStarts(undefined)
      const refused = failure(cause)
      this.options.log?.(`self-update failed: ${refused.message}; trying again on a later connection`)
      this.options.send({ type: "update", ok: false, reason: refused.reason, message: refused.message })
    })
  }

  /** Stops a self-update that is waiting for its moment, for a worker that is shutting down. */
  cancel() {
    this.cancelled = true
  }

  private selfContained() {
    return /\.m?js$/.test(this.options.script)
  }

  private refuse(version: string): UpdateRefusal | undefined {
    if (!VERSION.test(version)) return new UpdateRefusal("invalid-version", `"${version}" is not major.minor.patch`)
    if (this.options.refuseRemote)
      return new UpdateRefusal(
        "refused",
        this.options.auto
          ? "this host does not take updates from the home; it updates itself from its own source"
          : "this host does not take updates from the home",
      )
    if (version === this.options.current) return undefined
    if (!this.options.source)
      return new UpdateRefusal("unsupported", "this worker has no update source; start it with --update-url or APEX_MACHINE_UPDATE_URL")
    if (!this.selfContained())
      return new UpdateRefusal("unsupported", "this worker runs from its source files; only the built file can update itself")
    if (this.busy) return new UpdateRefusal("busy", "an update is already under way")
    return undefined
  }

  private async remote(version: string, mode: "drain" | "force", reply: (fields: Record<string, unknown>) => void) {
    const manifest = await this.manifest()
    if (manifest.version !== version)
      throw new UpdateRefusal("unavailable", `the update source offers ${manifest.version}, not ${version}`)
    const next = await this.fetchChecked(manifest)
    const { table } = this.options
    try {
      // Nothing new starts from here on; what runs finishes (drain) or is stopped (force).
      table.refuseStarts("this worker is updating; try again once it is back")
      if (mode === "force") table.killAll()
      let told = -1
      while (table.running() > 0) {
        const running = table.running()
        if (running !== told) reply({ ok: true, state: "draining", runningProcesses: running })
        told = running
        await sleep(this.options.pollMs ?? 500)
      }
      this.swap(next)
    } catch (cause) {
      fs.rmSync(next, { force: true })
      throw cause
    }
    reply({ ok: true, state: "restarting" })
    await this.handOver(version)
  }

  private async automatic() {
    const manifest = await this.manifest()
    if (!VERSION.test(manifest.version) || !newer(manifest.version, this.options.current)) {
      this.busy = false
      return
    }
    const { table } = this.options
    const progress = (fields: Record<string, unknown>) => this.options.send({ type: "update", ok: true, ...fields })
    this.options.log?.(`the update source offers ${manifest.version}; fetching it`)
    progress({ state: "downloading" })
    const next = await this.fetchChecked(manifest)
    try {
      // Waits, refusing nothing, for a moment when a restart loses nothing: no command running or starting, every
      // finished command's output collected (a new process cannot hand those over), and the home quiet a while.
      let waited = false
      while (true) {
        if (this.cancelled) throw new UpdateRefusal("cancelled", "the worker is stopping")
        if (table.pending() === 0 && (this.options.quiet?.() ?? true)) {
          // Checked and closed in one turn: a start is counted synchronously, so none can slip in between.
          table.refuseStarts("this worker is restarting on a new version; try again in a moment")
          break
        }
        if (!waited) this.options.log?.(`${manifest.version} is ready; waiting until no work is in progress`)
        waited = true
        await sleep(this.options.pollMs ?? 1_000)
      }
      this.swap(next)
    } catch (cause) {
      fs.rmSync(next, { force: true })
      throw cause
    }
    progress({ state: "restarting" })
    await this.handOver(manifest.version)
  }

  /** The headers an update request carries: the token, unless the source's own query already has one. */
  private headersFor(url: URL): Record<string, string> {
    if (!this.options.token || url.searchParams.has("token")) return {}
    return { authorization: `Bearer ${this.options.token}` }
  }

  private async manifest(): Promise<Manifest> {
    const url = new URL(this.options.source!)
    const response = await fetch(url, { headers: this.headersFor(url) })
    if (!response.ok) throw new UpdateRefusal("failed", `the update source answered ${response.status}`)
    const value = (await response.json()) as Partial<Manifest>
    if (typeof value.version !== "string" || typeof value.sha256 !== "string" || typeof value.path !== "string")
      throw new UpdateRefusal("failed", "the update source's manifest lacks version, sha256 or path")
    return value as Manifest
  }

  /** Downloads the manifest's file beside the running one and checks it; returns where it put it. */
  private async fetchChecked(manifest: Manifest) {
    const { script } = this.options
    const fileUrl = new URL(this.options.source!)
    fileUrl.pathname = manifest.path
    const response = await fetch(fileUrl, { headers: this.headersFor(fileUrl) })
    if (!response.ok) throw new UpdateRefusal("failed", `the update source answered ${response.status} for the worker file`)
    const bytes = Buffer.from(await response.arrayBuffer())
    const digest = createHash("sha256").update(bytes).digest("hex")
    if (digest !== manifest.sha256.toLowerCase())
      throw new UpdateRefusal("verification-failed", `the downloaded file's SHA-256 is ${digest}, not ${manifest.sha256}`)
    // Beside the current file, so the swap is a rename on one filesystem; `.mjs`, so the runtime loads it as a module.
    const next = path.join(path.dirname(script), `.${path.basename(script, path.extname(script))}.next-${manifest.version}.mjs`)
    try {
      fs.writeFileSync(next, bytes, { mode: fs.statSync(script).mode & 0o777 })
      const reported = await runsVersion(next).catch((cause) => {
        throw new UpdateRefusal("verification-failed", `the new file does not start: ${cause instanceof Error ? cause.message : String(cause)}`)
      })
      if (reported !== manifest.version)
        throw new UpdateRefusal("verification-failed", `the new file reports version ${reported}, not ${manifest.version}`)
    } catch (cause) {
      fs.rmSync(next, { force: true })
      throw cause
    }
    return next
  }

  private swap(next: string) {
    const { script } = this.options
    fs.copyFileSync(script, `${script}.previous`)
    fs.renameSync(next, script)
  }

  private async handOver(version: string) {
    this.options.log?.(`updated to ${version}; restarting`)
    // Gives the last answer a moment on the wire before the connection closes.
    await sleep(200)
    this.options.restart()
  }
}
