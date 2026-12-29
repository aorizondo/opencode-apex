// The door's start through the real halves, with nothing in between: the cred module registers the open credentials
// file of a directory (cred.ts), then the machines module, with that plugin context, starts the door through its own
// default door client (machines.ts daemonDoor -> core/machines-door-client.ts). Only the daemon is faked: a control
// route on localhost, found through a daemon info file in a temp home. Proves that start takes its token from the file
// of the same directory, and that another directory (no file registered) gets the locked error and asks the daemon
// nothing. Temp folders only. Unofficial: not affiliated with or supported by OpenCode.
// Tests only, run with: bun test/machines-door-wiring.test.ts

import { describe, expect, runAll, test } from "./machines-harness"
import { Effect } from "effect"
import type { Scope } from "effect"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { daemonPaths } from "../daemon/shared"

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const PASS = "wiring-test-master-pass"
const VERSION = "9.9.9"
const daemonHome = fs.mkdtempSync(path.join(os.tmpdir(), "apex-door-wiring-daemon-"))
process.env.APEX_DAEMON_HOME = daemonHome
process.env.APEX_TEST_KDBX_PW = PASS

const { register: credRegister } = await import(`${APEX}/cred.ts`)
const { registeredCredFile } = await import(`${APEX}/core/cred-store.ts`)
const { DOOR_SECRET } = await import(`${APEX}/core/machines-door-client.ts`)
const { register: machinesRegister, MACHINE_WORKER } = await import(`${APEX}/machines.ts`)

/** The daemon's control route: records every start with the token it was given. */
const token = "daemon-control-token-" + "b".repeat(20)
const starts: Array<{ token?: string }> = []
const daemon = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(request) {
    const url = new URL(request.url)
    if (request.headers.get("authorization") !== `Bearer ${token}`) return Response.json({ error: "unauthorized" }, { status: 401 })
    const body: any = request.method === "POST" ? await request.json().catch(() => ({})) : {}
    if (url.pathname === "/v1/health") return Response.json({ ok: true, version: VERSION, pid: process.pid, startedAt: 1 })
    if (url.pathname === "/v1/machines-door" && request.method === "GET")
      return Response.json({ state: "stopped", port: null, route: null, restarts: 0, lastError: null })
    if (url.pathname === "/v1/machines-door/start") {
      starts.push({ token: body.payload?.token })
      return Response.json({ state: "running", port: 4444, route: "door-x", restarts: 0, lastError: null, publicUrl: "https://door.example.test" })
    }
    return Response.json({ error: "not found" }, { status: 404 })
  },
})
fs.writeFileSync(daemonPaths(daemonHome).info, JSON.stringify({ pid: process.pid, port: daemon.port, token, version: VERSION, startedAt: 1 }), { mode: 0o600 })

const folder = (name: string) => fs.mkdtempSync(path.join(os.tmpdir(), `apex-door-wiring-${name}-`))
const withFile = folder("with-file") // the directory the cred module registers a credentials file for
const without = folder("without-file") // a directory with no file registered
const configDir = folder("config")
const stateDir = folder("state")

/** The plugin context the cred module needs (as its own test builds it). */
const credCtx = (directory: string): any => ({
  storage: { get: () => Effect.succeed({}), set: () => Effect.void },
  session: { hook: () => Effect.void },
  tool: { transform: () => Effect.void },
  location: { directory },
})

/** The plugin context the machines module needs: the tools it adds are recorded per context. */
const machinesCtx = (directory: string) => {
  const added: any[] = []
  const ctx: any = {
    location: { directory },
    skill: { transform: () => Effect.void },
    tool: { transform: (fn: (editor: { add: (def: any) => void }) => void) => Effect.sync(() => fn({ add: (def: any) => added.push(def) })), reload: () => Effect.void },
    session: { get: () => Effect.sync(() => ({})), hook: () => Effect.void },
  }
  return { ctx, added }
}

const machinesOptions = (directory: string) => ({
  // The machines block as the module reads it: the door on, the server named.
  config: { providers: {}, server: { url: "http://127.0.0.1:4096" }, door: { enabled: true, open: false, fixed: "names", fixedNames: [], tokenInQuery: true } },
  version: VERSION,
  configDir,
  stateDir,
  confirmDestroy: true,
  flag: async () => "on" as const,
  retryMs: [0],
  bundledWorker: MACHINE_WORKER,
  directory,
})

const waitFor = async (ok: () => boolean, ms = 3000) => {
  for (let waited = 0; waited < ms && !ok(); waited += 20) await new Promise((resolve) => setTimeout(resolve, 20))
  return ok()
}

describe("the door's start through the cred file and the machines module", () => {
  test("start takes its token from the file of its own directory; another directory is locked and asks the daemon nothing", async () => {
    const withTools = machinesCtx(withFile)
    const withoutTools = machinesCtx(without)
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          yield* credRegister(credCtx(withFile), { enabled: true, minLength: 6, group: "apex", approval: { minutes: 15, uses: 0 }, kdbx: { enabled: true, path: path.join(withFile, "c.kdbx"), password: "env:APEX_TEST_KDBX_PW", keyFile: "", createIfMissing: true, watch: false } }) as Effect.Effect<void, never, Scope.Scope>
          yield* machinesRegister(withTools.ctx, machinesOptions(withFile)) as Effect.Effect<void, never, Scope.Scope>
          yield* machinesRegister(withoutTools.ctx, machinesOptions(without)) as Effect.Effect<void, never, Scope.Scope>
          yield* Effect.promise(async () => {
            await waitFor(() => withTools.added.length > 0 && withoutTools.added.length > 0)
            const start = (added: any[]) => Effect.runPromise(added.find((def) => def.name === "apex_machine_door").execute({ action: "start" }, { sessionID: "s1", agent: "build" })) as Promise<{ output: any }>
            expect(withTools.added.some((def) => def.name === "apex_machine_door")).toBe(true)

            const withResult = (await start(withTools.added)).output
            expect(withResult).toMatchObject({ ok: true, state: "running" })
            const stored = await registeredCredFile(withFile)!.read((kdbx: any) => kdbx.get(DOOR_SECRET)?.password)
            expect(typeof stored).toBe("string")
            expect(starts.at(-1)?.token).toBe(stored)
            expect(fs.existsSync(path.join(withFile, "c.kdbx"))).toBe(true)

            const before = starts.length
            const withoutResult = (await start(withoutTools.added)).output
            expect(withoutResult).toMatchObject({ ok: false })
            expect(String(withoutResult.message)).toContain("locked or not open")
            expect(starts.length).toBe(before)
            expect(fs.existsSync(path.join(without, "c.kdbx"))).toBe(false)
          })
        }) as Effect.Effect<void, never, never>,
      ),
    )
    daemon.stop(true)
    for (const dir of [withFile, without, configDir, stateDir, daemonHome]) fs.rmSync(dir, { recursive: true, force: true })
  }, 60_000)
})

await runAll()
