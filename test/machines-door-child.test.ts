// The door's child process, really run: machines/door/main.ts spawned by the daemon's supervisor (BUN_BE_BUN=1, the
// payload on stdin) against a fake OpenCode server on localhost. Through the child's port: the manifest, the worker file
// and its SHA-256, the join and the script with a header token and with a query token, a 401, a 404, and a raw upgrade of
// the machine link echoed both ways. Then the supervisor: a killed child comes back on the same port, and stop ends it;
// and a child whose daemon left while it started exits instead of serving on.
// Temp directories only, localhost only. Unofficial: not affiliated with or supported by OpenCode.
// Run with: bun test/machines-door-child.test.ts

import { afterAll, beforeAll, describe, expect, runAll, test } from "./machines-harness"
import { spawn } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import fs from "node:fs"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { DOOR_CHILD, MachinesDoor } from "../daemon/machines-door"

const TOKEN = randomBytes(32).toString("base64url")
const WORKER = path.resolve(import.meta.dir, "../machines/worker/main.ts")
const JOIN = "ocjoin_FAKE-" + randomBytes(8).toString("hex")
const LINK = "/api/experimental/machine/link"
const KEY = "dGhlIHNhbXBsZSBub25jZQ=="
const linkSockets: net.Socket[] = []

let dir = ""
let fake: net.Server
let fakePort = 0
let invites: string[] = []
let linkHeads: string[] = []
let supervisor: MachinesDoor
const logs: string[] = []

/** A fake OpenCode server on one port: the invite (POST) and the machine link (an upgrade, echoed back). */
const fakeOpenCode = () =>
  net.createServer((socket) => {
    let buffer = Buffer.alloc(0)
    let linked = false
    socket.on("error", () => socket.destroy())
    socket.on("data", (chunk: Buffer) => {
      if (linked) return socket.write(chunk)
      buffer = Buffer.concat([buffer, chunk])
      const end = buffer.indexOf("\r\n\r\n")
      if (end < 0) return
      const head = buffer.subarray(0, end).toString("latin1")
      const body = buffer.subarray(end + 4)
      const line = head.split("\r\n")[0]!
      if (line.startsWith("GET " + LINK) && /upgrade: websocket/i.test(head)) {
        linked = true
        linkHeads.push(head)
        socket.write("HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\n\r\nserver-frame")
        if (body.length > 0) socket.write(body)
        return
      }
      if (line.startsWith("POST /api/experimental/machine ")) {
        const length = Number(/content-length: (\d+)/i.exec(head)?.[1] ?? 0)
        if (body.length < length) return
        const name = JSON.parse(body.subarray(0, length).toString("utf8")).name
        invites.push(String(name))
        const answer = JSON.stringify({ data: { join: JOIN, expires: Date.now() + 3_600_000 } })
        socket.end(`HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: ${Buffer.byteLength(answer)}\r\nconnection: close\r\n\r\n${answer}`)
        return
      }
      socket.end("HTTP/1.1 404 Not Found\r\ncontent-length: 0\r\nconnection: close\r\n\r\n")
    })
  })

const payloadFor = () => ({
  token: TOKEN,
  tokenInQuery: true,
  publicUrl: "https://door.example.test",
  port: 0,
  policy: { open: false, fixed: "names", fixedNames: ["ops"], protectedNames: [] },
  machines: { providers: {} },
  configDir: dir,
  stateDir: path.join(dir, "state"),
  bundledWorker: WORKER,
  server: { url: `http://127.0.0.1:${fakePort}`, username: "opencode", password: "server-secret" },
  logFile: path.join(dir, "door.log"),
})

const doorGet = (target: string, headers: Record<string, string> = {}) =>
  fetch(`http://127.0.0.1:${supervisor.status().port}${target}`, { headers, redirect: "manual" })

const waitFor = async (check: () => boolean, ms = 15_000) => {
  const deadline = Date.now() + ms
  while (!check()) {
    if (Date.now() > deadline) throw new Error("timed out waiting")
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

describe("door child, really run", () => {
  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "apex-door-child-"))
    fake = fakeOpenCode()
    await new Promise<void>((resolve) => fake.listen(0, "127.0.0.1", () => resolve()))
    fakePort = (fake.address() as net.AddressInfo).port
    supervisor = new MachinesDoor({ file: path.join(dir, "machines-door.json"), log: (line) => logs.push(line), backoffMs: [50] })
    await supervisor.start({ payload: payloadFor(), route: "door-test" })
  }, 60_000)

  afterAll(async () => {
    await supervisor.stop()
    fake.close()
    fs.rmSync(dir, { recursive: true, force: true })
  })

  test("the child listens and reports its port through the supervisor", () => {
    expect(supervisor.status().state).toBe("running")
    expect((supervisor.status().port ?? 0) > 0).toBe(true)
    expect(supervisor.pid() !== null).toBe(true)
  })

  test("the manifest and the worker file: bytes equal, SHA-256 equal to the manifest", async () => {
    const manifest = (await (await doorGet("/ree/worker.json", { authorization: `Bearer ${TOKEN}` })).json()) as Record<string, string>
    expect(manifest.path).toBe("/ree/worker.mjs")
    const bytes = Buffer.from(await (await doorGet("/ree/worker.mjs", { authorization: `Bearer ${TOKEN}` })).arrayBuffer())
    expect(bytes.equals(fs.readFileSync(WORKER))).toBe(true)
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(manifest.sha256)
    // the same with the token in the query
    const byQuery = await doorGet(`/ree/worker.json?token=${TOKEN}`)
    expect(byQuery.status).toBe(200)
  })

  test("the join and the script, with a header token and with a query token", async () => {
    const join = await doorGet("/ree/join?name=lab", { authorization: `Bearer ${TOKEN}` })
    const joinText = await join.text()
    expect(joinText.startsWith("lab-")).toBe(true)
    expect(joinText.includes(JOIN)).toBe(true)
    expect(invites.length >= 1).toBe(true)
    expect(invites[invites.length - 1]!.startsWith("lab")).toBe(true)
    const header = await doorGet("/ree/worker-id.sh?name=lab", { authorization: `Bearer ${TOKEN}` })
    const headerScript = await header.text()
    expect(headerScript.includes("#!/bin/sh")).toBe(true)
    expect(headerScript.includes(JOIN)).toBe(true)
    const query = await doorGet(`/ree/worker-id.sh?name=lab&token=${encodeURIComponent(TOKEN)}`)
    expect(query.status).toBe(200)
    // The script never carries the token, in either form.
    expect((await query.text()).includes(TOKEN)).toBe(false)
  })

  test("a wrong or missing token is a 401 with no detail on a join; the worker and its manifest need none; an unknown path is a 404", async () => {
    const wrong = await doorGet("/ree/join?name=lab", { authorization: "Bearer nope" })
    expect(wrong.status).toBe(401)
    expect(await wrong.text()).toBe("a valid token is required\n")
    expect((await doorGet("/ree/join?name=lab")).status).toBe(401)
    expect((await doorGet("/ree/worker.json", { authorization: "Bearer nope" })).status).toBe(200)
    expect((await doorGet("/ree/worker.mjs")).status).toBe(200)
    expect((await doorGet("/api/session", { authorization: `Bearer ${TOKEN}` })).status).toBe(404)
  })

  test("the machine link is passed through: the upgrade reaches the server, bytes echo both ways", async () => {
    const port = supervisor.status().port!
    const answer = await new Promise<string>((resolve, reject) => {
      const socket = net.connect(port, "127.0.0.1", () =>
        socket.write(`GET ${LINK} HTTP/1.1\r\nhost: door\r\nconnection: Upgrade\r\nupgrade: websocket\r\nsec-websocket-version: 13\r\nsec-websocket-key: ${KEY}\r\n\r\n`),
      )
      // The client's frames come after the 101, as a WebSocket client sends them.
      setTimeout(() => linkSockets.at(-1)?.write("client-frame"), 300)
      let text = ""
      socket.on("data", (chunk) => {
        text += chunk.toString("latin1")
        if (text.includes("server-frame") && text.includes("client-frame")) {
          socket.destroy()
          resolve(text)
        }
      })
      linkSockets.push(socket)
      socket.on("error", reject)
      setTimeout(() => {
        socket.destroy()
        reject(new Error("no echo: " + text))
      }, 5_000)
    })
    expect(answer.startsWith("HTTP/1.1 101")).toBe(true)
    expect(linkHeads.some((head) => head.includes(`Sec-WebSocket-Key: ${KEY}`))).toBe(true)
  })

  test("a daemon that goes away while the door starts: the child exits, it does not serve on as an orphan", async () => {
    // The payload and the end of stdin arrive together, so the end comes before the door listens.
    const child = spawn(process.execPath, [DOOR_CHILD], { env: { ...process.env, BUN_BE_BUN: "1" }, stdio: ["pipe", "pipe", "pipe"] })
    let out = ""
    child.stdout.on("data", (chunk: Buffer) => (out += String(chunk)))
    const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)))
    child.stdin.end(`${JSON.stringify({ ...payloadFor(), logFile: path.join(dir, "orphan.log") })}\n`)
    const code = await Promise.race([exited, new Promise<"alive">((resolve) => setTimeout(() => resolve("alive"), 10_000))])
    if (code === "alive") child.kill("SIGKILL")
    expect(code).toBe(0)
    const port = Number(/"port":(\d+)/.exec(out)?.[1] ?? 0)
    if (port > 0) {
      const refused = await new Promise<boolean>((resolve) => {
        const probe = net.connect(port, "127.0.0.1")
        probe.once("connect", () => (probe.destroy(), resolve(false)))
        probe.once("error", () => resolve(true))
      })
      expect(refused).toBe(true)
    }
  }, 30_000)

  test("a link held open does not keep the child alive: its stdin ends, or it gets SIGTERM, and it exits within 3 s", async () => {
    for (const how of ["stdin", "sigterm"] as const) {
      const child = spawn(process.execPath, [DOOR_CHILD], { env: { ...process.env, BUN_BE_BUN: "1" }, stdio: ["pipe", "pipe", "pipe"] })
      let out = ""
      child.stdout.on("data", (chunk: Buffer) => (out += String(chunk)))
      const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)))
      child.stdin.write(`${JSON.stringify({ ...payloadFor(), logFile: path.join(dir, `held-${how}.log`) })}\n`)
      await waitFor(() => /"port":\d+/.test(out))
      const port = Number(/"port":(\d+)/.exec(out)?.[1] ?? 0)
      let text = ""
      const link = net.connect(port, "127.0.0.1", () =>
        link.write(`GET ${LINK} HTTP/1.1\r\nhost: door\r\nconnection: Upgrade\r\nupgrade: websocket\r\nsec-websocket-version: 13\r\nsec-websocket-key: ${KEY}\r\n\r\n`),
      )
      link.on("data", (chunk) => (text += chunk.toString("latin1")))
      link.on("error", () => link.destroy())
      await waitFor(() => text.includes("HTTP/1.1 101"))
      const sent = Date.now()
      if (how === "stdin") child.stdin.end()
      else child.kill("SIGTERM")
      const code = await Promise.race([exited, new Promise<"alive">((resolve) => setTimeout(() => resolve("alive"), 3_000))])
      if (code === "alive") child.kill("SIGKILL")
      link.destroy()
      expect(code).not.toBe("alive")
      expect(Date.now() - sent < 3_000).toBe(true)
    }
  }, 60_000)
  test("a killed child comes back on the same port, and stop ends it", async () => {
    const port = supervisor.status().port
    const before = supervisor.pid()!
    process.kill(before, "SIGKILL")
    await waitFor(() => supervisor.pid() !== null && supervisor.pid() !== before && supervisor.status().state === "running")
    expect(supervisor.status().port).toBe(port)
    expect(supervisor.status().restarts >= 1).toBe(true)
    const after = await doorGet("/ree/worker.json", { authorization: `Bearer ${TOKEN}` })
    expect(after.status).toBe(200)
    const child = supervisor.pid()!
    await supervisor.stop()
    expect(supervisor.status().state).toBe("stopped")
    await waitFor(() => {
      try {
        process.kill(child, 0)
        return false
      } catch {
        return true
      }
    })
    expect(fs.existsSync(path.join(dir, "machines-door.json"))).toBe(false)
  }, 30_000)

  test("the log holds no token, no server password and no join; it says the door listens", () => {
    const text = fs.existsSync(path.join(dir, "door.log")) ? fs.readFileSync(path.join(dir, "door.log"), "utf8") : ""
    expect(text.includes(TOKEN)).toBe(false)
    expect(text.includes("server-secret")).toBe(false)
    expect(text.includes(JOIN)).toBe(false)
    expect(text.includes("listening on")).toBe(true)
  })
})

await runAll()
