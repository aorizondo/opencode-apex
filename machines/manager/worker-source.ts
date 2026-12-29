// Which worker file a machine receives: `machines.worker` of the configuration, resolved to one local file.
//
//   unset           the worker bundled with apex (dist/apex-machine-worker.mjs)
//   { "path": P }   a file on this computer; a relative P starts from the OpenCode config folder; it must exist
//   { "url", "sha256", "version"? }   downloaded once to <state>/machines/workers/<sha256>.mjs; used only when its SHA-256
//                   matches, so a changed or wrong download is never given to a machine
//
// The manifest the door serves (and the update check of a running worker reads) is { version, sha256, path }: the version
// and SHA-256 of that file, and the path the door serves it at.
// The version is `worker.version` when set, else the answer of running the file with `version` (cached by mtime and size).

import { createHash } from "node:crypto"
import { execFile } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { MachinesError } from "./errors"

export type WorkerConfig = { readonly path: string } | { readonly url: string; readonly sha256: string; readonly version?: string }

export interface WorkerManifest {
  readonly version: string
  readonly sha256: string
}

export interface WorkerSource extends WorkerManifest {
  /** The absolute path of the file a machine receives (`{{workerPath}}`). */
  readonly path: string
}

export interface WorkerSourceOptions {
  /** The worker bundled with apex: used when the configuration names none. */
  readonly bundled: string
  /** The directory a relative `path` starts from: the OpenCode config folder. */
  readonly root: string
  /** The machines state folder (machinesStateDir): downloads go to its `workers` folder. */
  readonly stateDir: string
  readonly fetch?: typeof fetch
  /** Runs the file with `version` and returns what it prints. Default: this runtime, with BUN_BE_BUN=1. */
  readonly probe?: (file: string) => Promise<string>
}

const PROBE_TIMEOUT_MS = 15_000
/** The version of each file, by path: read again only when its mtime or size changes. */
const versions = new Map<string, { readonly key: string; readonly version: string }>()

const sha256Of = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex")

const expandHome = (value: string) => (value === "~" || value.startsWith("~/") ? path.join(os.homedir(), value.slice(1)) : value)

export const defaultWorkerProbe = (file: string): Promise<string> =>
  new Promise((resolve, reject) =>
    execFile(process.execPath, [file, "version"], { timeout: PROBE_TIMEOUT_MS, env: { ...process.env, BUN_BE_BUN: "1" } }, (error, stdout) =>
      error ? reject(new MachinesError("worker", `the worker does not answer \`version\`: ${error.message}`)) : resolve(String(stdout).trim()),
    ),
  )

async function versionOf(file: string, config: WorkerConfig, probe: (file: string) => Promise<string>): Promise<string> {
  if ("version" in config && config.version) return config.version
  const stat = fs.statSync(file)
  const key = `${stat.mtimeMs}:${stat.size}`
  const known = versions.get(file)
  if (known?.key === key) return known.version
  const version = await probe(file)
  if (version === "") throw new MachinesError("worker", `the worker at ${file} printed no version`)
  versions.set(file, { key, version })
  return version
}

/** The file a machine receives, its SHA-256 and its version. Throws a MachinesError (`worker`) when none is usable. */
export async function resolveWorkerSource(config: WorkerConfig | undefined, options: WorkerSourceOptions): Promise<WorkerSource> {
  const probe = options.probe ?? defaultWorkerProbe
  const cfg: WorkerConfig = config ?? { path: options.bundled }
  let file: string
  if ("url" in cfg) {
    const sha = cfg.sha256.toLowerCase()
    file = path.join(options.stateDir, "workers", `${sha}.mjs`)
    const cached = readIfPresent(file)
    if (cached === undefined || sha256Of(cached) !== sha) {
      const bytes = await download(cfg.url, options.fetch ?? fetch)
      const actual = sha256Of(bytes)
      // Never the URL in the message: it may carry a token.
      if (actual !== sha) throw new MachinesError("worker", `the downloaded worker has SHA-256 ${actual}, not ${sha}: it is not used`)
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
      const temporary = `${file}.${process.pid}.tmp`
      fs.writeFileSync(temporary, bytes, { mode: 0o600 })
      fs.renameSync(temporary, file)
    }
  } else {
    file = path.resolve(options.root, expandHome(cfg.path))
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) throw new MachinesError("worker", `no worker file at ${file} (machines.worker.path)`)
  }
  const bytes = fs.readFileSync(file)
  const sha = sha256Of(bytes)
  const version = await versionOf(file, cfg, probe)
  return { path: file, version, sha256: sha }
}

async function download(url: string, fetchImpl: typeof fetch): Promise<Buffer> {
  let response: Response
  try {
    response = await fetchImpl(url, { signal: AbortSignal.timeout(60_000) })
  } catch {
    throw new MachinesError("worker", "the worker could not be downloaded (machines.worker.url)")
  }
  if (!response.ok) throw new MachinesError("worker", `the worker download answered ${response.status}`)
  return Buffer.from(await response.arrayBuffer())
}

function readIfPresent(file: string): Buffer | undefined {
  try {
    return fs.readFileSync(file)
  } catch {
    return undefined
  }
}
