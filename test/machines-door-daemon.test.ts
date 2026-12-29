// The provisioning door through the REAL daemon control route and the REAL plugin client: the apex daemon runs as a
// process in a temp APEX_DAEMON_HOME (ensureDaemon), the door's token lives in a real apex credentials file, and the
// door child runs machines/door/main.ts. No fake daemon, no fake door. Temp directories and localhost only.
// Unofficial: not affiliated with or supported by OpenCode. Run with: bun test/machines-door-daemon.test.ts

import { afterAll, beforeAll, describe, expect, runAll, test } from "./machines-harness"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { CredFile } from "../core/cred-store"
import { DOOR_SECRET, doorStatus, rotateDoorToken, startDoor, stopDoor, type DoorClientOptions, type DoorInputs, type DoorSettings } from "../core/machines-door-client"
import { ensureDaemon } from "../core/daemon-client"
import { daemonPaths } from "../daemon/shared"
import pkg from "../package.json"

const PASS = "daemon-door-test-master-pass"
const WORKER = path.resolve(import.meta.dir, "../machines/worker/main.ts")
const PUBLIC = "https://door.example.test"

let root = ""
let paths = daemonPaths("/nonexistent")
let file: CredFile
let opts: DoorClientOptions
let port = 0

const settings = (over: Partial<DoorSettings> = {}): DoorSettings => ({
  enabled: true,
  publicUrl: PUBLIC,
  open: false,
  fixed: "names",
  fixedNames: [],
  tokenInQuery: false,
  ...over,
})
const inputs = (over: Partial<DoorSettings> = {}): DoorInputs => ({
  settings: settings(over),
  machines: { providers: {} },
  configDir: root,
  stateDir: path.join(root, "state"),
  bundledWorker: WORKER,
  server: { url: "http://127.0.0.1:9", username: "opencode", password: "not-used" },
  protectedNames: [],
})
const tokenInStore = () => file.read((kdbx) => kdbx.get(DOOR_SECRET)?.password || undefined)
/** A join that needs the token: with fixed=1 and no fixed name allowed it is refused (403) before any invite, so no OpenCode server is needed. */
const probe = (p: number, authorization?: string) =>
  fetch(`http://127.0.0.1:${p}/ree/join?name=lab&fixed=1`, { headers: authorization ? { authorization } : {}, redirect: "manual" })
const manifest = (p: number) => fetch(`http://127.0.0.1:${p}/ree/worker.json`, { redirect: "manual" })

describe("door through the real daemon", () => {
  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "apex-door-daemon-"))
    paths = daemonPaths(path.join(root, "daemon"))
    file = new CredFile({ path: path.join(root, "creds.kdbx"), password: PASS, createIfMissing: true, group: "apex", watch: false })
    opts = { version: pkg.version, paths, credentials: file }
  }, 60_000)

  afterAll(async () => {
    try {
      const info = JSON.parse(fs.readFileSync(paths.info, "utf8")) as { pid: number }
      process.kill(info.pid, "SIGTERM")
    } catch {
      // the daemon is not running
    }
    await new Promise((resolve) => setTimeout(resolve, 1000))
    fs.rmSync(root, { recursive: true, force: true })
  }, 30_000)

  test("start: the door listens, its token is in the store and in no answer, and the daemon keeps it in its 0600 file", async () => {
    const view = await startDoor(inputs(), opts)
    expect(view.state).toBe("running")
    expect(typeof view.port).toBe("number")
    port = view.port!
    const token = await tokenInStore()
    expect(typeof token).toBe("string")
    expect((await probe(port, `Bearer ${token}`)).status).toBe(403)
    expect((await probe(port)).status).toBe(401)
    expect((await manifest(port)).status).toBe(200)
    expect(JSON.stringify(view).includes(token!)).toBe(false)
    expect(JSON.stringify(await doorStatus(opts)).includes(token!)).toBe(false)
    expect(fs.readFileSync(paths.machinesDoor, "utf8").includes(token!)).toBe(true)
    expect((fs.statSync(paths.machinesDoor).mode & 0o777).toString(8)).toBe("600")
  }, 120_000)

  test("status: the daemon reports the same running door", async () => {
    const status = await doorStatus(opts)
    expect(status.state).toBe("running")
    expect(status.port).toBe(port)
  })

  test("rotate: a new token, the same port, the old token refused and the new one accepted", async () => {
    const before = await tokenInStore()
    const view = await rotateDoorToken(opts)
    expect(view.state).toBe("running")
    expect(view.port).toBe(port)
    const after = await tokenInStore()
    expect(after).not.toBe(before)
    expect((await probe(port, `Bearer ${before}`)).status).toBe(401)
    expect((await probe(port, `Bearer ${after}`)).status).toBe(403)
    expect(JSON.stringify(view).includes(after!)).toBe(false)
  }, 120_000)

  test("open: a door without a token starts, answers without one, and stop removes the daemon's file", async () => {
    await stopDoor(opts)
    expect(fs.existsSync(paths.machinesDoor)).toBe(false)
    const view = await startDoor(inputs({ open: true }), opts)
    expect(view.state).toBe("running")
    expect((await manifest(view.port!)).status).toBe(200)
    const stopped = await stopDoor(opts)
    expect(stopped.state).toBe("stopped")
    expect(fs.existsSync(paths.machinesDoor)).toBe(false)
  }, 120_000)

  test("the daemon killed with SIGKILL takes its door down: the port refuses within 2 s; a new daemon restores the door on that port", async () => {
    const view = await startDoor(inputs(), opts)
    const doorPort = view.port!
    const info = JSON.parse(fs.readFileSync(paths.info, "utf8")) as { pid: number }
    // The daemon that this test started, in its temp home: nothing else is signalled.
    process.kill(info.pid, "SIGKILL")
    const started = Date.now()
    let refused = false
    while (Date.now() - started < 2000) {
      try {
        await manifest(doorPort)
        await new Promise((resolve) => setTimeout(resolve, 50))
      } catch {
        refused = true
        break
      }
    }
    expect(refused).toBe(true)
    // A new daemon on the same home brings the door back on the same port.
    await ensureDaemon({ version: pkg.version, paths, spawn: true })
    let restored = await doorStatus(opts)
    const deadline = Date.now() + 60_000
    while (restored.state !== "running" && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 200))
      restored = await doorStatus(opts)
    }
    expect(restored.state).toBe("running")
    expect(restored.port).toBe(doorPort)
    expect((await manifest(doorPort)).status).toBe(200)
  }, 120_000)
})

await runAll()
