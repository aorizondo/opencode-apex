#!/usr/bin/env bun
// The door's child process: started by the apex daemon (daemon/machines-door.ts) with BUN_BE_BUN=1, never by a host.
// It reads ONE JSON payload, on one line of stdin (the token, the server address and password, the policy, the machines
// configuration), so none of them is on its command line or in its environment. The daemon keeps stdin open: when it
// ends (the daemon exited, even by SIGKILL) the door closes and exits, so an orphan never serves on with the old token.
// It prints {"port": N} on stdout once the door listens, then serves until it is stopped. Log lines go to the file it is
// given, never a token or a join.
// Unofficial: not affiliated with or supported by OpenCode.

import fs from "node:fs"
import { openMachines } from "../../machines"
import type { HostFlagState } from "../../core/host-flag"
import { type DoorPolicy, LINK_PATH, publicUrlProblem, startDoor } from "./door"

/** How long a stop waits for the door to close before the process exits anyway: its links are then cut by the exit. */
const FORCED_EXIT_MS = 2_000

/** What the daemon sends on stdin: everything the door needs, nothing it does not. */
export interface DoorPayload {
  readonly token?: string
  readonly tokenInQuery: boolean
  readonly publicUrl: string
  readonly port: number
  readonly host?: string
  readonly policy: DoorPolicy
  /** The `machines` configuration (MachinesConfig, JSON; validated by openMachines). */
  readonly machines: unknown
  readonly configDir: string
  readonly stateDir: string
  readonly bundledWorker: string
  /** The OpenCode server, with its password already resolved by the plugin. */
  readonly server: { readonly url: string; readonly username?: string; readonly password?: string }
  /** Where log lines go (the machines state folder, mode 0600). */
  readonly logFile: string
}

const write = (file: string, message: string) => {
  const line = `${new Date().toISOString()} ${message}\n`
  try {
    fs.appendFileSync(file, line, { mode: 0o600 })
  } catch {
    // the log is best effort; the door keeps serving
  }
}

// The daemon's end of stdin can go away at any moment, also while the door is still starting and nothing waits for it
// yet. The fact is kept, so `whenDaemonGone` runs its action at once when the daemon left before the door listened.
let daemonGone = false
let onDaemonGone: (() => void) | undefined
const daemonLeft = () => {
  if (daemonGone) return
  daemonGone = true
  onDaemonGone?.()
}
const whenDaemonGone = (run: () => void) => {
  onDaemonGone = run
  if (daemonGone) run()
}

/** Reads the first line of stdin: the payload. Resolves as soon as the line is complete; stdin stays open after it. */
const readPayload = () =>
  new Promise<DoorPayload>((resolve, reject) => {
    let buffered = ""
    let settled = false
    const finish = (run: () => void) => {
      if (settled) return
      settled = true
      run()
    }
    process.stdin.setEncoding("utf8")
    process.stdin.on("data", (chunk: string) => {
      buffered += chunk
      const newline = buffered.indexOf("\n")
      if (newline === -1) return
      finish(() => {
        try {
          resolve(JSON.parse(buffered.slice(0, newline)) as DoorPayload)
        } catch (cause) {
          reject(cause)
        }
      })
    })
    process.stdin.on("end", () => {
      daemonLeft()
      finish(() => reject(new Error("no payload on stdin")))
    })
    process.stdin.on("error", (cause) => {
      daemonLeft()
      finish(() => reject(cause))
    })
  })

export const main = async () => {
  const payload = await readPayload()
  const log = (message: string) => write(payload.logFile, message)
  const problem = publicUrlProblem(payload.publicUrl)
  if (problem) throw new Error(problem)
  // The door only invites: it never destroys, and it never reads the host flag.
  const flag = async (): Promise<HostFlagState> => "off"
  // The address a host dials is the door's own (its public URL, as a WebSocket): the join strings carry it, whatever the
  // server's configured linkUrl says. A tunnel's address is only known to the daemon, so the door is the one to tell.
  const dial = new URL(LINK_PATH, payload.publicUrl)
  dial.protocol = dial.protocol === "https:" ? "wss:" : "ws:"
  const configured = payload.machines as Record<string, unknown>
  const machines = { ...configured, server: { ...((configured.server as Record<string, unknown> | undefined) ?? {}), linkUrl: dial.href } }
  const runtime = await openMachines({
    config: machines,
    configDir: payload.configDir,
    stateDir: payload.stateDir,
    bundledWorker: payload.bundledWorker,
    confirmDestroy: true,
    flag,
    server: () => payload.server,
  })
  const url = new URL(payload.server.url)
  const secure = url.protocol === "https:"
  const port = Number(url.port || (secure ? 443 : 80))
  const environments = Object.keys(((payload.machines as { environments?: Record<string, unknown> }).environments) ?? {})
  const door = await startDoor({
    port: payload.port,
    ...(payload.host ? { host: payload.host } : {}),
    publicUrl: payload.publicUrl,
    ...(payload.token ? { token: payload.token } : {}),
    tokenInQuery: payload.tokenInQuery,
    policy: { ...payload.policy, protectedNames: [...new Set([...payload.policy.protectedNames, ...environments])] },
    worker: runtime.worker,
    upstream: { host: url.hostname, port, secure },
    invite: (name, replace) => runtime.manager.invite(name, replace),
    log,
  })
  log(`listening on ${door.port}`)
  process.stdout.write(`${JSON.stringify({ port: door.port })}\n`)
  // A stop closes the door (its links too) and exits; past FORCED_EXIT_MS it exits anyway. A second signal exits at once.
  let stopping = false
  const stop = () => {
    if (stopping) process.exit(0)
    stopping = true
    setTimeout(() => process.exit(0), FORCED_EXIT_MS)
    void door.close().then(() => process.exit(0))
  }
  process.on("SIGTERM", stop)
  process.on("SIGINT", stop)
  // The daemon holds the other end of stdin: its end, or an error, means the daemon is gone. The door goes with it,
  // also when the daemon left while the door was starting.
  whenDaemonGone(stop)
}

if (import.meta.main) void main().catch((cause) => {
  process.stderr.write(`apex machines door: ${cause instanceof Error ? cause.message : String(cause)}\n`)
  process.exit(1)
})
