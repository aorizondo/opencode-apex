/**
 * `--machines` of web-serve.ts: the machines block of the preview's configuration (docs/MACHINES.md) and the mock host's settings.
 * Two providers on the simulated host (machines/mock/host.ts), three environments, one of them slow to come up, and the door on
 * 127.0.0.1 with a public address that is local (no tunnel). Every name and value is invented and lives in the preview's folders.
 */
import { existsSync, readFileSync, readdirSync } from "node:fs"
import { createServer } from "node:net"
import { join } from "node:path"
import { daemonHome, daemonPaths } from "../daemon/shared.js"

/** The environment whose `up` waits (APEX_MOCK_SLOW=name=ms, read by machines/mock/host.ts): busy shows in the panel meanwhile. */
export const SLOW_ENVIRONMENT = "demo3"
export const SLOW_MS = 8000

/** The variable the demo machine receives (cred.env.machines): a stored FAKE value, see web-serve.ts. */
export const DEMO_VARIABLE = "DEMO_TOKEN"

/** A free port on 127.0.0.1, picked before the server starts. */
export function freePort(): Promise<number> {
  return new Promise<number>((done, fail) => {
    const probe = createServer()
    probe.once("error", fail)
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address()
      probe.close(() => (address && typeof address === "object" ? done(address.port) : fail(new Error("no port"))))
    })
  })
}

/** The machines block of the preview's configuration. `plugin` is the checkout; `doorPort` is the door's port on 127.0.0.1. */
export function machinesBlock(plugin: string, doorPort: number) {
  const host = (step: string) => ({ exec: [process.execPath, join(plugin, "machines/mock/host.ts"), step, "{{name}}"] })
  const joined = { stdin: "{{join?}}" }
  const provider = () => ({
    create: { ...host("create"), ...joined, capture: "json" },
    connect: { ...host("connect"), ...joined },
    suspend: host("suspend"),
    destroy: host("destroy"),
    onlineTimeoutMs: 20000,
  })
  return {
    // mock-b: the second provider, offered for a machine that was never started (demo2).
    providers: { mock: provider(), "mock-b": provider() },
    environments: {
      demo1: { provider: "mock" },
      demo2: { provider: "mock" },
      [SLOW_ENVIRONMENT]: { provider: "mock" },
    },
    door: { enabled: true, host: "127.0.0.1", port: doorPort, publicUrl: `http://127.0.0.1:${doorPort}` },
  }
}

/** The environment of the mock host's process: the slow `up` of SLOW_ENVIRONMENT. */
export const mockEnvironment = () => ({ APEX_MOCK_SLOW: `${SLOW_ENVIRONMENT}=${SLOW_MS}` })

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
const cmdlineOf = (pid: number): string => {
  try {
    return readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").join(" ")
  } catch {
    return ""
  }
}
const pause = (ms: number) => new Promise<void>((done) => setTimeout(done, ms))
/** Waits until `pid` is gone, up to `ms`. Returns whether it is gone. */
const gone = async (pid: number, ms: number): Promise<boolean> => {
  for (let waited = 0; alive(pid) && waited < ms; waited += 100) await pause(100)
  return !alive(pid)
}

/**
 * Stops what this preview started and nothing else, before its folder is deleted. Returns the names it stopped.
 *  - The apex daemon under the preview's own state folder: its info file (daemon.json), /v1/shutdown with that file's token
 *    (short timeout), then SIGTERM to the pid of that same file only when that pid is this checkout's daemon/main.ts.
 *    No info file: nothing. The token is never printed.
 *  - The mock workers (machines/worker/main.ts, started by machines/mock/host.ts `connect`): one per host folder under the
 *    preview's hosts folder, the pid in its worker.pid. SIGTERM only when that pid is this checkout's worker.
 * `env` is the preview's child environment: the daemon folder is derived from it (daemonHome), never from the caller's.
 */
export async function stopPreviewProcesses(args: { root: string; plugin: string; env: NodeJS.ProcessEnv }): Promise<string[]> {
  const stopped: string[] = []
  const info = daemonPaths(daemonHome(args.env, join(args.root, "home"))).info
  let parsed: { pid?: unknown; port?: unknown; token?: unknown } = {}
  try {
    parsed = JSON.parse(readFileSync(info, "utf8"))
  } catch {
    // No daemon of this preview: nothing to stop.
  }
  if (typeof parsed.port === "number" && typeof parsed.token === "string") {
    await fetch(`http://127.0.0.1:${parsed.port}/v1/shutdown`, {
      method: "POST",
      headers: { authorization: `Bearer ${parsed.token}`, "content-type": "application/json" },
      body: "{}",
      signal: AbortSignal.timeout(2000),
    }).catch(() => undefined)
  }
  if (typeof parsed.pid === "number" && Number.isInteger(parsed.pid) && parsed.pid > 0) {
    const pid = parsed.pid
    if (!(await gone(pid, 3000)) && cmdlineOf(pid).includes(`${args.plugin}/daemon/main.ts`)) process.kill(pid, "SIGTERM")
    if (await gone(pid, 2000)) stopped.push(`daemon ${pid}`)
  }
  const hosts = join(args.root, "hosts")
  if (existsSync(hosts)) {
    for (const name of readdirSync(hosts)) {
      let pid = NaN
      try {
        pid = Number(readFileSync(join(hosts, name, "worker.pid"), "utf8"))
      } catch {
        continue
      }
      if (!Number.isInteger(pid) || pid <= 0 || !alive(pid)) continue
      if (!cmdlineOf(pid).includes(`${args.plugin}/machines/worker/main.ts`)) continue
      process.kill(pid, "SIGTERM")
      if (await gone(pid, 3000)) stopped.push(`worker ${name} ${pid}`)
    }
  }
  return stopped
}
