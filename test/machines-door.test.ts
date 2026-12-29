// The provisioning door, checked on localhost with temp directories only: its tokens, the fixed-name policy, the manifest
// and worker file, the script a host runs, the machine link passed through as raw TCP, the limits on connections, the
// log's fingerprint, and the daemon's supervisor (restart with backoff, stop, idle count). No OpenCode server, no real
// host. Unofficial: not affiliated with or supported by OpenCode. Run with: bun test/machines-door.test.ts

import { afterAll, beforeAll, describe, expect, runAll, test } from "./machines-harness"
import { type ChildProcess, spawn } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import fs from "node:fs"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import {
  chooseName,
  type DoorOptions,
  type DoorPolicy,
  fingerprint,
  fixedAllowed,
  HEAD_TIMEOUT_MS,
  HOME_SELECTION,
  linkKey,
  machineName,
  MAX_CONNECTIONS,
  MAX_HEAD_BYTES,
  MAX_LINKING,
  presentedToken,
  provisionScript,
  publicUrlProblem,
  RUNTIME_SELECTION,
  startDoor,
  tokenMatches,
} from "../machines/door/door"
import { MAX_RESTART_FAILURES, MachinesDoor } from "../daemon/machines-door"

const KEY = "dGhlIHNhbXBsZSBub25jZQ=="
/** A WebSocket opening of the machine link; `extra` lines are added to its head. */
const linkHead = (extra: string[] = []) =>
  ["GET /api/experimental/machine/link HTTP/1.1", "host: door", "connection: Upgrade", "upgrade: websocket", "sec-websocket-version: 13", `sec-websocket-key: ${KEY}`, ...extra].join("\r\n") + "\r\n\r\n"
import { spawnSync } from "node:child_process"
import tls from "node:tls"
import { resolveWorkerSource } from "../machines/manager/worker-source"
import { WORKER_VERSION } from "../machines/worker/version"

const TOKEN = randomBytes(32).toString("base64url")
const JOIN = "ocjoin_" + randomBytes(40).toString("base64url")
const BASE = "https://door.example.test"
const policy = (over: Partial<DoorPolicy> = {}): DoorPolicy => ({ open: false, fixed: "names", fixedNames: ["ops"], protectedNames: [], ...over })

let dir = ""
let workerFile = ""
let upstream: net.Server
let upstreamPort = 0
let upstreamConnections = 0
let upstreamGot = Buffer.alloc(0)
const logs: string[] = []

const serveDoor = async (over: Partial<DoorOptions> = {}) => {
  const worker = { path: workerFile, version: "9.9.9", sha256: createHash("sha256").update(fs.readFileSync(workerFile)).digest("hex") }
  return startDoor({
    port: 0,
    host: "127.0.0.1",
    publicUrl: BASE,
    token: TOKEN,
    policy: policy(),
    worker,
    upstream: { host: "127.0.0.1", port: upstreamPort },
    invite: async (name: string) => JOIN,
    log: (line) => logs.push(line),
    ...over,
  })
}

const get = (port: number, target: string, headers: Record<string, string> = {}) =>
  fetch(`http://127.0.0.1:${port}${target}`, { headers, redirect: "manual" })

/** Sends raw bytes and resolves with everything the server answers before it closes. */
const raw = (port: number, bytes: string | Buffer, waitMs = 300) =>
  new Promise<{ text: string; closed: boolean }>((resolve) => {
    const socket = net.connect(port, "127.0.0.1", () => socket.write(bytes))
    let text = ""
    socket.on("data", (chunk) => (text += chunk.toString("latin1")))
    socket.on("close", () => resolve({ text, closed: true }))
    socket.on("error", () => socket.destroy())
    setTimeout(() => {
      socket.destroy()
      resolve({ text, closed: false })
    }, waitMs)
  })

/** Like raw, but writes `later` after `delayMs`, when the first answer had time to come. */
const rawAt = (port: number, first: string, later: string, delayMs: number, waitMs = 800) =>
  new Promise<{ text: string; closed: boolean }>((resolve) => {
    const socket = net.connect(port, "127.0.0.1", () => socket.write(first))
    let text = ""
    socket.on("data", (chunk) => (text += chunk.toString("latin1")))
    socket.on("close", () => resolve({ text, closed: true }))
    socket.on("error", () => socket.destroy())
    setTimeout(() => {
      if (!socket.destroyed) socket.write(later)
    }, delayMs)
    setTimeout(() => {
      socket.destroy()
      resolve({ text, closed: false })
    }, waitMs)
  })

/** A fake OpenCode server: records every byte, answers the first request as told ("101" echoes after it, "400" keeps the connection with a body, "silent" never answers). */
const fakeServer = async (mode: "101" | "400" | "silent" | "1010" | "bighead") => {
  const got: Buffer[] = []
  const sockets: net.Socket[] = []
  let connections = 0
  let closedSockets = 0
  const server = net.createServer((socket) => {
    connections++
    sockets.push(socket)
    socket.on("close", () => closedSockets++)
    socket.on("error", () => socket.destroy())
    let first = true
    socket.on("data", (chunk: Buffer) => {
      got.push(chunk)
      if (!first) {
        if (mode === "101") socket.write(chunk)
        return
      }
      first = false
      if (mode === "101") socket.write("HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\n\r\nserver-frame")
      if (mode === "400") socket.write("HTTP/1.1 400 Bad Request\r\ncontent-length: 20\r\nconnection: keep-alive\r\n\r\nupstream-body-marker")
      if (mode === "1010") socket.write("HTTP/1.1 1010 Odd\r\ncontent-length: 9\r\nconnection: close\r\n\r\nodd-body")
      if (mode === "bighead") socket.write("HTTP/1.1 101 Switching Protocols\r\nx-pad: " + "A".repeat(9000) + "\r\n\r\nserver-frame")
    })
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()))
  return {
    port: (server.address() as net.AddressInfo).port,
    received: () => Buffer.concat(got).toString("latin1"),
    connections: () => connections,
    closed: () => closedSockets,
    close: () => {
      for (const socket of sockets) socket.destroy()
      server.close()
    },
  }
}

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
const isAlive = (child: ChildProcess) => child.exitCode === null && child.signalCode === null
const waitExit = (child: ChildProcess) => new Promise<void>((resolve) => (isAlive(child) ? child.once("exit", () => resolve()) : resolve()))
const sha256Of = (file: string) => createHash("sha256").update(fs.readFileSync(file)).digest("hex")
/** A client that sends one request, then neither reads nor closes: the door's answer stays unread. */
const holdRequest = (port: number, request: string) => {
  const socket = net.connect(port, "127.0.0.1", () => socket.write(request))
  socket.on("error", () => socket.destroy())
  return socket
}
/** A client that opens the machine link and keeps it: what it received, and when it closed. */
const openLinkClient = (port: number) => {
  const socket = net.connect(port, "127.0.0.1", () => socket.write(linkHead()))
  socket.on("error", () => socket.destroy())
  let text = ""
  socket.on("data", (chunk: Buffer) => (text += chunk.toString("latin1")))
  const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()))
  return { socket, text: () => text, closed }
}

describe("door", () => {
  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "apex-door-"))
    workerFile = path.join(dir, "worker.mjs")
    fs.writeFileSync(workerFile, "// a worker for the door test\n")
    upstream = net.createServer((socket) => {
      upstreamConnections++
      let first = true
      socket.on("data", (chunk: Buffer) => {
        if (first) {
          first = false
          upstreamGot = Buffer.concat([upstreamGot, chunk])
          socket.write("HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\n\r\nserver-frame")
        } else upstreamGot = Buffer.concat([upstreamGot, chunk])
      })
      socket.on("error", () => socket.destroy())
    })
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", () => resolve()))
    upstreamPort = (upstream.address() as net.AddressInfo).port
  })

  afterAll(() => {
    upstream.close()
    fs.rmSync(dir, { recursive: true, force: true })
  })

  test("the token: Authorization header always, the query only while tokenInQuery is on; the worker and manifest need none", async () => {
    const door = await serveDoor()
    try {
      // The worker and its manifest are public: a right, a wrong or no token all get the file.
      expect((await get(door.port, "/ree/worker.json", { authorization: `Bearer ${TOKEN}` })).status).toBe(200)
      expect((await get(door.port, `/ree/worker.json?token=${TOKEN}`)).status).toBe(200)
      expect((await get(door.port, "/ree/worker.json?token=nope", { authorization: "Bearer nope" })).status).toBe(200)
      expect((await get(door.port, "/ree/worker.json")).status).toBe(200)
      expect((await get(door.port, "/ree/worker.mjs", { authorization: "Bearer nope" })).status).toBe(200)
      // Minting a join keeps the token: a wrong or missing one is a 401 with no detail.
      const wrong = await get(door.port, "/ree/join?name=lab", { authorization: "Bearer nope" })
      expect(wrong.status).toBe(401)
      expect(await wrong.text()).toBe("a valid token is required\n")
      expect((await get(door.port, "/ree/join?name=lab")).status).toBe(401)
      expect((await get(door.port, `/ree/join?name=lab&token=${TOKEN}`)).status).toBe(200)
      expect((await get(door.port, "/ree/join?name=lab", { authorization: `Bearer ${TOKEN}` })).status).toBe(200)
    } finally {
      await door.close()
    }
    const strict = await serveDoor({ tokenInQuery: false })
    try {
      expect((await get(strict.port, `/ree/join?name=lab&token=${TOKEN}`)).status).toBe(401)
      expect((await get(strict.port, "/ree/join?name=lab", { authorization: `Bearer ${TOKEN}` })).status).toBe(200)
      expect((await get(strict.port, `/ree/worker.json?token=${TOKEN}`)).status).toBe(200)
    } finally {
      await strict.close()
    }
  })
  test("the token comparison is exact and the header wins over the query", () => {
    expect(tokenMatches(TOKEN, TOKEN)).toBe(true)
    expect(tokenMatches(TOKEN.slice(1), TOKEN)).toBe(false)
    expect(tokenMatches(undefined, TOKEN)).toBe(false)
    expect(presentedToken(new URL("http://x/?token=q"), "Bearer h", true)).toBe("h")
    expect(presentedToken(new URL("http://x/?token=q"), undefined, false)).toBe(undefined)
  })

  test("open mode works without a token and refuses fixed names", async () => {
    const door = await serveDoor({ token: undefined, policy: policy({ open: true }) })
    try {
      expect((await get(door.port, "/ree/join?name=lab")).status).toBe(200)
      expect((await get(door.port, "/ree/join?name=ops&fixed=1")).status).toBe(403)
    } finally {
      await door.close()
    }
    let refused = false
    try {
      await startDoor({ port: 0, publicUrl: BASE, policy: policy({ open: false }), worker: { path: workerFile, version: "1.0.0", sha256: "00" }, upstream: { host: "127.0.0.1", port: 1 }, invite: async () => JOIN })
    } catch {
      refused = true
    }
    expect(refused).toBe(true)
  })

  test("the fixed-name policy: names by default, never protected names, redraw on a collision", () => {
    expect(fixedAllowed("ops", policy()).ok).toBe(true)
    expect(fixedAllowed("lab", policy()).ok).toBe(false)
    expect(fixedAllowed("ops", policy({ fixed: "any" })).ok).toBe(true)
    expect(fixedAllowed("lab", policy({ fixed: "any" })).ok).toBe(true)
    expect(fixedAllowed("ops", policy({ fixed: "off" })).ok).toBe(false)
    // Hard limits, whatever the value: protected names, and open.
    expect(fixedAllowed("ops", policy({ fixed: "any", protectedNames: ["ops"] })).ok).toBe(false)
    expect(fixedAllowed("ops", policy({ open: true })).ok).toBe(false)
    expect(chooseName("ops", true, policy(), () => "x")).toBe("ops")
    expect(() => chooseName("lab", true, policy(), () => "x")).toThrow()
    // A random name that collides with a protected one is drawn again.
    const seq = ["aaaaaa", "bbbbbb"]
    expect(chooseName("ops", false, policy({ protectedNames: ["ops-aaaaaa"] }), () => seq.shift()!)).toBe("ops-bbbbbb")
    expect(machineName("Ree Host!")).toBe("ree-host")
  })

  test("the manifest and worker.mjs of a configured worker file", async () => {
    const door = await serveDoor()
    try {
      const body = (await (await get(door.port, "/ree/worker.json", { authorization: `Bearer ${TOKEN}` })).json()) as Record<string, string>
      expect(body.version).toBe("9.9.9")
      expect(body.path).toBe("/ree/worker.mjs")
      expect(body.sha256).toBe(createHash("sha256").update(fs.readFileSync(workerFile)).digest("hex"))
      const file = await get(door.port, "/ree/worker.mjs", { authorization: `Bearer ${TOKEN}` })
      expect(await file.text()).toBe(fs.readFileSync(workerFile, "utf8"))
    } finally {
      await door.close()
    }
  })

  test("the manifest of the bundled worker, from the resolver", async () => {
    const source = await resolveWorkerSource(undefined, { bundled: workerFile, root: dir, stateDir: dir, probe: async () => WORKER_VERSION })
    expect(source.version).toBe(WORKER_VERSION)
    expect(source.sha256).toBe(createHash("sha256").update(fs.readFileSync(workerFile)).digest("hex"))
  })

  /** Runs a script in a temp home, with a fake node (it has a WebSocket) and a fake curl on PATH; records what they are given. */
  const runScript = (script: string) => {
    const work = fs.mkdtempSync(path.join(os.tmpdir(), "apex-door-run-"))
    const bin = path.join(work, "bin")
    const home = path.join(work, "home")
    const seen = path.join(work, "seen.txt")
    fs.mkdirSync(bin)
    fs.mkdirSync(home)
    fs.writeFileSync(path.join(bin, "node"), '#!/bin/sh\nif [ "$1" = -e ]; then exit 0; fi\nif [ "$1" = -p ]; then echo v22.0.0; exit 0; fi\necho "node $*" >> "$SEEN"\ncat >> "$SEEN"\n', { mode: 0o755 })
    fs.writeFileSync(path.join(bin, "curl"), '#!/bin/sh\necho "curl $*" >> "$SEEN"\ncat >> "$SEEN"\nprev=""\nout=""\nfor a in "$@"; do [ "$prev" = -o ] && out="$a"; prev="$a"; done\necho "stand-in worker" > "$out"\n', { mode: 0o755 })
    const run = spawnSync("/bin/sh", ["-c", script], { env: { PATH: `${bin}:/usr/bin:/bin`, HOME: home, SEEN: seen }, encoding: "utf8" })
    const files: string[] = []
    const walk = (folder: string) => {
      for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
        const file = path.join(folder, entry.name)
        if (entry.isDirectory()) walk(file)
        else files.push(file)
      }
    }
    walk(home)
    return { status: run.status, stderr: run.stderr, home, files, recorded: fs.existsSync(seen) ? fs.readFileSync(seen, "utf8") : "", work }
  }

  test("the script carries no token in either mode: no file under the host's home, no curl argument, no stdin holds it", async () => {
    for (const tokenInQuery of [true, false]) {
      const door = await serveDoor({ tokenInQuery })
      try {
        const response = tokenInQuery
          ? await get(door.port, `/ree/worker-id.sh?name=lab&token=${TOKEN}`)
          : await get(door.port, "/ree/worker-id.sh?name=lab", { authorization: `Bearer ${TOKEN}` })
        expect(response.status).toBe(200)
        const script = await response.text()
        expect(script.includes(TOKEN)).toBe(false)
        expect(script.includes("update-token")).toBe(false)
        expect(script.includes(`${BASE}/ree/worker.json'`)).toBe(true)
        expect(script.split("\n").some((line) => line.includes("worker.json?") || line.includes("worker.mjs?"))).toBe(false)
        const ran = runScript(script)
        try {
          expect(ran.status).toBe(0)
          expect(ran.files.some((file) => file.endsWith("apex-machine-worker.mjs"))).toBe(true)
          expect(ran.files.some((file) => fs.readFileSync(file, "utf8").includes(TOKEN))).toBe(false)
          expect(ran.files.some((file) => file.endsWith("update-token"))).toBe(false)
          expect(fs.readFileSync(path.join(ran.home, ".apex-machine", "state", "update-url"), "utf8")).toBe(`${BASE}/ree/worker.json\n`)
          expect(ran.recorded.includes(TOKEN)).toBe(false)
          expect(ran.recorded.split("\n").filter((line) => line.startsWith("curl ")).every((line) => !line.includes("?"))).toBe(true)
          expect(ran.recorded.includes("node ")).toBe(true)
        } finally {
          fs.rmSync(ran.work, { recursive: true, force: true })
        }
      } finally {
        await door.close()
      }
    }
  })
  test("only the link path is passed through; everything else is 404 and never reaches the server", async () => {
    const door = await serveDoor()
    try {
      const before = upstreamConnections
      expect((await get(door.port, "/api/experimental/machine")).status).toBe(404)
      expect((await get(door.port, "/api/session")).status).toBe(404)
      expect((await get(door.port, "/ree/nothing")).status).toBe(404)
      const post = await raw(door.port, `POST /api/experimental/machine/link HTTP/1.1\r\nhost: x\r\nconnection: upgrade\r\nupgrade: websocket\r\n\r\n`)
      expect(post.text.startsWith("HTTP/1.1 400")).toBe(true)
      expect(upstreamConnections).toBe(before)
    } finally {
      await door.close()
    }
  })

  test("the machine link: a valid WebSocket opening is passed on, and bytes go both ways after the 101", async () => {
    const door = await serveDoor()
    try {
      upstreamGot = Buffer.alloc(0)
      const answer = await rawAt(door.port, linkHead(), "client-frame", 300, 800)
      expect(answer.text.startsWith("HTTP/1.1 101")).toBe(true)
      expect(answer.text.includes("server-frame")).toBe(true)
      const seen = upstreamGot.toString("latin1")
      expect(seen.startsWith("GET /api/experimental/machine/link HTTP/1.1")).toBe(true)
      expect(seen.includes(`Sec-WebSocket-Key: ${KEY}`)).toBe(true)
      expect(seen.endsWith("client-frame")).toBe(true)
    } finally {
      await door.close()
    }
  })

  test("a head too large or slow to arrive is dropped, and the limits are the documented ones", async () => {
    const door = await serveDoor({ headTimeoutMs: 200 })
    try {
      const big = await raw(door.port, "GET /ree/x HTTP/1.1\r\nx: " + "A".repeat(MAX_HEAD_BYTES + 100), 1000)
      expect(big.closed).toBe(true)
      const slow = await raw(door.port, "GET /ree/x HTTP/1.1\r\n", 1000)
      expect(slow.closed).toBe(true)
      expect(HEAD_TIMEOUT_MS).toBe(10_000)
      expect(MAX_CONNECTIONS).toBe(64)
    } finally {
      await door.close()
    }
  })

  test("the log holds a fingerprint of the token, never the token, a join or a password", async () => {
    logs.length = 0
    const door = await serveDoor()
    try {
      await get(door.port, `/ree/join?name=lab&token=${TOKEN}`)
      await get(door.port, "/ree/worker.json", { authorization: `Bearer ${TOKEN}` })
      await get(door.port, "/ree/worker.json?token=wrong")
    } finally {
      await door.close()
    }
    const all = logs.join("\n")
    expect(all.includes(TOKEN)).toBe(false)
    expect(all.includes(JOIN)).toBe(false)
    expect(all.includes(fingerprint(TOKEN))).toBe(true)
    expect(all.includes("invited lab")).toBe(true)
  })

  test("the daemon's supervisor restarts a crashed door with backoff, keeps its port, and stop ends it", async () => {
    const file = path.join(dir, "machines-door.json")
    const starts: number[] = []
    const crash = `process.stdin.resume(); process.stdin.once("data", () => { process.stdout.write(JSON.stringify({ port: 4321 }) + "\\n"); setTimeout(() => process.exit(3), 60) })`
    const supervisor = new MachinesDoor({
      file,
      log: () => {},
      backoffMs: [20],
      spawnChild: (env) => {
        starts.push(Date.now())
        return spawn(process.execPath, ["-e", crash], { env, stdio: ["pipe", "pipe", "pipe"] })
      },
    })
    await supervisor.start({ payload: { token: TOKEN, port: 0, publicUrl: BASE }, route: "door-route" })
    expect(supervisor.running()).toBe(true)
    expect(supervisor.status().port).toBe(4321)
    await new Promise((resolve) => setTimeout(resolve, 700))
    expect(starts.length >= 3).toBe(true)
    expect(supervisor.status().restarts >= 1).toBe(true)
    expect(supervisor.currentPort()).toBe(4321)
    // The token is on disk only in the daemon's 0600 file, and is removed when the door stops.
    expect((fs.statSync(file).mode & 0o777).toString(8)).toBe("600")
    await supervisor.stop()
    const after = starts.length
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(starts.length).toBe(after)
    expect(supervisor.running()).toBe(false)
    expect(fs.existsSync(file)).toBe(false)
  }, 20_000)

  test("the link takes only a WebSocket opening: anything else is a 400 and never reaches the server", async () => {
    const up = await fakeServer("101")
    const door = await serveDoor({ upstream: { host: "127.0.0.1", port: up.port } })
    try {
      const plain = await raw(door.port, "GET /api/experimental/machine/link HTTP/1.1\r\nhost: door\r\nconnection: keep-alive\r\n\r\n")
      expect(plain.text.startsWith("HTTP/1.1 400")).toBe(true)
      expect(plain.closed).toBe(true)
      expect((await raw(door.port, linkHead().replace(`sec-websocket-key: ${KEY}\r\n`, ""))).text.startsWith("HTTP/1.1 400")).toBe(true)
      expect((await raw(door.port, linkHead().replace(KEY, "not-a-key"))).text.startsWith("HTTP/1.1 400")).toBe(true)
      expect((await raw(door.port, linkHead().replace("version: 13", "version: 12"))).text.startsWith("HTTP/1.1 400")).toBe(true)
      expect((await raw(door.port, linkHead(["content-length: 0"]))).text.startsWith("HTTP/1.1 400")).toBe(true)
      expect(up.connections()).toBe(0)
    } finally {
      await door.close()
      up.close()
    }
  })

  test("linkKey accepts exactly one WebSocket opening", () => {
    const headers = (lines: string[]) => new Map(lines.map((line) => { const i = line.indexOf(":"); return [line.slice(0, i).toLowerCase(), line.slice(i + 1).trim()] as [string, string] }))
    const line = "GET /api/experimental/machine/link HTTP/1.1"
    const good = ["connection: keep-alive, Upgrade", "upgrade: WebSocket", "sec-websocket-version: 13", `sec-websocket-key: ${KEY}`]
    expect(linkKey(line, headers(good))).toBe(KEY)
    expect(linkKey(line, headers(good.map((x) => (x.startsWith("upgrade") ? "upgrade: WEBSOCKET" : x))))).toBe(KEY)
    expect(linkKey(line, headers(good.map((x) => (x.startsWith("connection") ? "connection: keep-alive" : x))))).toBe(undefined)
    expect(linkKey("GET /api/experimental/machine/link?x=1 HTTP/1.1", headers(good))).toBe(undefined)
    expect(linkKey("GET /api/experimental/machine/link HTTP/1.0", headers(good))).toBe(undefined)
    expect(linkKey(line, headers([...good, "transfer-encoding: chunked"]))).toBe(undefined)
  })

  test("the server gets only the upgrade's own headers: never Authorization, Cookie or an unknown header", async () => {
    const up = await fakeServer("101")
    const door = await serveDoor({ upstream: { host: "127.0.0.1", port: up.port } })
    try {
      const answer = await raw(door.port, linkHead(["authorization: Bearer nope", "cookie: a=b", "x-unknown: 1", "x-forwarded-for: 10.0.0.9", "origin: https://evil.test"]), 400)
      expect(answer.text.startsWith("HTTP/1.1 101")).toBe(true)
      const seen = up.received().toLowerCase()
      expect(seen.includes("authorization")).toBe(false)
      expect(seen.includes("cookie")).toBe(false)
      expect(seen.includes("x-unknown")).toBe(false)
      expect(seen.includes("x-forwarded-for")).toBe(false)
      expect(seen.includes("origin")).toBe(false)
      expect(seen.includes("door.example.test")).toBe(false)
      expect(seen.includes(`host: 127.0.0.1:${up.port}`)).toBe(true)
      expect(seen.includes(`sec-websocket-key: ${KEY}`.toLowerCase())).toBe(true)
    } finally {
      await door.close()
      up.close()
    }
  })

  test("bytes sent before the server's 101 close the socket, and the server never gets them", async () => {
    const up = await fakeServer("silent")
    const door = await serveDoor({ upstream: { host: "127.0.0.1", port: up.port } })
    try {
      const later = await rawAt(door.port, linkHead(), "early-bytes", 100)
      expect(later.closed).toBe(true)
      const together = await raw(door.port, linkHead() + "early-bytes", 800)
      expect(together.closed).toBe(true)
      expect(up.received().includes("early-bytes")).toBe(false)
    } finally {
      await door.close()
      up.close()
    }
  })

  test("a request pipelined after the upgrade never reaches the server, and the socket is closed", async () => {
    const session = "GET /api/session HTTP/1.1\r\nhost: door\r\nauthorization: Bearer nope\r\n\r\n"
    const answering = await fakeServer("400")
    const door = await serveDoor({ upstream: { host: "127.0.0.1", port: answering.port } })
    try {
      const same = await raw(door.port, linkHead() + session, 800)
      expect(same.text.includes("HTTP/1.1 200")).toBe(false)
      expect(same.closed).toBe(true)
      const after = await rawAt(door.port, linkHead(), session, 100)
      expect(after.text.includes("HTTP/1.1 200")).toBe(false)
      expect(after.closed).toBe(true)
      expect(answering.received().includes("/api/session")).toBe(false)
      expect(answering.received().includes("authorization")).toBe(false)
      // The server answered 400 to the upgrade: the caller gets a fixed 502 and no body of it.
      const refused = await raw(door.port, linkHead(), 800)
      expect(refused.text.startsWith("HTTP/1.1 502")).toBe(true)
      expect(refused.text.includes("upstream-body-marker")).toBe(false)
      expect(refused.closed).toBe(true)
    } finally {
      await door.close()
      answering.close()
    }
  })

  test("an upstream that never answers: the caller is closed at the time limit", async () => {
    const up = await fakeServer("silent")
    const door = await serveDoor({ upstream: { host: "127.0.0.1", port: up.port }, upstreamTimeoutMs: 300 })
    try {
      const started = Date.now()
      const answer = await raw(door.port, linkHead(), 3000)
      expect(answer.closed).toBe(true)
      expect(Date.now() - started < 2000).toBe(true)
      expect(answer.text.startsWith("HTTP/1.1 502")).toBe(true)
      expect(up.received().includes("Sec-WebSocket-Key")).toBe(true)
    } finally {
      await door.close()
      up.close()
    }
  })

  test("a caller silent after the 101 is closed at its limit; a caller that speaks is not", async () => {
    const up = await fakeServer("101")
    const door = await serveDoor({ upstream: { host: "127.0.0.1", port: up.port }, callerSilenceMs: 300 })
    try {
      const silent = await raw(door.port, linkHead(), 3000)
      expect(silent.text.startsWith("HTTP/1.1 101")).toBe(true)
      expect(silent.closed).toBe(true)
      const spoken = await rawAt(door.port, linkHead(), "hello", 100, 900)
      expect(spoken.closed).toBe(false)
      expect(spoken.text.includes("hello")).toBe(true)
    } finally {
      await door.close()
      up.close()
    }
  })

  /** Opens a connection that sends nothing yet; resolves once it is up. */
  const connectIdle = (port: number) =>
    new Promise<net.Socket>((resolve) => {
      const socket = net.connect(port, "127.0.0.1", () => setTimeout(() => resolve(socket), 30))
      socket.on("error", () => socket.destroy())
    })

  /** Sends a link's opening and resolves once the caller has its 101 (the server's frame arrived). */
  const holdLink = (port: number, head = linkHead()) =>
    new Promise<net.Socket>((resolve, reject) => {
      let text = ""
      const socket = net.connect(port, "127.0.0.1", () => socket.write(head))
      socket.on("data", (chunk) => {
        text += chunk.toString("latin1")
        if (text.includes("server-frame")) resolve(socket)
      })
      socket.on("error", () => socket.destroy())
      socket.on("close", () => reject(new Error(`the link closed before its 101: ${text}`)))
      setTimeout(() => reject(new Error("no 101")), 3_000)
    })

  /** Sends a link's opening and resolves at once: the socket stays open, whatever comes back. */
  const openLink = (port: number, head = linkHead()) =>
    new Promise<net.Socket>((resolve) => {
      const socket = net.connect(port, "127.0.0.1", () => {
        socket.write(head)
        resolve(socket)
      })
      socket.on("error", () => socket.destroy())
    })

  test("the connections still reading their head are capped: the one after the cap is dropped", async () => {
    const door = await serveDoor({ maxConnections: 2, headTimeoutMs: 5_000 })
    const held: net.Socket[] = []
    try {
      held.push(await connectIdle(door.port), await connectIdle(door.port))
      const third = await raw(door.port, "", 1000)
      expect(third.closed).toBe(true)
      expect(third.text).toBe("")
    } finally {
      for (const socket of held) socket.destroy()
      await door.close()
    }
  })

  test("established links leave the connection pool: with the cap at 2 and two links up, a plain request is still answered", async () => {
    const up = await fakeServer("101")
    const door = await serveDoor({ maxConnections: 2, upstream: { host: "127.0.0.1", port: up.port } })
    const held: net.Socket[] = []
    try {
      held.push(await holdLink(door.port), await holdLink(door.port))
      expect((await get(door.port, "/ree/worker.json")).status).toBe(200)
    } finally {
      for (const socket of held) socket.destroy()
      await door.close()
      up.close()
    }
  })

  test("the link after the link cap gets 503, and the server is not dialled for it", async () => {
    const up = await fakeServer("101")
    const door = await serveDoor({ maxLinks: 1, upstream: { host: "127.0.0.1", port: up.port } })
    const held: net.Socket[] = []
    try {
      held.push(await holdLink(door.port))
      const refused = await raw(door.port, linkHead(), 800)
      expect(refused.text.startsWith("HTTP/1.1 503")).toBe(true)
      expect(refused.closed).toBe(true)
      expect(up.connections()).toBe(1)
    } finally {
      for (const socket of held) socket.destroy()
      await door.close()
      up.close()
    }
  })

  test("the link after MAX_LINKING links still opening gets 503", async () => {
    const up = await fakeServer("silent")
    const door = await serveDoor({ upstream: { host: "127.0.0.1", port: up.port }, upstreamTimeoutMs: 3_000 })
    const held: net.Socket[] = []
    try {
      for (let i = 0; i < MAX_LINKING; i++) held.push(await openLink(door.port))
      await new Promise((resolve) => setTimeout(resolve, 150))
      const refused = await raw(door.port, linkHead(), 800)
      expect(refused.text.startsWith("HTTP/1.1 503")).toBe(true)
    } finally {
      for (const socket of held) socket.destroy()
      await door.close()
      up.close()
    }
  }, 20_000)

  test("a status line of 1010 is not a 101: the caller gets a fixed 502 and nothing is piped", async () => {
    const up = await fakeServer("1010")
    const door = await serveDoor({ upstream: { host: "127.0.0.1", port: up.port } })
    try {
      const answer = await raw(door.port, linkHead(), 800)
      expect(answer.text.startsWith("HTTP/1.1 502")).toBe(true)
      expect(answer.text.includes("odd-body")).toBe(false)
      expect(answer.text.includes("1010")).toBe(false)
    } finally {
      await door.close()
      up.close()
    }
  })

  test("a head over the limit that arrives whole in one chunk is refused: the caller's, and the server's", async () => {
    const up = await fakeServer("bighead")
    const door = await serveDoor({ upstream: { host: "127.0.0.1", port: up.port } })
    try {
      const callers = await raw(door.port, linkHead(["x-pad: " + "A".repeat(MAX_HEAD_BYTES)]), 800)
      expect(callers.text.startsWith("HTTP/1.1 101")).toBe(false)
      expect(callers.closed).toBe(true)
      const servers = await raw(door.port, linkHead(), 800)
      expect(servers.text.startsWith("HTTP/1.1 502")).toBe(true)
      expect(servers.text.includes("server-frame")).toBe(false)
    } finally {
      await door.close()
      up.close()
    }
  })

  test("publicUrl: http or https at the root only; anything else refuses the door and says why", async () => {
    expect(publicUrlProblem("https://door.example.test")).toBe(undefined)
    expect(publicUrlProblem("http://127.0.0.1:8080/")).toBe(undefined)
    expect(publicUrlProblem("https://door.example.test/apex")).toBe("publicUrl must have no path: the door's routes start at the root")
    expect(publicUrlProblem("https://door.example.test/?x=1")).toBe("publicUrl must have no query")
    expect(publicUrlProblem("https://door.example.test/#x")).toBe("publicUrl must have no fragment")
    expect(publicUrlProblem("ftp://door.example.test")).toBe("publicUrl must be http or https, not ftp:")
    expect(publicUrlProblem("door.example.test")).toBe("publicUrl is not a URL")
    for (const bad of ["https://door.example.test/apex", "ftp://door.example.test"]) {
      let message = ""
      try {
        await serveDoor({ publicUrl: bad })
      } catch (cause) {
        message = (cause as Error).message
      }
      expect(message).toBe(publicUrlProblem(bad)!)
    }
  })

  test("a stored door with a bad publicUrl does not start: status says why, and no child is spawned", async () => {
    let spawned = 0
    const supervisor = new MachinesDoor({
      file: path.join(dir, "bad-url.json"),
      log: () => {},
      spawnChild: (env) => {
        spawned++
        return spawn(process.execPath, ["-e", "process.exit(0)"], { env })
      },
    })
    let message = ""
    try {
      await supervisor.start({ payload: { token: TOKEN, port: 0, publicUrl: "https://door.example.test/apex" } })
    } catch (cause) {
      message = (cause as Error).message
    }
    expect(message).toBe("publicUrl must have no path: the door's routes start at the root")
    expect(supervisor.status().state).toBe("failed")
    expect(supervisor.status().lastError).toBe(message)
    expect(spawned).toBe(0)
  })

  test("a stop during a slow start ends stopped, with no child left", async () => {
    const file = path.join(dir, "slow-start.json")
    const slow = 'process.stdin.once("data", () => setTimeout(() => process.stdout.write(JSON.stringify({ port: 4323 }) + "\\n"), 3000))'
    let child: ChildProcess | undefined
    const supervisor = new MachinesDoor({
      file,
      log: () => {},
      spawnChild: (env) => (child = spawn(process.execPath, ["-e", slow], { env, stdio: ["pipe", "pipe", "pipe"] })),
    })
    const starting = supervisor.start({ payload: { token: TOKEN, port: 0, publicUrl: BASE } })
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(supervisor.status().state).toBe("starting")
    const stopped = await supervisor.stop()
    // The start the stop superseded resolves; it does not turn the door "failed".
    await starting
    expect(stopped.state).toBe("stopped")
    expect(supervisor.status().state).toBe("stopped")
    expect(supervisor.pid()).toBe(null)
    expect(child!.exitCode !== null || child!.signalCode !== null).toBe(true)
    expect(fs.existsSync(file)).toBe(false)
  }, 20_000)
  test("a child that prints a bad port line is killed, and the start fails with the door failed", async () => {
    const badPort = 'process.stdin.resume(); process.stdin.once("data", () => { process.stdout.write("not json\\n"); setInterval(() => {}, 1000) })'
    const supervisor = new MachinesDoor({
      file: path.join(dir, "bad-port.json"),
      log: () => {},
      spawnChild: (env) => spawn(process.execPath, ["-e", badPort], { env, stdio: ["pipe", "pipe", "pipe"] }),
    })
    let failed = false
    try {
      await supervisor.start({ payload: { token: TOKEN, port: 0, publicUrl: BASE } })
    } catch {
      failed = true
    }
    expect(failed).toBe(true)
    expect(supervisor.status().state).toBe("failed")
    expect(supervisor.status().lastError).toBe("the door printed no valid port")
    expect(supervisor.pid()).toBe(null)
    expect(supervisor.running()).toBe(false)
  }, 20_000)

  test("a door that keeps dying after it listens gives up after the budget, and stays given up", async () => {
    const file = path.join(dir, "always-dies.json")
    const crash = 'process.stdin.resume(); process.stdin.once("data", () => { process.stdout.write(JSON.stringify({ port: 4322 }) + "\\n"); setTimeout(() => process.exit(2), 5) })'
    let starts = 0
    const supervisor = new MachinesDoor({
      file,
      log: () => {},
      backoffMs: [1],
      spawnChild: (env) => {
        starts++
        return spawn(process.execPath, ["-e", crash], { env, stdio: ["pipe", "pipe", "pipe"] })
      },
    })
    await supervisor.start({ payload: { token: TOKEN, port: 0, publicUrl: BASE } })
    const deadline = Date.now() + 15_000
    while (supervisor.status().state !== "failed" && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20))
    expect(supervisor.status().state).toBe("failed")
    expect(starts).toBe(MAX_RESTART_FAILURES + 1)
    expect(supervisor.running()).toBe(false)
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(starts).toBe(MAX_RESTART_FAILURES + 1)
    await supervisor.stop()
    expect(fs.existsSync(file)).toBe(false)
  }, 30_000)

  test("the daemon's idle exit counts a running door as work", () => {
    const main = fs.readFileSync(path.resolve(import.meta.dir, "../daemon/main.ts"), "utf8")
    expect(main.includes("!door.running()")).toBe(true)
  })
  test("the open-mode warning is logged at start, and only then", async () => {
    const lines: string[] = []
    const open = await serveDoor({ token: undefined, policy: policy({ open: true }), log: (line) => lines.push(line) })
    await open.close()
    expect(lines.some((line) => line.startsWith("WARNING: the door is open: any host that knows its address can join"))).toBe(true)
    const closed: string[] = []
    const shut = await serveDoor({ log: (line) => closed.push(line) })
    await shut.close()
    expect(closed.some((line) => line.includes("WARNING"))).toBe(false)
  })

  test("the script's home: APEX_MACHINE_HOME, then REE_HOME, then ~/.ree when it exists, then ~/.apex-machine", () => {
    const script = provisionScript({ base: BASE, name: "lab", join: JOIN })
    expect(script.includes(HOME_SELECTION[0]!)).toBe(true)
    // Run the selection itself in sh, with a temp HOME, and read the folder it picks.
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "apex-door-home-"))
    const pick = (env: Record<string, string>, reeExists: boolean) => {
      const h = path.join(home, reeExists ? "with-ree" : "plain")
      fs.mkdirSync(h, { recursive: true })
      fs.mkdirSync(path.join(h, ".ree"), { recursive: true })
      if (!reeExists) fs.rmSync(path.join(h, ".ree"), { recursive: true, force: true })
      const run = spawnSync("sh", ["-c", [...HOME_SELECTION, 'printf %s "$APEX_MACHINE_HOME"'].join("\n")], {
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: h, ...env },
        encoding: "utf8",
      })
      return { out: run.stdout, h }
    }
    try {
      expect(pick({ APEX_MACHINE_HOME: "/x/apex", REE_HOME: "/x/ree" }, true).out).toBe("/x/apex")
      expect(pick({ REE_HOME: "/x/ree" }, true).out).toBe("/x/ree")
      const c = pick({}, true)
      expect(c.out).toBe(path.join(c.h, ".ree"))
      const d = pick({}, false)
      expect(d.out).toBe(path.join(d.h, ".apex-machine"))
    } finally {
      fs.rmSync(home, { recursive: true, force: true })
    }
  })

  test("the script's runtime: node with a WebSocket, else bun; a node without one is refused with one line; APEX_MACHINE_RUNTIME wins", () => {
    const work = fs.mkdtempSync(path.join(os.tmpdir(), "apex-door-runtime-"))
    // A fake runtime: its node answers the WebSocket probe with the exit code given, and reports its version for -p.
    const fake = (name: string, probe: number) => {
      const dir = path.join(work, name)
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(path.join(dir, "node"), `#!/bin/sh\nif [ "$1" = -p ]; then echo v20.19.2; exit 0; fi\nexit ${probe}\n`, { mode: 0o755 })
      fs.writeFileSync(path.join(dir, "bun"), "#!/bin/sh\nexit 0\n", { mode: 0o755 })
      return { dir, node: path.join(dir, "node"), bun: path.join(dir, "bun") }
    }
    const oldNode = fake("old", 1)
    const goodNode = fake("good", 0)
    const empty = path.join(work, "empty")
    fs.mkdirSync(empty)
    const oldOnly = path.join(work, "old-only")
    fs.mkdirSync(oldOnly)
    fs.copyFileSync(oldNode.node, path.join(oldOnly, "node"))
    const bunDir = path.join(work, "bun-only")
    fs.mkdirSync(bunDir)
    fs.copyFileSync(oldNode.bun, path.join(bunDir, "bun"))
    const pick = (dirs: string[], env: Record<string, string> = {}) => {
      const run = spawnSync("/bin/sh", ["-c", [...RUNTIME_SELECTION, 'printf %s "$RUNTIME"'].join("\n")], {
        env: { PATH: dirs.join(":"), ...env },
        encoding: "utf8",
      })
      return { status: run.status, out: run.stdout, err: run.stderr.trim() }
    }
    try {
      const refused = pick([oldOnly])
      expect(refused.status).toBe(1)
      expect(refused.out).toBe("")
      expect(refused.err).toBe("apex-machine: Node 22 or newer, or Bun, is required; found node v20.19.2")
      expect(pick([oldOnly, path.join(work, "old")]).out).toBe(path.join(work, "old", "bun")) // old node first, bun behind it
      expect(pick([oldOnly, bunDir]).out).toBe(path.join(bunDir, "bun"))
      expect(pick([goodNode.dir, bunDir]).out).toBe(goodNode.node)
      const none = pick([empty])
      expect(none.status).toBe(1)
      expect(none.err).toBe("apex-machine: Node 22 or newer, or Bun, is required; found no node")
      expect(pick([goodNode.dir], { APEX_MACHINE_RUNTIME: oldNode.node }).status).toBe(1)
      expect(pick([goodNode.dir], { APEX_MACHINE_RUNTIME: oldNode.node }).err).toContain("has no WebSocket")
      expect(pick([goodNode.dir], { APEX_MACHINE_RUNTIME: goodNode.bun }).out).toBe(goodNode.bun)
      expect(pick([oldOnly], { APEX_MACHINE_RUNTIME: path.join(work, "missing") }).status).toBe(1)
      // The selection comes before the download: a refused host installs nothing.
      const script = provisionScript({ base: BASE, name: "lab", join: JOIN })
      expect(script.indexOf(RUNTIME_SELECTION[0]!)).toBeLessThan(script.indexOf("curl -fsSL"))
      expect(script.indexOf(RUNTIME_SELECTION[0]!)).toBeLessThan(script.indexOf("mkdir -p"))
      expect(script.indexOf("umask 077")).toBeLessThan(script.indexOf("mkdir -p"))
      // The whole script on a host with only an old node: it stops with the one line and leaves nothing in the home.
      const bare = path.join(work, "bare-home")
      fs.mkdirSync(bare)
      const whole = spawnSync("/bin/sh", ["-c", script], { env: { PATH: oldOnly, HOME: bare }, encoding: "utf8" })
      expect(whole.status).toBe(1)
      expect(whole.stderr.trim()).toBe("apex-machine: Node 22 or newer, or Bun, is required; found node v20.19.2")
      expect(fs.readdirSync(bare).length).toBe(0)
    } finally {
      fs.rmSync(work, { recursive: true, force: true })
    }
  })

  test("the link to an https server is carried over TLS: a trusted certificate works, an untrusted one is refused", async () => {
    const certDir = fs.mkdtempSync(path.join(os.tmpdir(), "apex-door-tls-"))
    try {
      const key = path.join(certDir, "key.pem")
      const cert = path.join(certDir, "cert.pem")
      const made = spawnSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert, "-days", "1", "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1"], { encoding: "utf8" })
      expect(made.status).toBe(0)
      const certPem = fs.readFileSync(cert, "utf8")
      const server = tls.createServer({ key: fs.readFileSync(key), cert: certPem }, (socket) => {
        socket.write("HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\n\r\ntls-frame")
        socket.on("data", (chunk) => socket.write(chunk))
        socket.on("error", () => socket.destroy())
      })
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()))
      const tlsPort = (server.address() as net.AddressInfo).port
      const base1 = { port: 0, host: "127.0.0.1", publicUrl: BASE, token: TOKEN, policy: policy(), worker: { path: workerFile, version: "9.9.9", sha256: sha256Of(workerFile) }, invite: async () => JOIN }
      const trusted = await startDoor({ ...base1, upstream: { host: "127.0.0.1", port: tlsPort, secure: true, ca: certPem } })
      const answer = await rawAt(trusted.port, linkHead(), "client-frame", 300, 800)
      expect(answer.text.includes("tls-frame")).toBe(true)
      expect(answer.text.includes("client-frame")).toBe(true)
      await trusted.close()
      // No CA given: the certificate is not trusted, so no link comes up.
      const untrusted = await startDoor({ ...base1, upstream: { host: "127.0.0.1", port: tlsPort, secure: true } })
      const refused = await raw(untrusted.port, linkHead(), 800)
      expect(refused.text.includes("tls-frame")).toBe(false)
      await untrusted.close()
      server.close()
    } finally {
      fs.rmSync(certDir, { recursive: true, force: true })
    }
  }, 30_000)

  test("a client that never reads or closes does not hold a connection slot for good", async () => {
    const door = await serveDoor({ maxConnections: 2 })
    try {
      const worker = "GET /ree/worker.mjs HTTP/1.1\r\nhost: door\r\n\r\n"
      for (const request of [worker, "GET /nothing HTTP/1.1\r\nhost: door\r\n\r\n", "GET /ree/join HTTP/1.1\r\nhost: door\r\n\r\n"]) {
        const held = [holdRequest(door.port, request), holdRequest(door.port, request)]
        await pause(300)
        const third = await raw(door.port, worker, 800)
        expect(third.text.startsWith("HTTP/1.1 200")).toBe(true)
        for (const socket of held) socket.destroy()
      }
      const more = await Promise.all([raw(door.port, worker, 800), raw(door.port, worker, 800)])
      expect(more.every((answer) => answer.text.startsWith("HTTP/1.1 200"))).toBe(true)
    } finally {
      await door.close()
    }
  }, 20_000)

  test("a reply the client never reads is cut at the stall deadline, and its slot is freed", async () => {
    const big = path.join(dir, "big-worker.mjs")
    fs.writeFileSync(big, Buffer.alloc(16 * 1024 * 1024, 0x2f))
    const door = await serveDoor({ worker: { path: big, version: "9.9.9", sha256: sha256Of(big) }, maxConnections: 2, replyStallMs: 400 })
    try {
      const request = "GET /ree/worker.mjs HTTP/1.1\r\nhost: door\r\n\r\n"
      const held = [holdRequest(door.port, request), holdRequest(door.port, request)]
      await pause(1500)
      const after = await raw(door.port, "GET /nothing HTTP/1.1\r\nhost: door\r\n\r\n", 800)
      expect(after.text.startsWith("HTTP/1.1 404")).toBe(true)
      for (const socket of held) socket.destroy()
    } finally {
      await door.close()
    }
  }, 20_000)

  test("close() ends the links still open, both ends, within a second", async () => {
    const up = await fakeServer("101")
    const door = await serveDoor({ upstream: { host: "127.0.0.1", port: up.port } })
    const first = openLinkClient(door.port)
    const second = openLinkClient(door.port)
    try {
      await pause(400)
      expect(first.text().includes("HTTP/1.1 101")).toBe(true)
      expect(second.text().includes("HTTP/1.1 101")).toBe(true)
      const began = Date.now()
      await door.close()
      expect(Date.now() - began < 1000).toBe(true)
      const stillOpen = await Promise.race([Promise.all([first.closed, second.closed]).then(() => false), pause(1000).then(() => true)])
      expect(stillOpen).toBe(false)
      await pause(100)
      expect(up.closed()).toBe(2)
    } finally {
      first.socket.destroy()
      second.socket.destroy()
      up.close()
    }
  }, 20_000)

  test("the link counters go back to zero when links close, so the limit frees up", async () => {
    const up = await fakeServer("101")
    const door = await serveDoor({ upstream: { host: "127.0.0.1", port: up.port }, maxLinks: 2 })
    try {
      const first = openLinkClient(door.port)
      const second = openLinkClient(door.port)
      await pause(300)
      first.socket.destroy()
      second.socket.destroy()
      await Promise.all([first.closed, second.closed])
      await pause(100)
      const again = [openLinkClient(door.port), openLinkClient(door.port)]
      await pause(400)
      expect(again.every((link) => link.text().includes("HTTP/1.1 101"))).toBe(true)
      const refused = openLinkClient(door.port)
      await pause(300)
      expect(refused.text().startsWith("HTTP/1.1 503")).toBe(true)
      for (const link of [...again, refused]) link.socket.destroy()
    } finally {
      await door.close()
      up.close()
    }
  }, 20_000)

  test("the door warns when its token and link would travel in clear text, and stays quiet on loopback", async () => {
    const warnings = async (over: Partial<DoorOptions>) => {
      const lines: string[] = []
      const door = await serveDoor({ log: (line: string) => lines.push(line), ...over }).catch(() => undefined)
      if (door) await door.close()
      return lines.filter((line) => line.includes("clear text"))
    }
    expect((await warnings({ host: "192.0.2.1" })).length).toBe(1)
    expect((await warnings({ publicUrl: "http://door.example.test" })).length).toBe(1)
    expect((await warnings({ publicUrl: "http://localhost:8080" })).length).toBe(0)
    expect((await warnings({ publicUrl: "http://[::1]:8080" })).length).toBe(0)
    expect((await warnings({})).length).toBe(0)
  }, 20_000)

  test("publicUrl with user info is refused with its own message; the base is the URL's origin", async () => {
    const refusal = "publicUrl must have no user name or password: the door's address is written into every script"
    expect(publicUrlProblem("https://user:pass@door.example.test")).toBe(refusal)
    expect(publicUrlProblem("https://user@door.example.test/")).toBe(refusal)
    expect(publicUrlProblem("https://door.example.test/")).toBe(undefined)
    for (const [publicUrl, base] of [
      ["https://door.example.test/", "https://door.example.test"],
      ["https://door.example.test:443/", "https://door.example.test"],
      ["http://[::1]:8080/", "http://[::1]:8080"],
    ]) {
      const door = await serveDoor({ publicUrl })
      try {
        const script = await (await get(door.port, "/ree/worker-id.sh?name=lab", { authorization: `Bearer ${TOKEN}` })).text()
        expect(script.includes(`'${base}/ree/worker.mjs'`)).toBe(true)
        expect(script.includes(`'${base}/ree/worker.json'`)).toBe(true)
      } finally {
        await door.close()
      }
    }
  }, 20_000)

  test("the worker is read once at start: the bytes served and the manifest hash are the ones checked", async () => {
    const file = path.join(dir, "frozen-worker.mjs")
    fs.writeFileSync(file, "// frozen\n")
    const door = await serveDoor({ worker: { path: file, version: "9.9.9", sha256: sha256Of(file) } })
    try {
      fs.writeFileSync(file, "// changed on disk\n")
      expect(await (await get(door.port, "/ree/worker.mjs")).text()).toBe("// frozen\n")
      const manifest = (await (await get(door.port, "/ree/worker.json")).json()) as { sha256: string }
      expect(manifest.sha256).toBe(createHash("sha256").update("// frozen\n").digest("hex"))
    } finally {
      await door.close()
    }
  })

  test("a worker file that does not match its SHA-256 refuses to start", async () => {
    let message = ""
    try {
      await serveDoor({ worker: { path: workerFile, version: "9.9.9", sha256: "00".repeat(32) } })
    } catch (cause) {
      message = (cause as Error).message
    }
    expect(message).toBe("the worker file does not match its SHA-256: refusing to start")
  })

  test("listenHost() is the stored host, else loopback", async () => {
    const file = path.join(dir, "listen-host.json")
    fs.writeFileSync(file, JSON.stringify({ enabled: true, door: { payload: { token: TOKEN, port: 0, publicUrl: BASE, host: "10.20.30.40" } } }), { mode: 0o600 })
    const supervisor = new MachinesDoor({
      file,
      log: () => {},
      backoffMs: [60_000],
      startTimeoutMs: 200,
      spawnChild: (env) => spawn(process.execPath, ["-e", "process.stdin.resume(); setInterval(() => {}, 1000)"], { env, stdio: ["pipe", "pipe", "pipe"] }),
    })
    expect(supervisor.listenHost()).toBe("127.0.0.1")
    await supervisor.restore()
    expect(supervisor.listenHost()).toBe("10.20.30.40")
    await supervisor.stop()
    expect(supervisor.listenHost()).toBe("127.0.0.1")
  }, 20_000)

  const SLOW_PORT = 'process.stdin.resume(); process.stdin.once("data", () => setTimeout(() => process.stdout.write(JSON.stringify({ port: 4340 }) + "\\n"), 2000))'

  test("a restore still starting, then a start: only the start's child is alive once the backoff has passed", async () => {
    const file = path.join(dir, "race-restore-start.json")
    fs.writeFileSync(file, JSON.stringify({ enabled: true, door: { payload: { token: TOKEN, port: 0, publicUrl: BASE } } }), { mode: 0o600 })
    const children: ChildProcess[] = []
    const supervisor = new MachinesDoor({
      file,
      log: () => {},
      backoffMs: [50],
      spawnChild: (env) => {
        const child = spawn(process.execPath, ["-e", SLOW_PORT], { env, stdio: ["pipe", "pipe", "pipe"] })
        children.push(child)
        return child
      },
    })
    const restoring = supervisor.restore()
    await pause(100)
    await supervisor.start({ payload: { token: TOKEN, port: 0, publicUrl: BASE } })
    await restoring
    await pause(300)
    expect(children.length).toBe(2)
    const live = children.filter(isAlive)
    expect(live.length).toBe(1)
    expect(supervisor.pid()).toBe(live[0]!.pid ?? null)
    expect(supervisor.status().state).toBe("running")
    expect(supervisor.status().restarts).toBe(0)
    await supervisor.stop()
    expect(children.some(isAlive)).toBe(false)
  }, 20_000)

  test("a rotate during a slow restore supersedes it: one child, and the rotated token on disk", async () => {
    const file = path.join(dir, "race-restore-rotate.json")
    const rotated = randomBytes(32).toString("base64url")
    fs.writeFileSync(file, JSON.stringify({ enabled: true, door: { payload: { token: TOKEN, port: 0, publicUrl: BASE } } }), { mode: 0o600 })
    const children: ChildProcess[] = []
    const supervisor = new MachinesDoor({
      file,
      log: () => {},
      backoffMs: [50],
      spawnChild: (env) => {
        const child = spawn(process.execPath, ["-e", SLOW_PORT], { env, stdio: ["pipe", "pipe", "pipe"] })
        children.push(child)
        return child
      },
    })
    const restoring = supervisor.restore()
    await pause(100)
    const after = await supervisor.rotate(rotated)
    await restoring
    await pause(300)
    expect(after.state).toBe("running")
    expect(children.length).toBe(2)
    expect(children.filter(isAlive).length).toBe(1)
    expect(supervisor.pid()).toBe(children.find(isAlive)?.pid ?? null)
    const saved = JSON.parse(fs.readFileSync(file, "utf8")) as { door: { payload: { token: string } } }
    expect(saved.door.payload.token).toBe(rotated)
    await supervisor.stop()
  }, 20_000)

  test("a rotate after a restore that failed keeps the stored port: the tunnel's target does not move", async () => {
    const file = path.join(dir, "rotate-keeps-port.json")
    const rotated = randomBytes(32).toString("base64url")
    fs.writeFileSync(file, JSON.stringify({ enabled: true, door: { payload: { token: TOKEN, port: 4346, publicUrl: BASE } } }), { mode: 0o600 })
    // The first child dies before it listens; a later one listens on the port its payload names.
    const echoPort = 'process.stdin.resume(); process.stdin.once("data", (line) => process.stdout.write(JSON.stringify({ port: JSON.parse(String(line)).port }) + "\\n"))'
    let spawned = 0
    const supervisor = new MachinesDoor({
      file,
      log: () => {},
      backoffMs: [60_000],
      spawnChild: (env) => spawn(process.execPath, ["-e", spawned++ === 0 ? "process.exit(3)" : echoPort], { env, stdio: ["pipe", "pipe", "pipe"] }),
    })
    await supervisor.restore()
    expect(supervisor.status().state).toBe("restarting")
    expect(supervisor.status().port).toBe(null)
    let after: { state: string; port: number | null } | undefined
    let message = ""
    try {
      after = await supervisor.rotate(rotated)
    } catch (cause) {
      message = (cause as Error).message
    }
    expect(message).toBe("")
    expect(after?.state).toBe("running")
    expect(after?.port).toBe(4346)
    const saved = JSON.parse(fs.readFileSync(file, "utf8")) as { door: { payload: { token: string; port: number } } }
    expect(saved.door.payload.port).toBe(4346)
    expect(saved.door.payload.token).toBe(rotated)
    await supervisor.stop()
  }, 20_000)
  test("a start while a backoff restart is pending: the pending restart never spawns", async () => {
    const crash = 'process.stdin.resume(); process.stdin.once("data", () => { process.stdout.write(JSON.stringify({ port: 4341 }) + "\\n"); setTimeout(() => process.exit(3), 60) })'
    const stay = 'process.stdin.resume(); process.stdin.once("data", () => process.stdout.write(JSON.stringify({ port: 4342 }) + "\\n")); setInterval(() => {}, 1000)'
    const children: ChildProcess[] = []
    const supervisor = new MachinesDoor({
      file: path.join(dir, "pending-backoff.json"),
      log: () => {},
      backoffMs: [400],
      spawnChild: (env) => {
        const child = spawn(process.execPath, ["-e", children.length === 0 ? crash : stay], { env, stdio: ["pipe", "pipe", "pipe"] })
        children.push(child)
        return child
      },
    })
    await supervisor.start({ payload: { token: TOKEN, port: 0, publicUrl: BASE } })
    const deadline = Date.now() + 5_000
    while (supervisor.status().state !== "restarting" && Date.now() < deadline) await pause(10)
    expect(supervisor.status().state).toBe("restarting")
    await supervisor.start({ payload: { token: TOKEN, port: 0, publicUrl: BASE } })
    await pause(700)
    expect(children.length).toBe(2)
    expect(children.filter(isAlive).length).toBe(1)
    expect(supervisor.status().port).toBe(4342)
    expect(supervisor.status().state).toBe("running")
    await supervisor.stop()
  }, 20_000)

  test("two starts 50 ms apart leave one live child, tracked", async () => {
    const late = 'process.stdin.resume(); process.stdin.once("data", () => setTimeout(() => process.stdout.write(JSON.stringify({ port: 4343 }) + "\\n"), 300)); setInterval(() => {}, 1000)'
    const children: ChildProcess[] = []
    const supervisor = new MachinesDoor({
      file: path.join(dir, "two-starts.json"),
      log: () => {},
      spawnChild: (env) => {
        const child = spawn(process.execPath, ["-e", late], { env, stdio: ["pipe", "pipe", "pipe"] })
        children.push(child)
        return child
      },
    })
    const first = supervisor.start({ payload: { token: TOKEN, port: 0, publicUrl: BASE } })
    await pause(50)
    const second = supervisor.start({ payload: { token: TOKEN, port: 0, publicUrl: BASE } })
    await Promise.all([first, second])
    await pause(400)
    expect(children.filter(isAlive).length).toBe(1)
    expect(supervisor.pid()).toBe(children.find(isAlive)?.pid ?? null)
    expect(supervisor.status().state).toBe("running")
    await supervisor.stop()
    expect(children.some(isAlive)).toBe(false)
  }, 20_000)

  test("a stop during a slow restore ends stopped, with no child and no later spawn", async () => {
    const file = path.join(dir, "stop-restore.json")
    fs.writeFileSync(file, JSON.stringify({ enabled: true, door: { payload: { token: TOKEN, port: 0, publicUrl: BASE } } }), { mode: 0o600 })
    const children: ChildProcess[] = []
    const supervisor = new MachinesDoor({
      file,
      log: () => {},
      backoffMs: [100],
      spawnChild: (env) => {
        const child = spawn(process.execPath, ["-e", SLOW_PORT], { env, stdio: ["pipe", "pipe", "pipe"] })
        children.push(child)
        return child
      },
    })
    const restoring = supervisor.restore()
    await pause(100)
    const stopped = await supervisor.stop()
    await restoring
    await pause(400)
    expect(children.length).toBe(1)
    expect(children.some(isAlive)).toBe(false)
    expect(stopped.state).toBe("stopped")
    expect(supervisor.status().state).toBe("stopped")
    expect(supervisor.pid()).toBe(null)
    expect(fs.existsSync(file)).toBe(false)
  }, 20_000)

  test("a launch while a child is tracked is refused: the tracked child stays, and no second child is spawned", async () => {
    const stay = 'process.stdin.resume(); process.stdin.once("data", () => process.stdout.write(JSON.stringify({ port: 4344 }) + "\\n")); setInterval(() => {}, 1000)'
    const children: ChildProcess[] = []
    const supervisor = new MachinesDoor({
      file: path.join(dir, "own-child.json"),
      log: () => {},
      backoffMs: [60_000],
      spawnChild: (env) => {
        const child = spawn(process.execPath, ["-e", stay], { env, stdio: ["pipe", "pipe", "pipe"] })
        children.push(child)
        return child
      },
    })
    await supervisor.start({ payload: { token: TOKEN, port: 0, publicUrl: BASE } })
    const tracked = children[0]
    // The test reaches the launch directly, as a restart would: it must not replace the tracked child.
    const launch = (supervisor as unknown as { launch: () => Promise<void> }).launch.bind(supervisor)
    let message = ""
    try {
      await launch()
    } catch (cause) {
      message = (cause as Error).message
    }
    expect(message).toBe("the door is already running")
    expect(children.length).toBe(1)
    expect(isAlive(tracked!)).toBe(true)
    expect(supervisor.pid()).toBe(tracked!.pid ?? null)
    await supervisor.stop()
    expect(children.some(isAlive)).toBe(false)
  }, 20_000)

  test("a launch that prints a bad port stops its own child, with the door failed", async () => {
    const bad = 'process.stdin.resume(); process.stdin.once("data", () => { process.stdout.write("not json\\n"); setInterval(() => {}, 1000) })'
    const children: ChildProcess[] = []
    const supervisor = new MachinesDoor({
      file: path.join(dir, "bad-own-child.json"),
      log: () => {},
      spawnChild: (env) => {
        const child = spawn(process.execPath, ["-e", bad], { env, stdio: ["pipe", "pipe", "pipe"] })
        children.push(child)
        return child
      },
    })
    let message = ""
    try {
      await supervisor.start({ payload: { token: TOKEN, port: 0, publicUrl: BASE } })
    } catch (cause) {
      message = (cause as Error).message
    }
    expect(message).toBe("the door printed no valid port")
    await waitExit(children[0]!)
    expect(isAlive(children[0]!)).toBe(false)
    expect(supervisor.status().state).toBe("failed")
  }, 20_000)

  test("a start whose child never listens times out, kills the child, and leaves the door failed", async () => {
    const children: ChildProcess[] = []
    const supervisor = new MachinesDoor({
      file: path.join(dir, "silent-start.json"),
      log: () => {},
      startTimeoutMs: 300,
      spawnChild: (env) => {
        const child = spawn(process.execPath, ["-e", "process.stdin.resume(); setInterval(() => {}, 1000)"], { env, stdio: ["pipe", "pipe", "pipe"] })
        children.push(child)
        return child
      },
    })
    let message = ""
    try {
      await supervisor.start({ payload: { token: TOKEN, port: 0, publicUrl: BASE } })
    } catch (cause) {
      message = (cause as Error).message
    }
    expect(message).toBe("the door did not start in time")
    await waitExit(children[0]!)
    expect(isAlive(children[0]!)).toBe(false)
    expect(supervisor.status().state).toBe("failed")
    expect(supervisor.running()).toBe(false)
  }, 20_000)
})

await runAll()
