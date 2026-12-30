#!/usr/bin/env bun
// A development and test stand-in for a remote host: a directory that plays the host's disk, and a worker process that
// plays the host being powered on. Nothing is downloaded and nothing leaves this computer. Tests only: not published.
//
//   host.ts create <name>     make the "disk"; a join string on stdin is given to the worker
//   host.ts connect <name>    "power on": start the worker if it is not running; a join string on stdin rejoins it
//   host.ts suspend <name>    "power off": stop the worker, keep the disk
//   host.ts destroy <name>    stop the worker and delete the disk
//
// Hosts live under $APEX_MOCK_ROOT, which must name a throwaway folder: nothing else is ever used.

import { spawn, spawnSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"

const WORKER = path.resolve(import.meta.dir, "..", "worker", "main.ts")
const NAME = /^[a-z][a-z0-9-]{1,62}$/

export const mockRoot = () => {
  const root = process.env.APEX_MOCK_ROOT
  if (!root) throw new Error("APEX_MOCK_ROOT must name a throwaway folder for the mock hosts")
  return path.resolve(root)
}

/** APEX_MOCK_SLOW=name=ms,...: how long `connect` of that host waits first (the preview's slow `up`). Unset: no wait. */
const slowMs = (name: string | undefined): number => {
  for (const part of (process.env.APEX_MOCK_SLOW ?? "").split(",")) {
    const [slow, ms] = part.split("=")
    if (name !== undefined && slow === name && Number(ms) > 0) return Number(ms)
  }
  return 0
}

const paths = (name: string) => {
  if (!NAME.test(name)) throw new Error(`${JSON.stringify(name)} is not a host name`)
  const dir = path.join(mockRoot(), name)
  return {
    dir,
    home: path.join(dir, "home"),
    state: path.join(dir, "worker"),
    log: path.join(dir, "worker.log"),
    pid: path.join(dir, "worker.pid"),
  }
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

const runningPid = (name: string) => {
  try {
    const pid = Number(fs.readFileSync(paths(name).pid, "utf8"))
    return Number.isInteger(pid) && pid > 0 && alive(pid) ? pid : undefined
  } catch {
    return undefined
  }
}

/** The join string goes to the worker on its standard input, so it never appears in the process list. */
const join = (name: string, joinString: string) => {
  const host = paths(name)
  const joined = spawnSync(process.execPath, [WORKER, "join", "-", "--state", host.state], { input: joinString, encoding: "utf8" })
  if (joined.status !== 0) throw new Error(`the worker could not join: ${joined.stderr.trim()}`)
}

/** Idempotent: a host that already exists is adopted, and joins only when handed a join string. */
export const create = (name: string, joinString?: string) => {
  const host = paths(name)
  fs.mkdirSync(host.home, { recursive: true })
  if (joinString) join(name, joinString)
  return { dir: host.dir, home: host.home }
}

export const connect = async (name: string, joinString?: string, idleExitSeconds?: number) => {
  const host = paths(name)
  if (!fs.existsSync(host.dir)) throw new Error(`host ${name} does not exist`)
  if (joinString) {
    // A rejoin replaces what the worker knew: stop it so it starts again on the new join string.
    await suspend(name)
    join(name, joinString)
  }
  if (runningPid(name) !== undefined) return
  const log = fs.openSync(host.log, "a", 0o600)
  const child = spawn(
    process.execPath,
    [WORKER, "run", "--state", host.state, ...(idleExitSeconds ? ["--idle-exit", String(idleExitSeconds)] : [])],
    {
      // The host's "disk": `~` on this machine is its own directory, never the developer's home.
      env: { ...process.env, HOME: host.home },
      cwd: host.home,
      detached: true,
      stdio: ["ignore", log, log],
    },
  )
  fs.closeSync(log)
  if (child.pid === undefined) throw new Error("the worker did not start")
  fs.writeFileSync(host.pid, String(child.pid))
  child.unref()
}

export const suspend = async (name: string) => {
  const host = paths(name)
  const pid = runningPid(name)
  if (pid !== undefined) {
    process.kill(pid, "SIGTERM")
    for (let waited = 0; alive(pid) && waited < 5_000; waited += 50) await new Promise((resolve) => setTimeout(resolve, 50))
    if (alive(pid)) process.kill(pid, "SIGKILL")
  }
  fs.rmSync(host.pid, { force: true })
}

export const destroy = async (name: string) => {
  const host = paths(name)
  await suspend(name)
  // `paths` only ever answers a directory directly under the mock root, named by a validated host name.
  fs.rmSync(host.dir, { recursive: true, force: true })
}

export const workerPid = runningPid

if (import.meta.main) {
  const [command, name] = process.argv.slice(2)
  // A provider step passes the join string on stdin (or nothing); an empty stdin is no join string.
  const joinString = command === "create" || command === "connect" ? (await Bun.stdin.text()).trim() || undefined : undefined
  const idle = process.env.APEX_MACHINE_VAR_IDLE_EXIT ? Number(process.env.APEX_MACHINE_VAR_IDLE_EXIT) : undefined
  // The slow `up` of the preview: the power-on waits, so the panel shows busy meanwhile.
  if (command === "connect" && slowMs(name)) await new Promise((done) => setTimeout(done, slowMs(name)))
  try {
    if (!name) throw new Error("usage: host.ts <create|connect|suspend|destroy> <name>")
    if (command === "create") process.stdout.write(JSON.stringify(create(name, joinString)) + "\n")
    else if (command === "connect") await connect(name, joinString, idle)
    else if (command === "suspend") await suspend(name)
    else if (command === "destroy") await destroy(name)
    else throw new Error(`unknown command ${String(command)}`)
  } catch (cause) {
    process.stderr.write(`${cause instanceof Error ? cause.message : String(cause)}\n`)
    process.exit(1)
  }
}