// The plugin side of the machines door (core/machines-door-client.ts) against a fake daemon control route on localhost,
// and the token in a real apex credentials file in a temp folder: it survives a reopen, a locked store fails with a clear
// message and writes nothing, enabled false starts nothing. Also the state folder of the door's log.
// Temp directories only. Unofficial: not affiliated with or supported by OpenCode. Run with: bun test/machines-door-client.test.ts

import { afterAll, beforeAll, describe, expect, runAll, test } from "./machines-harness"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { CredFile, registeredCredFile, releaseRegisteredCredFile, setRegisteredCredFile } from "../core/cred-store"
import { doorStatus, ensureDoor, DOOR_SECRET, rotateDoorToken, startDoor, stopDoor, type DoorInputs, type DoorSettings } from "../core/machines-door-client"
import { machinesStateDir } from "../core/machines-core"
import { daemonPaths } from "../daemon/shared"

const VERSION = "9.9.9"
const PASS = "client-test-master-pass"
let dir = ""
let daemon: ReturnType<typeof Bun.serve>
let token = ""
const calls: Array<{ method: string; path: string; body: any }> = []
let doorState: Record<string, unknown> = { state: "stopped", port: null, route: null, restarts: 0, lastError: null }

const settings = (over: Partial<DoorSettings> = {}): DoorSettings => ({
  enabled: true,
  open: false,
  fixed: "names",
  fixedNames: [],
  tokenInQuery: true,
  ...over,
})
const inputs = (over: Partial<DoorSettings> = {}): DoorInputs => ({
  settings: settings(over),
  machines: { providers: {} },
  configDir: "",
  bundledWorker: "",
  server: { url: "http://127.0.0.1:1", username: "opencode", password: "x" },
  protectedNames: ["billing"],
})
const fileAt = (name = "creds.kdbx") =>
  new CredFile({ path: path.join(dir, name), password: PASS, createIfMissing: true, group: "credential-use", watch: false })
const storedToken = (file: CredFile) => file.read((kdbx) => kdbx.get(DOOR_SECRET)?.password)

describe("door client", () => {
  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "apex-door-client-"))
    token = "daemon-control-token-" + "a".repeat(20)
    daemon = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(request) {
        const url = new URL(request.url)
        if (request.headers.get("authorization") !== `Bearer ${token}`) return Response.json({ error: "unauthorized" }, { status: 401 })
        const body: any = request.method === "POST" ? await request.json().catch(() => ({})) : {}
        calls.push({ method: request.method, path: url.pathname, body })
        if (url.pathname === "/v1/health") return Response.json({ ok: true, version: VERSION, pid: process.pid, startedAt: 1 })
        if (url.pathname === "/v1/machines-door" && request.method === "GET") return Response.json(doorState)
        if (url.pathname === "/v1/machines-door/start") {
          doorState = { state: "running", port: 4444, route: "door-x", restarts: 0, lastError: null, publicUrl: body.payload.publicUrl }
          return Response.json(doorState)
        }
        if (url.pathname === "/v1/machines-door/rotate") return Response.json({ ...doorState, rotated: true })
        if (url.pathname === "/v1/machines-door/stop") {
          doorState = { state: "stopped", port: null, route: null, restarts: 0, lastError: null }
          return Response.json(doorState)
        }
        return Response.json({ error: "not found" }, { status: 404 })
      },
    })
    const paths = daemonPaths(dir)
    fs.writeFileSync(paths.info, JSON.stringify({ pid: process.pid, port: daemon.port, token, version: VERSION, startedAt: 1 }), { mode: 0o600 })
  })

  afterAll(() => {
    daemon.stop(true)
    fs.rmSync(dir, { recursive: true, force: true })
  })

  const opts = (file: CredFile | null) => ({ version: VERSION, paths: daemonPaths(dir), credentials: file })

  test("doorStatus reads the daemon's door state", async () => {
    doorState = { state: "stopped", port: null, route: null, restarts: 0, lastError: null }
    const view = await doorStatus(opts(null))
    expect(view.state).toBe("stopped")
  })

  test("enabled false: ensureDoor does nothing and returns null, the daemon is not asked to start", async () => {
    calls.length = 0
    const file = fileAt("off.kdbx")
    expect(await ensureDoor(inputs({ enabled: false }), opts(file))).toBe(null)
    expect(calls.some((call) => call.path.startsWith("/v1/machines-door"))).toBe(false)
    expect(await storedToken(file)).toBe(undefined)
  })

  test("enabled true: starts the door with the token from the store, which is created and kept", async () => {
    calls.length = 0
    doorState = { state: "stopped", port: null, route: null, restarts: 0, lastError: null }
    const file = fileAt("on.kdbx")
    const view = await ensureDoor(inputs(), opts(file))
    expect(view?.state).toBe("running")
    const start = calls.find((call) => call.path === "/v1/machines-door/start")!
    const stored = await storedToken(file)
    expect(typeof stored).toBe("string")
    expect(start.body.payload.token).toBe(stored)
    expect(start.body.publish).toBe(true)
    expect(start.body.payload.policy.protectedNames).toEqual(["billing"])
    // Reopened: the same token is there (it survives a restart of apex).
    const reopened = fileAt("on.kdbx")
    expect(await storedToken(reopened)).toBe(stored)
    // A second start uses the same stored token.
    calls.length = 0
    await startDoor(inputs(), opts(reopened))
    expect(calls.find((call) => call.path === "/v1/machines-door/start")!.body.payload.token).toBe(stored)
  })

  test("a locked or absent store: startDoor fails with a clear message, writes nothing, asks the daemon nothing", async () => {
    calls.length = 0
    let message = ""
    try {
      await startDoor(inputs(), opts(null))
    } catch (cause) {
      message = (cause as Error).message
    }
    expect(message.includes("locked or not open")).toBe(true)
    expect(calls.some((call) => call.path === "/v1/machines-door/start")).toBe(false)
    // A file that cannot be opened (wrong password) is the same clear error, and nothing is written.
    const wrong = new CredFile({ path: path.join(dir, "on.kdbx"), password: "not-the-password", createIfMissing: false, group: "credential-use", watch: false })
    let wrongMessage = ""
    try {
      await rotateDoorToken(opts(wrong))
    } catch (cause) {
      wrongMessage = (cause as Error).message
    }
    expect(wrongMessage.includes("locked or not open")).toBe(true)
    expect(calls.some((call) => call.path === "/v1/machines-door/rotate")).toBe(false)
    expect(await storedToken(fileAt("on.kdbx"))).not.toBe("not-the-password")
  })

  test("rotate: the stored token changes, and the daemon is told the same new token", async () => {
    calls.length = 0
    const file = fileAt("on.kdbx")
    const before = await storedToken(file)
    const view = await rotateDoorToken(opts(file))
    expect(view.state).toBe("running")
    const after = await storedToken(file)
    expect(after).not.toBe(before)
    expect(calls.find((call) => call.path === "/v1/machines-door/rotate")!.body.token).toBe(after)
  })

  test("stop: the daemon ends the door", async () => {
    calls.length = 0
    const view = await stopDoor(opts(null))
    expect(view.state).toBe("stopped")
    expect(calls.some((call) => call.path === "/v1/machines-door/stop")).toBe(true)
  })

  test("open mode needs no token: nothing is read from or written to the store", async () => {
    calls.length = 0
    const view = await startDoor(inputs({ open: true, tokenInQuery: false }), opts(null))
    expect(view.state).toBe("running")
    const start = calls.find((call) => call.path === "/v1/machines-door/start")!
    expect(start.body.payload.token).toBe(undefined)
    await stopDoor(opts(null))
  })

  // The plugin's default path: no `credentials` option, the directory picks the file cred.ts registered for it.
  const DIR_A = "/apex-test/dir-a"
  const DIR_B = "/apex-test/dir-b"
  const DIR_C = "/apex-test/dir-c"
  const dirOpts = (directory: string) => ({ version: VERSION, paths: daemonPaths(dir), directory })
  const lockedMessage = async (run: () => Promise<unknown>): Promise<string> => {
    try {
      await run()
    } catch (cause) {
      return (cause as Error).message
    }
    return ""
  }

  test("the plugin's default: the token is stored in the file registered for its directory", async () => {
    calls.length = 0
    doorState = { state: "stopped", port: null, route: null, restarts: 0, lastError: null }
    const file = fileAt("default-a.kdbx")
    setRegisteredCredFile(DIR_A, file)
    try {
      await startDoor(inputs(), dirOpts(DIR_A))
      const stored = await storedToken(file)
      expect(typeof stored).toBe("string")
      expect(calls.find((call) => call.path === "/v1/machines-door/start")!.body.payload.token).toBe(stored)
    } finally {
      releaseRegisteredCredFile(DIR_A, file)
    }
  })

  test("two directories: each uses its own file; disposing B leaves A unchanged and locks B", async () => {
    const fileA = fileAt("two-a.kdbx")
    const fileB = fileAt("two-b.kdbx")
    setRegisteredCredFile(DIR_A, fileA)
    setRegisteredCredFile(DIR_B, fileB)
    try {
      await startDoor(inputs(), dirOpts(DIR_A))
      await startDoor(inputs(), dirOpts(DIR_B))
      const tokenA = await storedToken(fileA)
      const tokenB = await storedToken(fileB)
      expect(typeof tokenA).toBe("string")
      expect(tokenA).not.toBe(tokenB)
      await rotateDoorToken(dirOpts(DIR_B))
      expect(await storedToken(fileA)).toBe(tokenA)
      expect(await storedToken(fileB)).not.toBe(tokenB)
      releaseRegisteredCredFile(DIR_B, fileB)
      const tokenB2 = await storedToken(fileB)
      const message = await lockedMessage(() => rotateDoorToken(dirOpts(DIR_B)))
      expect(message.includes("locked or not open")).toBe(true)
      expect(await storedToken(fileB)).toBe(tokenB2)
      await rotateDoorToken(dirOpts(DIR_A))
      expect(await storedToken(fileA)).not.toBe(tokenA)
    } finally {
      releaseRegisteredCredFile(DIR_A, fileA)
      releaseRegisteredCredFile(DIR_B, fileB)
    }
  })

  test("a reload: the new file is used, and the old file's finalizer does not remove the new entry", async () => {
    const old = fileAt("reload-old.kdbx")
    const fresh = fileAt("reload-new.kdbx")
    setRegisteredCredFile(DIR_A, old)
    setRegisteredCredFile(DIR_A, fresh)
    releaseRegisteredCredFile(DIR_A, old)
    expect(registeredCredFile(DIR_A) === fresh).toBe(true)
    await rotateDoorToken(dirOpts(DIR_A))
    expect(typeof (await storedToken(fresh))).toBe("string")
    expect(await storedToken(old)).toBe(undefined)
    releaseRegisteredCredFile(DIR_A, fresh)
    expect(registeredCredFile(DIR_A) === null).toBe(true)
  })

  test("module off for a directory: no file is registered, so the door says locked and the daemon is not asked", async () => {
    calls.length = 0
    expect(registeredCredFile(DIR_C) === null).toBe(true)
    const message = await lockedMessage(() => startDoor(inputs(), dirOpts(DIR_C)))
    expect(message.includes("locked or not open")).toBe(true)
    expect(calls.some((call) => call.path === "/v1/machines-door/start")).toBe(false)
  })

  test("the door's log lives in apex's state folder under OpenCode's state directory", () => {
    expect(machinesStateDir({ XDG_STATE_HOME: "/xdg/state" } as NodeJS.ProcessEnv, "/home/u")).toBe("/xdg/state/opencode/machines")
    expect(machinesStateDir({} as NodeJS.ProcessEnv, "/home/u")).toBe("/home/u/.local/state/opencode/machines")
  })
})

await runAll()
