// The lifecycle of the machines against a fake OpenCode home: a loopback server that answers the machine API and runs
// the home's side of the link handshake, with the mock hosts of machines/mock as the providers. Each test works in its
// own throwaway folder. No network beyond loopback. Unofficial: not affiliated with or supported by OpenCode.
// Tests only, run with: bun test/machines-manager.test.ts

import { afterAll, beforeAll, describe, expect, runAll, test } from "./machines-harness"
import { randomBytes } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { checkMachineName, createManager, machinesConfigOf, MachinesError, type Action, type Manager, type ManagerOptions, type MachinesConfig, type Provider } from "../machines/manager"
import { runCommand } from "../machines/manager/actions"

/** The `machines` block as a JSON file, read the way apex reads the block of its config (machinesConfigOf). */
const loadMachinesConfig = (file: string): MachinesConfig => {
  let parsed: unknown
  try {
    parsed = JSON.parse(fs.readFileSync(file, "utf8"))
  } catch {
    throw new MachinesError("config", `cannot read ${file}`)
  }
  return machinesConfigOf(parsed)
}
import { spawn } from "node:child_process"

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
import { CipherState, generateKeyPair, handshake, type Handshake } from "../machines/worker/noise"
import { generateSeed, identityFromSeed } from "../machines/worker/link"

const MOCK = path.resolve(import.meta.dir, "../machines/mock/host.ts")
const WORKER = path.resolve(import.meta.dir, "../machines/worker/main.ts")
const PROLOGUE = new TextEncoder().encode("opencode-link-v1")
const HOME_PREFIX = new TextEncoder().encode("opencode-link-v1/home:")
const EMPTY = new Uint8Array(0)
const text = (value: string) => new TextEncoder().encode(value)

const root = fs.mkdtempSync(path.join(os.tmpdir(), "apex-machines-manager-"))
const mockRoot = path.join(root, "hosts")
const stateDir = path.join(root, "state")
fs.mkdirSync(stateDir, { mode: 0o755 })
fs.chmodSync(stateDir, 0o755)

/** The home: it mints invites, answers the machine API and completes the handshake the worker starts. */
const homeKey = identityFromSeed(generateSeed())
interface ConnectionData {
  stage: number
  handshake?: Handshake
  send?: CipherState
  name?: string
  key?: string
}
const invites = new Map<string, { readonly name: string }>()
const issued = new Map<string, number>()
const paired = new Map<string, string>()
const online = new Set<string>()
let port = 0
const server = Bun.serve<ConnectionData>({
  hostname: "127.0.0.1",
  port: 0,
  fetch(request, bunServer) {
    const url = new URL(request.url)
    if (url.pathname === "/api/experimental/machine/link") {
      return bunServer.upgrade(request, { data: { stage: 0 } }) ? undefined : new Response("no", { status: 400 })
    }
    if (url.pathname === "/api/experimental/machine" && request.method === "GET")
      return Response.json({
        data: [...new Set([...issued.keys()])].map((id) => ({
          id,
          status: { type: online.has(id) ? "online" : "offline" },
        })),
      })
    if (url.pathname === "/api/experimental/machine" && request.method === "POST")
      return (async () => {
        const body = (await request.json()) as { name: string }
        const secret = randomBytes(32)
        invites.set(secret.toString("base64url"), { name: body.name })
        issued.set(body.name, (issued.get(body.name) ?? 0) + 1)
        const join = "ocjoin_" + Buffer.from(JSON.stringify({
          v: 1,
          home: Buffer.from(homeKey.publicKey).toString("base64url"),
          secret: secret.toString("base64url"),
          expires: Date.now() + 3_600_000,
          reach: [{ type: "url", url: `ws://127.0.0.1:${port}/api/experimental/machine/link` }],
        })).toString("base64url")
        return Response.json({ data: { join, expires: Date.now() + 3_600_000 } })
      })()
    const removed = /^\/api\/experimental\/machine\/([^/]+)$/.exec(url.pathname)
    if (removed && request.method === "DELETE") {
      issued.delete(decodeURIComponent(removed[1]!))
      online.delete(decodeURIComponent(removed[1]!))
      return Response.json({})
    }
    return new Response("not found", { status: 404 })
  },
  websocket: {
    message(ws, raw) {
      const bytes = typeof raw === "string" ? new TextEncoder().encode(raw) : new Uint8Array(raw)
      const data = ws.data
      if (data.stage === 0) {
        // The worker's first message: the responder answers with its key and the home's signature.
        const serverStatic = generateKeyPair()
        const responder = handshake({ initiator: false, prologue: PROLOGUE, static: serverStatic })
        responder.read(bytes)
        // The home signs its own static key, which the worker checks against the hash of the first two messages.
        const signature = homeKey.sign(new Uint8Array([...HOME_PREFIX, ...serverStatic.publicKey, ...responder.hash]))
        data.handshake = responder
        ws.send(responder.write(new Uint8Array([...homeKey.publicKey, ...signature])))
        data.stage = 1
        return
      }
      if (data.stage === 1 && data.handshake) {
        // The worker's last handshake message: its key, its signature, a flag and the join secret.
        const payload = data.handshake.read(bytes)
        const flag = payload[96]
        const machineKey = Buffer.from(payload.subarray(0, 32)).toString("base64url")
        let name = paired.get(machineKey)
        if (flag === 1) {
          const invite = invites.get(Buffer.from(payload.subarray(97, 129)).toString("base64url"))
          if (!invite) return ws.close()
          name = invite.name
          paired.set(machineKey, name)
          invites.delete(Buffer.from(payload.subarray(97, 129)).toString("base64url"))
        }
        if (!name) return ws.close()
        const [send] = data.handshake.split()
        data.send = send
        data.name = name
        data.key = machineKey
        online.add(name)
        ws.send(send.encrypt(EMPTY, text(name)))
        data.stage = 2
      }
    },
    close(ws) {
      if (ws.data.name) online.delete(ws.data.name)
    },
  },
})
port = server.port!

const config = (): MachinesConfig => ({
  server: { url: `http://127.0.0.1:${port}` },
  providers: {
    mock: {
      create: { exec: [process.execPath, MOCK, "create", "{{name}}"], stdin: "{{join}}", capture: "json" },
      connect: { exec: [process.execPath, MOCK, "connect", "{{name}}"], stdin: "{{join?}}" },
      suspend: { exec: [process.execPath, MOCK, "suspend", "{{name}}"] },
      destroy: { exec: [process.execPath, MOCK, "destroy", "{{name}}"] },
      onlineTimeoutMs: 30_000,
    },
    leaky: {
      create: { exec: ["sh", "-c", "cat >&2; echo hello-redact >&2; exit 1"], stdin: "{{join}}" },
    },
  },
})

const env = { ...process.env, APEX_MOCK_ROOT: mockRoot }
const makeManager = (extra: Partial<Parameters<typeof createManager>[0]> = {}) =>
  createManager({ config: config(), root, workerPath: WORKER, stateDir, env, ...extra })
const manager = makeManager()

const statusOf = async (name: string) => {
  const list = (await (await fetch(`http://127.0.0.1:${port}/api/experimental/machine`)).json()) as { data: Array<{ id: string; status: { type: string } }> }
  return list.data.find((entry) => entry.id === name)?.status.type
}
const waitFor = async (predicate: () => Promise<boolean> | boolean, ms = 20_000) => {
  const deadline = Date.now() + ms
  while (!(await predicate()) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 100))
  return predicate()
}

afterAll(async () => {
  for (const name of ["m-one", "m-two", "m-three", "m-four"]) await manager.destroy(name).catch(() => {})
  server.stop(true)
  fs.rmSync(root, { recursive: true, force: true })
})

describe("names and config", () => {
  test("every operation checks the machine name, before any network call", async () => {
    const error = (await manager.up("Bad_Name").catch((cause: unknown) => cause)) as MachinesError
    expect(error.code).toBe("invalid-name")
    expect(() => checkMachineName("local")).toThrow(MachinesError)
    expect((await manager.suspend("x").catch((cause: unknown) => cause)) as MachinesError).toMatchObject({ code: "invalid-name" })
    expect((await manager.destroy("Y").catch((cause: unknown) => cause)) as MachinesError).toMatchObject({ code: "invalid-name" })
  })

  test("a configuration file must name a server and providers", () => {
    const file = path.join(root, "bad.json")
    fs.writeFileSync(file, JSON.stringify({ server: {} }))
    expect(() => loadMachinesConfig(file)).toThrow(MachinesError)
    expect(() => loadMachinesConfig(path.join(root, "missing.json"))).toThrow(MachinesError)
    fs.writeFileSync(file, JSON.stringify({ providers: {} }))
    expect(loadMachinesConfig(file).server).toBeUndefined()
    fs.writeFileSync(file, JSON.stringify({ server: { url: "http://127.0.0.1:1" }, providers: {} }))
    expect(loadMachinesConfig(file).server?.url).toBe("http://127.0.0.1:1")
  })
})

describe("lifecycle with the mock hosts", () => {
  test("up creates, connects and waits until the server sees the machine online", async () => {
    const result = await manager.up("m-one", { provider: "mock" })
    expect(result).toMatchObject({ name: "m-one", provider: "mock", phase: "connected" })
    expect(result.binding.dir).toBe(path.join(mockRoot, "m-one"))
    expect(await statusOf("m-one")).toBe("online")
    expect(await manager.list()).toEqual([
      {
        name: "m-one",
        provider: "mock",
        phase: "connected",
        machine: "online",
        binding: result.binding,
        bindingKeys: ["dir", "home"],
      },
    ])
  }, 60_000)

  test("list also names what the file offers and nobody started, once", async () => {
    const offered = makeManager({ config: { ...config(), environments: { "m-one": { provider: "mock" }, "not-yet": { provider: "mock" } } } })
    const rows = await offered.list()
    expect(rows.map((row) => [row.name, row.phase])).toEqual([["m-one", "connected"], ["not-yet", "configured"]])
    expect(rows[1]).toMatchObject({ machine: "absent", binding: {}, bindingKeys: [] })
  }, 30_000)

  test("the state file is private, and its folder is made private even when it existed", () => {
    expect(fs.statSync(stateDir).mode & 0o777).toBe(0o700)
    expect(fs.statSync(path.join(stateDir, "state.json")).mode & 0o777).toBe(0o600)
  })

  test("suspend takes it offline, and up brings the same machine back", async () => {
    await manager.suspend("m-one")
    expect(await waitFor(async () => (await statusOf("m-one")) !== "online")).toBe(true)
    expect((await manager.list())[0]).toMatchObject({ phase: "suspended", machine: "offline" })
    await manager.up("m-one")
    expect(await statusOf("m-one")).toBe("online")
  }, 60_000)

  test("rejoin brings back a machine whose worker lost its identity", async () => {
    await manager.suspend("m-one")
    fs.rmSync(path.join(mockRoot, "m-one", "worker"), { recursive: true, force: true })
    await manager.up("m-one", { rejoin: true })
    expect(await statusOf("m-one")).toBe("online")
  }, 60_000)

  test("two operations at once on different names both keep their entries", async () => {
    const [two, three] = await Promise.all([
      manager.up("m-two", { provider: "mock" }),
      manager.up("m-three", { provider: "mock" }),
    ])
    expect(two.phase).toBe("connected")
    expect(three.phase).toBe("connected")
    const names = (await manager.list()).map((row) => row.name).sort()
    expect(names).toEqual(["m-one", "m-three", "m-two"])
  }, 90_000)

  test("two operations at once on one name create it once", async () => {
    await Promise.all([manager.up("m-four", { provider: "mock" }), manager.up("m-four", { provider: "mock" })])
    expect(issued.get("m-four")).toBe(1)
    expect((await manager.list()).filter((row) => row.name === "m-four")).toHaveLength(1)
  }, 90_000)

  test("the state is written under the lock, on every write", async () => {
    const locked: string[] = []
    const watched = makeManager({
      lock: (file, run) => {
        locked.push(path.basename(file))
        return run()
      },
    })
    await watched.suspend("m-four")
    expect(locked).toContain("state.json")
    await manager.up("m-four")
  }, 60_000)

  test("a lock that is held elsewhere stops the change, with a code", async () => {
    const busy = makeManager({ lock: () => { throw new MachinesError("state-locked", "held elsewhere") } })
    expect((await busy.suspend("m-two").catch((cause: unknown) => cause)) as MachinesError).toMatchObject({ code: "state-locked" })
  })

  test("destroy releases the machine, forgets it on the server and removes its folder", async () => {
    await manager.destroy("m-one")
    expect(await statusOf("m-one")).toBeUndefined()
    expect(fs.existsSync(path.join(mockRoot, "m-one"))).toBe(false)
    expect((await manager.list()).map((row) => row.name)).not.toContain("m-one")
  }, 60_000)
})

describe("errors", () => {
  test("a failing step names itself and quotes no join string or secret", async () => {
    const error = (await makeManager({ redact: (value) => value.replace("hello", "HELLO") }).up("leak-one", { provider: "leaky" }).catch(
      (cause: unknown) => cause,
    )) as MachinesError
    expect(error.code).toBe("step-failed")
    expect(error.step).toBe(1)
    expect(error.message).toContain("step 1")
    expect(error.message).toContain("exited with 1")
    expect(error.message).toContain("HELLO-redact")
    expect(error.message).not.toContain("ocjoin_")
  })

  test("a provider that is not configured or does not match is named as such", async () => {
    expect((await manager.up("m-five", { provider: "nope" }).catch((cause: unknown) => cause)) as MachinesError).toMatchObject({
      code: "unknown-provider",
    })
    expect((await manager.suspend("m-five").catch((cause: unknown) => cause)) as MachinesError).toMatchObject({ code: "not-found" })
    expect((await manager.destroy("m-six").catch((cause: unknown) => cause)) as MachinesError).toMatchObject({ code: "not-found" })
    expect((await manager.up("m-two", { provider: "leaky" }).catch((cause: unknown) => cause)) as MachinesError).toMatchObject({
      code: "provider-mismatch",
    })
  })
})

const MOCK_CREATE: Action = { exec: [process.execPath, MOCK, "create", "{{name}}"], stdin: "{{join}}", capture: "json" }
const MOCK_CONNECT: Action = { exec: [process.execPath, MOCK, "connect", "{{name}}"], stdin: "{{join?}}" }
const MOCK_SUSPEND: Action = { exec: [process.execPath, MOCK, "suspend", "{{name}}"] }
const MOCK_DESTROY: Action = { exec: [process.execPath, MOCK, "destroy", "{{name}}"] }
const mock = (extra: Partial<Provider> = {}): Provider => ({
  create: MOCK_CREATE,
  connect: MOCK_CONNECT,
  suspend: MOCK_SUSPEND,
  destroy: MOCK_DESTROY,
  onlineTimeoutMs: 30_000,
  ...extra,
})
const serverUrl = `http://127.0.0.1:${port}`
const withProviders = (providers: Record<string, Provider>, extra: Partial<ManagerOptions> = {}) =>
  createManager({ config: { server: { url: serverUrl }, providers }, root, workerPath: WORKER, stateDir, env, ...extra })
const stateOf = () => JSON.parse(fs.readFileSync(path.join(stateDir, "state.json"), "utf8")) as { environments: Record<string, any> }
const injectOp = (name: string, operation: Record<string, unknown> | undefined) => {
  const file = path.join(stateDir, "state.json")
  const state = JSON.parse(fs.readFileSync(file, "utf8"))
  if (operation) state.environments[name].op = operation
  else delete state.environments[name].op
  fs.writeFileSync(file, JSON.stringify(state))
}
const exitedPid = async () => {
  const child = spawn("true")
  await new Promise((resolve) => child.once("exit", resolve))
  return child.pid!
}
const rowOf = async (m: Manager, name: string, phase?: string) =>
  (await m.list()).find((row) => row.name === name && (phase === undefined || row.phase === phase))

describe("the binding is kept at every step", () => {
  const destroyLog = path.join(root, "destroy-binding.txt")
  const twoStep: Provider = {
    create: [
      { exec: ["sh", "-c", "echo '{\"id\":\"vm-1\"}'"], capture: "json" },
      { exec: ["sh", "-c", "echo step2 >&2; exit 1"] },
    ],
    destroy: { exec: ["sh", "-c", 'printf "%s" "$APEX_MACHINE_BINDING" > ' + destroyLog] },
  }

  test("a failed create keeps the id that step 1 captured, in phase creating", async () => {
    const m = withProviders({ "two-step": twoStep })
    const error = (await m.up("keep-one", { provider: "two-step" }).catch((cause: unknown) => cause)) as MachinesError
    expect(error).toMatchObject({ code: "step-failed", step: 2 })
    const row = await rowOf(m, "keep-one")
    expect(row).toMatchObject({ phase: "creating", bindingKeys: ["id"] })
    expect(row?.binding).toEqual({ id: "vm-1" })
  }, 60_000)

  test("destroy receives that id, and the entry is gone afterwards", async () => {
    const m = withProviders({ "two-step": twoStep })
    await m.destroy("keep-one")
    expect(fs.readFileSync(destroyLog, "utf8")).toContain('"id":"vm-1"')
    expect(await rowOf(m, "keep-one")).toBeUndefined()
  }, 60_000)
})

describe("a creating entry is retried; a destroy that fails halfway keeps its entry", () => {
  const flag = path.join(root, "flaky.flag")
  const guardFlag = path.join(root, "guard.flag")
  const providers = {
    flaky: mock({ create: [MOCK_CREATE, { exec: ["sh", "-c", `test -f ${flag}`] }] }),
    guarded: mock({ destroy: [{ exec: ["sh", "-c", `test -f ${guardFlag}`] }, MOCK_DESTROY] }),
  }

  test("up runs the create again, after a step failed; the id it had is kept", async () => {
    const m = withProviders(providers)
    const error = (await m.up("flaky-one", { provider: "flaky" }).catch((cause: unknown) => cause)) as MachinesError
    expect(error).toMatchObject({ code: "step-failed", step: 2 })
    expect(await rowOf(m, "flaky-one")).toMatchObject({ phase: "creating" })
    expect((await rowOf(m, "flaky-one"))?.binding.dir).toBe(path.join(mockRoot, "flaky-one"))
    fs.writeFileSync(flag, "")
    const result = await m.up("flaky-one")
    expect(result.phase).toBe("connected")
    expect(await statusOf("flaky-one")).toBe("online")
    await m.destroy("flaky-one")
  }, 120_000)

  test("a destroy that fails halfway keeps the entry with its binding; the machine stays on the server", async () => {
    const m = withProviders(providers)
    await m.up("guard-one", { provider: "guarded" })
    const error = (await m.destroy("guard-one").catch((cause: unknown) => cause)) as MachinesError
    expect(error).toMatchObject({ code: "step-failed", step: 1 })
    expect(await statusOf("guard-one")).toBe("online")
    expect(await rowOf(m, "guard-one")).toMatchObject({ phase: "connected" })
    fs.writeFileSync(guardFlag, "")
    await m.destroy("guard-one")
    expect(await statusOf("guard-one")).toBeUndefined()
    expect(await rowOf(m, "guard-one")).toBeUndefined()
  }, 120_000)
})

describe("two processes on one name", () => {
  test("an operation of a live process on the same host makes the name busy, for up and suspend", async () => {
    const sleeper = spawn("sleep", ["30"])
    try {
      const slow = { slow: mock({ create: [{ exec: ["sh", "-c", "sleep 1"] }, MOCK_CREATE] }) }
      const first = withProviders(slow, { pid: sleeper.pid })
      const second = withProviders(slow)
      const running = first.up("busy-one", { provider: "slow" })
      await sleep(400)
      const error = (await second.up("busy-one").catch((cause: unknown) => cause)) as MachinesError
      expect(error).toMatchObject({ code: "busy" })
      expect(error.message).toContain(`pid ${sleeper.pid} on`)
      expect(error.message).toContain("since ")
      expect((await second.suspend("busy-one").catch((cause: unknown) => cause)) as MachinesError).toMatchObject({ code: "busy" })
      expect((await running).phase).toBe("connected")
      expect(stateOf().environments["busy-one"].op).toBeUndefined()
      // Its worker keeps running until the host is destroyed: a test leaves no process behind.
      await first.destroy("busy-one")
    } finally {
      sleeper.kill("SIGKILL")
    }
  }, 120_000)

  test("an operation whose process died is taken over, with a line in the log", async () => {
    const lines: string[] = []
    const m = withProviders({ mock: mock() }, { logger: (line) => lines.push(line) })
    await m.up("dead-one", { provider: "mock" })
    injectOp("dead-one", { op: "suspend", pid: await exitedPid(), host: os.hostname(), startedAt: Date.now() })
    await m.suspend("dead-one")
    expect(lines.some((line) => line.includes("taking over the suspend of pid"))).toBe(true)
    expect(await rowOf(m, "dead-one")).toMatchObject({ phase: "suspended" })
    await m.up("dead-one")
    await m.destroy("dead-one")
  }, 120_000)

  test("an operation from another host, or older than its limits, is taken over", async () => {
    const sleeper = spawn("sleep", ["30"])
    try {
      const m = withProviders({ mock: mock() })
      await m.up("taken-one", { provider: "mock" })
      injectOp("taken-one", { op: "suspend", pid: sleeper.pid, host: "elsewhere", startedAt: Date.now() })
      // Another host's operation holds the name until its time limit: not taken over at once.
      expect((await m.suspend("taken-one").catch((cause: unknown) => cause)) as MachinesError).toMatchObject({ code: "busy" })
      injectOp("taken-one", undefined)
      await m.up("taken-one")
      injectOp("taken-one", { op: "suspend", pid: sleeper.pid, host: os.hostname(), startedAt: 0 })
      await m.suspend("taken-one")
      expect(await rowOf(m, "taken-one")).toMatchObject({ phase: "suspended" })
      await m.up("taken-one")
      await m.destroy("taken-one")
    } finally {
      sleeper.kill("SIGKILL")
    }
  }, 180_000)
})

describe("the state cannot be written", () => {
  test("a lock that never frees after a step ran: the binding goes to a recovery file, is listed, and destroy releases it", async () => {
    let calls = 0
    const stuck = withProviders(
      { mock: mock() },
      {
        lock: (file, run) => {
          calls++
          if (calls === 1) return run()
          throw new MachinesError("state-locked", "held forever")
        },
      },
    )
    const error = (await stuck.up("rec-one", { provider: "mock" }).catch((cause: unknown) => cause)) as MachinesError
    expect(error.code).toBe("state-locked")
    const match = /(\S*recovery-rec-one-\S*\.json)/.exec(error.message)
    expect(Boolean(match)).toBe(true)
    const file = match![1]!
    expect(fs.statSync(file).mode & 0o777).toBe(0o600)
    expect(JSON.parse(fs.readFileSync(file, "utf8")).entry.binding.dir).toBe(path.join(mockRoot, "rec-one"))

    const m = withProviders({ mock: mock() })
    expect(await rowOf(m, "rec-one", "unrecorded")).toMatchObject({ phase: "unrecorded" })
    await m.destroy("rec-one")
    expect(fs.existsSync(file)).toBe(false)
    expect(await statusOf("rec-one")).toBeUndefined()
    expect(fs.existsSync(path.join(mockRoot, "rec-one"))).toBe(false)
    expect(await rowOf(m, "rec-one")).toBeUndefined()
  }, 120_000)

  test("a lock that is busy before any step is refused with its code, and writes no recovery file", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apex-machines-nolock-"))
    const m = createManager({
      config: { server: { url: serverUrl }, providers: { mock: mock() } },
      root,
      workerPath: WORKER,
      stateDir: dir,
      env,
      lock: () => {
        throw new MachinesError("state-locked", "busy")
      },
    })
    const error = await m.up("nolock-one", { provider: "mock" }).catch((cause: unknown) => cause)
    expect(error).toMatchObject({ code: "state-locked" })
    expect(fs.readdirSync(dir).some((file) => file.startsWith("recovery-"))).toBe(false)
    fs.rmSync(dir, { recursive: true, force: true })
  })
})

describe("the server and the binding keys", () => {
  test("a configuration without a server takes the one given to createManager", async () => {
    const file = path.join(root, "no-server.json")
    fs.writeFileSync(file, JSON.stringify({ providers: { mock: { onlineTimeoutMs: 1000 } } }))
    const config = loadMachinesConfig(file)
    expect(config.server).toBeUndefined()
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apex-machines-server-"))
    const m = createManager({ config, root, workerPath: WORKER, stateDir: dir, env, server: { url: serverUrl } })
    expect(await m.list()).toEqual([])
    fs.rmSync(dir, { recursive: true, force: true })
  })

  test("a redirect from the server is not followed: the password is not sent to the target, and the error says so", async () => {
    const REDIRECT_PASSWORD = "REDIRECT-PW-3e9a"
    const targetSeen: Array<string | null> = []
    const target = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        targetSeen.push(request.headers.get("authorization"))
        return Response.json({ data: [] })
      },
    })
    const redirecting = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        return new Response(null, { status: 302, headers: { location: `http://127.0.0.1:${target.port}/api/experimental/machine` } })
      },
    })
    try {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apex-machines-redirect-"))
      const m = createManager({
        config: { server: { url: `http://127.0.0.1:${redirecting.port}`, password: REDIRECT_PASSWORD }, providers: {} },
        root,
        workerPath: WORKER,
        stateDir: dir,
        env,
      })
      const error = (await m.list().catch((cause: unknown) => cause)) as MachinesError
      expect(error).toMatchObject({ code: "server" })
      expect(error.message).toContain("answered with a redirect")
      expect(error.message).toContain(`127.0.0.1:${target.port}`)
      expect(error.message).toContain("set machines.server.url to the final address")
      expect(error.message).not.toContain(REDIRECT_PASSWORD)
      expect(targetSeen).toEqual([])
      fs.rmSync(dir, { recursive: true, force: true })
    } finally {
      target.stop(true)
      redirecting.stop(true)
    }
  })

  test("with no server at all, the error has the config code", () => {
    let error: unknown
    try {
      createManager({ config: { providers: {} }, root, workerPath: WORKER, stateDir: path.join(root, "nostate") })
    } catch (cause) {
      error = cause
    }
    expect(error).toMatchObject({ code: "config" })
  })

  test("linkUrl in the file wins over the one derived from the server", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apex-machines-link-"))
    const m = createManager({
      config: {
        server: { linkUrl: "wss://tunnel.example/link" },
        providers: {
          probe: mock({
            create: { exec: ["sh", "-c", "echo \"{\\\"link\\\":\\\"$APEX_MACHINE_LINK_URL\\\"}\""], capture: "json" },
            connect: { exec: ["true"] },
            onlineTimeoutMs: 500,
          }),
        },
      },
      root,
      workerPath: WORKER,
      stateDir: dir,
      env,
      server: { url: serverUrl },
    })
    const error = await m.up("link-one", { provider: "probe" }).catch((cause: unknown) => cause)
    expect(error).toMatchObject({ code: "offline-timeout" })
    expect((await rowOf(m, "link-one"))?.binding.link).toBe("wss://tunnel.example/link")
    fs.rmSync(dir, { recursive: true, force: true })
  }, 60_000)
})

describe("the state is written only for what exists", () => {
  test("destroy of a name with neither an entry nor a recovery file is not-found, and writes nothing", async () => {
    const before = fs.readFileSync(path.join(stateDir, "state.json"), "utf8")
    const m = withProviders({ mock: mock() })
    const error = (await m.destroy("nobody-one").catch((cause: unknown) => cause)) as MachinesError
    expect(error).toMatchObject({ code: "not-found" })
    expect(fs.readFileSync(path.join(stateDir, "state.json"), "utf8")).toBe(before)
    expect(stateOf().environments["nobody-one"]).toBeUndefined()
  })

  test("a second destroy after the first one released the machine finds nothing and writes no phantom entry", async () => {
    const m = withProviders({ mock: mock() })
    await m.up("twice-one", { provider: "mock" })
    await m.destroy("twice-one")
    const error = (await m.destroy("twice-one").catch((cause: unknown) => cause)) as MachinesError
    expect(error).toMatchObject({ code: "not-found" })
    expect(stateOf().environments["twice-one"]).toBeUndefined()
  }, 120_000)

  test("an operation begun on another host is busy until its time limit, then taken over", async () => {
    const sleeper = spawn("sleep", ["30"])
    try {
      const plain = withProviders({ mock: mock() })
      await plain.up("host-one", { provider: "mock" })
      let now = Date.now()
      injectOp("host-one", { op: "suspend", pid: sleeper.pid, host: "elsewhere", startedAt: now })
      const timed = withProviders({ mock: mock() }, { clock: () => now })
      const error = (await timed.suspend("host-one").catch((cause: unknown) => cause)) as MachinesError
      expect(error).toMatchObject({ code: "busy" })
      expect(error.message).toContain("on elsewhere")
      now += 11 * 60 * 1000
      await timed.suspend("host-one")
      expect(await rowOf(plain, "host-one")).toMatchObject({ phase: "suspended" })
      await plain.up("host-one")
      await plain.destroy("host-one")
    } finally {
      sleeper.kill("SIGKILL")
    }
  }, 120_000)
})

describe("busy and recorded: what the panel reads from the manager", () => {
  test("busy() is true while an operation runs in this process, and false after", async () => {
    await manager.up("m-busy", { provider: "mock" })
    const slow = makeManager({
      exec: async (argv, execOptions) => {
        await sleep(400)
        return runCommand(argv, execOptions)
      },
    })
    expect(slow.busy?.()).toBe(false)
    const pending = slow.suspend("m-busy")
    await sleep(100)
    expect(slow.busy?.()).toBe(true)
    await pending
    expect(slow.busy?.()).toBe(false)
    await manager.destroy("m-busy")
  }, 60_000)

  test("recorded() names the machines in the state file, and nothing else", async () => {
    await manager.up("m-rec", { provider: "mock" })
    const names = manager.recorded?.() ?? []
    expect(names).toContain("m-rec")
    expect(names).not.toContain("never-started")
    await manager.destroy("m-rec")
    expect(manager.recorded?.() ?? []).not.toContain("m-rec")
  }, 120_000)
})

await runAll()
