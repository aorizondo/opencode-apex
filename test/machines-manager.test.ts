// The lifecycle of the machines against a fake OpenCode home: a loopback server that answers the machine API and runs
// the home's side of the link handshake, with the mock hosts of machines/mock as the providers. Each test works in its
// own throwaway folder. No network beyond loopback. Unofficial: not affiliated with or supported by OpenCode.
// Tests only, run with: bun test/machines-manager.test.ts

import { afterAll, beforeAll, describe, expect, runAll, test } from "./machines-harness"
import { randomBytes } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { checkMachineName, createManager, loadMachinesConfig, MachinesError, type MachinesConfig } from "../machines/manager"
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
    fs.writeFileSync(file, JSON.stringify({ server: {}, providers: {} }))
    expect(() => loadMachinesConfig(file)).toThrow(MachinesError)
    expect(() => loadMachinesConfig(path.join(root, "missing.json"))).toThrow(MachinesError)
    fs.writeFileSync(file, JSON.stringify({ server: { url: "http://127.0.0.1:1" }, providers: {} }))
    expect(loadMachinesConfig(file).server.url).toBe("http://127.0.0.1:1")
  })
})

describe("lifecycle with the mock hosts", () => {
  test("up creates, connects and waits until the server sees the machine online", async () => {
    const result = await manager.up("m-one", { provider: "mock" })
    expect(result).toMatchObject({ name: "m-one", provider: "mock", phase: "connected" })
    expect(result.binding.dir).toBe(path.join(mockRoot, "m-one"))
    expect(await statusOf("m-one")).toBe("online")
    expect(await manager.list()).toEqual([
      { name: "m-one", provider: "mock", phase: "connected", machine: "online", binding: result.binding },
    ])
  }, 60_000)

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
    expect((await manager.suspend("m-five").catch((cause: unknown) => cause)) as MachinesError).toMatchObject({ code: "no-provider" })
    expect((await manager.destroy("m-six").catch((cause: unknown) => cause)) as MachinesError).toMatchObject({ code: "no-provider" })
    expect((await manager.up("m-two", { provider: "leaky" }).catch((cause: unknown) => cause)) as MachinesError).toMatchObject({
      code: "provider-mismatch",
    })
  })
})

await runAll()
