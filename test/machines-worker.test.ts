// The worker over its stdio pipe, driven by a home written here, and the worker's own commands: join from stdin,
// the environment it starts commands with, unknown messages and a refused protocol. Unofficial: not affiliated with or
// supported by OpenCode. Tests only, run with: bun test/machines-worker.test.ts

import { afterAll, beforeAll, describe, expect, runAll, test } from "./machines-harness"
import { randomBytes } from "node:crypto"
import { spawn, spawnSync, type ChildProcess } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { WORKER_VERSION } from "../machines/worker/version"

const WORKER = path.resolve(import.meta.dir, "../machines/worker/main.ts")

// ---------------------------------------------------------------------------------------------------------------------
// A worker over its stdio pipe
// ---------------------------------------------------------------------------------------------------------------------

type Message = Record<string, any>

class PipeHome {
  private pending = Buffer.alloc(0)
  private readonly inbox: Message[] = []
  private readonly waiters: Array<(message: Message) => void> = []
  private req = 0
  readonly child: ChildProcess

  constructor(home: string, extra: Record<string, string> = {}) {
    this.child = spawn(process.execPath, [WORKER, "stdio"], {
      env: { ...process.env, HOME: home, ...extra },
      stdio: ["pipe", "pipe", "inherit"],
    })
    this.child.stdout!.on("data", (chunk: Buffer) => {
      this.pending = Buffer.concat([this.pending, chunk])
      while (this.pending.length >= 4) {
        const length = this.pending.readUInt32BE(0)
        if (this.pending.length < 4 + length) break
        const message = JSON.parse(this.pending.subarray(4, 4 + length).toString("utf8")) as Message
        this.pending = this.pending.subarray(4 + length)
        const waiter = this.waiters.shift()
        if (waiter) waiter(message)
        else this.inbox.push(message)
      }
    })
  }

  send(message: Message) {
    const bytes = Buffer.from(JSON.stringify(message))
    const header = Buffer.alloc(4)
    header.writeUInt32BE(bytes.length)
    this.child.stdin!.write(Buffer.concat([header, bytes]))
  }

  next() {
    const message = this.inbox.shift()
    if (message) return Promise.resolve(message)
    return new Promise<Message>((resolve) => this.waiters.push(resolve))
  }

  async fs(call: Message) {
    const req = ++this.req
    this.send({ type: "fs", req, ...call })
    const reply = await this.next()
    expect(reply.type).toBe("fs")
    expect(reply.req).toBe(req)
    return reply
  }

  /** Every message about `id` up to and including its exit. */
  async untilExit(id: string) {
    const messages: Message[] = []
    while (true) {
      const message = await this.next()
      messages.push(message)
      if (message.type === "exit" && message.id === id) return messages
    }
  }
}

const output = (messages: ReadonlyArray<Message>, stream?: string) =>
  Buffer.concat(
    messages
      .filter((message) => message.type === "output" && (stream === undefined || message.stream === stream))
      .map((message) => Buffer.from(message.data, "base64")),
  ).toString("utf8")

describe("worker over stdio", () => {
  let home: string
  let pipe: PipeHome
  const base64 = (value: string) => Buffer.from(value).toString("base64")

  beforeAll(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "apex-machines-worker-"))
    pipe = new PipeHome(home)
    const hello = await pipe.next()
    expect(hello).toMatchObject({ type: "hello", protocol: 3, home, processes: [], capabilities: ["output-file"] })
    expect(hello.version).toMatch(/^\d+\.\d+\.\d+$/)
  })

  afterAll(() => {
    pipe.child.kill("SIGKILL")
    fs.rmSync(home, { recursive: true, force: true })
  })

  test("writes, reads, lists, moves and removes files", async () => {
    expect(await pipe.fs({ call: "write", path: "~/dir/a.txt", bytes: base64("hello world") })).toMatchObject({
      ok: true,
      result: null,
    })
    expect(fs.readFileSync(path.join(home, "dir/a.txt"), "utf8")).toBe("hello world")
    expect(await pipe.fs({ call: "append", path: `${home}/dir/a.txt`, bytes: base64("!") })).toMatchObject({ ok: true })
    const whole = await pipe.fs({ call: "read", path: "~/dir/a.txt" })
    expect(whole.result.info).toMatchObject({ type: "file", size: 12 })
    expect(Buffer.from(whole.result.bytes, "base64").toString()).toBe("hello world!")
    const ranged = await pipe.fs({ call: "read", path: "~/dir/a.txt", range: { offset: 6, length: 5 } })
    expect(Buffer.from(ranged.result.bytes, "base64").toString()).toBe("world")
    expect((await pipe.fs({ call: "stat", path: "~/dir" })).result.type).toBe("directory")
    expect((await pipe.fs({ call: "list", path: "~/dir" })).result).toEqual([{ name: "a.txt", type: "file" }])
    expect(await pipe.fs({ call: "mkdir", path: "~/other/deep" })).toMatchObject({ ok: true })
    expect(await pipe.fs({ call: "move", from: "~/dir/a.txt", to: "~/other" })).toMatchObject({ ok: true })
    expect(fs.existsSync(path.join(home, "other/a.txt"))).toBe(true)
    expect(await pipe.fs({ call: "remove", path: "~/other" })).toMatchObject({ ok: true })
    expect(fs.existsSync(path.join(home, "other"))).toBe(false)
  })

  test("answers the refusals each call allows", async () => {
    expect((await pipe.fs({ call: "stat", path: "~/missing" })).error.kind).toBe("not_found")
    expect((await pipe.fs({ call: "read", path: "~/missing" })).error.kind).toBe("not_found")
    expect((await pipe.fs({ call: "read", path: "~/dir" })).error).toMatchObject({ kind: "wrong_kind", actual: "directory" })
    await pipe.fs({ call: "write", path: "~/file", bytes: "" })
    expect((await pipe.fs({ call: "list", path: "~/file" })).error).toMatchObject({ kind: "wrong_kind", actual: "file" })
    expect((await pipe.fs({ call: "move", from: "~/missing", to: "~/x" })).error.kind).toBe("not_found")
    // Removing what is not there is not an error: the path is absent afterwards either way.
    expect(await pipe.fs({ call: "remove", path: "~/missing" })).toMatchObject({ ok: true })
    fs.symlinkSync(path.join(home, "file"), path.join(home, "link"))
    expect((await pipe.fs({ call: "stat", path: "~/link" })).result.type).toBe("symlink")
    expect((await pipe.fs({ call: "read", path: "~/link" })).result.info.type).toBe("file")
  })

  test("runs a command, streams its output with offsets, and replays it on attach", async () => {
    pipe.send({
      type: "start",
      id: "p1",
      argv: ["sh", "-c", 'echo "out $GREETING"; echo err >&2; pwd'],
      cwd: "~/dir",
      env: { GREETING: "hi" },
      stdin: false,
    })
    const started = await pipe.next()
    expect(started).toMatchObject({ type: "started", id: "p1" })
    expect(started.pid).toBeGreaterThan(0)
    const messages = await pipe.untilExit("p1")
    expect(output(messages, "stdout")).toBe(`out hi\n${home}/dir\n`)
    expect(output(messages, "stderr")).toBe("err\n")
    const exit = messages.at(-1)!
    expect(exit).toMatchObject({ type: "exit", id: "p1", code: 0 })
    const total = output(messages).length
    expect(exit.bytes).toBe(total)
    // Offsets are positions in the merged output, in the order the bytes were sent.
    let offset = 0
    for (const message of messages.filter((entry) => entry.type === "output")) {
      expect(message.offset).toBe(offset)
      offset += Buffer.from(message.data, "base64").length
    }
    // Held until released: an attach from a byte the home already has resends only what follows.
    pipe.send({ type: "attach", id: "p1", from: 4 })
    const replay = await pipe.untilExit("p1")
    expect(output(replay)).toBe(output(messages).slice(4))
    pipe.send({ type: "release", id: "p1" })
    pipe.send({ type: "attach", id: "p1", from: 0 })
    expect(await pipe.next()).toMatchObject({ type: "failed", id: "p1", request: "attach" })
  })

  test("reports a command that cannot start", async () => {
    pipe.send({ type: "start", id: "p2", argv: ["/no/such/command"], cwd: "~", env: {}, stdin: false })
    expect(await pipe.next()).toMatchObject({ type: "failed", id: "p2", request: "start" })
  })

  test("writes to stdin, closes it, and reports the exit", async () => {
    pipe.send({ type: "start", id: "p3", argv: ["cat"], cwd: "~", env: {}, stdin: true })
    expect(await pipe.next()).toMatchObject({ type: "started", id: "p3" })
    pipe.send({ type: "stdin", id: "p3", req: 900, data: base64("typed\n") })
    pipe.send({ type: "stdin", id: "p3", req: 901, data: null })
    const messages = await pipe.untilExit("p3")
    expect(messages.filter((message) => message.type === "stdin")).toEqual([
      { type: "stdin", id: "p3", req: 900, ok: true },
      { type: "stdin", id: "p3", req: 901, ok: true },
    ])
    expect(output(messages)).toBe("typed\n")
    pipe.send({ type: "release", id: "p3" })
  })

  test("kills a whole command, not only its shell", async () => {
    pipe.send({ type: "start", id: "p4", argv: ["sh", "-c", "sleep 60 & wait"], cwd: "~", env: {}, stdin: false })
    expect(await pipe.next()).toMatchObject({ type: "started", id: "p4" })
    pipe.send({ type: "kill", id: "p4", signal: "SIGTERM" })
    const exit = (await pipe.untilExit("p4")).at(-1)!
    expect(exit).toMatchObject({ type: "exit", id: "p4", code: null, signal: "SIGTERM" })
    pipe.send({ type: "kill", id: "p4", signal: "SIGTERM" })
    expect(await pipe.next()).toMatchObject({ type: "failed", id: "p4", request: "kill" })
    pipe.send({ type: "release", id: "p4" })
  })

  test("writes output straight to a file when asked, sending none of it", async () => {
    pipe.send({
      type: "start",
      id: "p5",
      argv: ["sh", "-c", "echo one; echo two >&2; exit 7"],
      cwd: "~",
      env: {},
      stdin: false,
      outputFile: "~/logs/p5.out",
    })
    expect(await pipe.next()).toMatchObject({ type: "started", id: "p5" })
    const messages = await pipe.untilExit("p5")
    expect(messages.filter((message) => message.type === "output")).toEqual([])
    expect(messages.at(-1)).toMatchObject({ type: "exit", id: "p5", code: 7, bytes: 8, lines: 2 })
    expect(fs.readFileSync(path.join(home, "logs/p5.out"), "utf8")).toBe("one\ntwo\n")
    pipe.send({ type: "release", id: "p5" })
    // The file is the home's to name and must be new.
    pipe.send({ type: "start", id: "p6", argv: ["true"], cwd: "~", env: {}, stdin: false, outputFile: "~/logs/p5.out" })
    expect(await pipe.next()).toMatchObject({ type: "failed", id: "p6", request: "start" })
  })

  test("declines what it does not carry", async () => {
    pipe.send({ type: "peer-connect", req: 77, link: "l", key: "k" })
    expect(await pipe.next()).toMatchObject({ type: "peer", req: 77, ok: false })
    pipe.send({ type: "update", req: 78, version: "9.9.9" })
    expect(await pipe.next()).toMatchObject({ type: "update", req: 78, ok: false, reason: "unsupported" })
  })
})

/** A join string as OpenCode mints it: a home key, a secret, an expiry and one WebSocket address. */
const joinString = (home: Buffer, secret: Buffer) =>
  "ocjoin_" +
  Buffer.from(
    JSON.stringify({
      v: 1,
      home: home.toString("base64url"),
      secret: secret.toString("base64url"),
      expires: Date.now() + 3_600_000,
      reach: [{ type: "url", url: "ws://127.0.0.1:9/api/experimental/machine/link" }],
    }),
  ).toString("base64url")

describe("the worker's own commands", () => {
  test("--help prints the notice first", () => {
    const help = spawnSync(process.execPath, [WORKER, "--help"], { encoding: "utf8" })
    expect(help.status).toBe(0)
    expect(help.stdout.split("\n")[0]).toBe(
      "Unofficial: not affiliated with or supported by OpenCode. Implements the machine link protocol 3.",
    )
  })

  test("join reads the join string from stdin, and the environment does not keep it", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apex-machines-join-"))
    try {
      const join = joinString(randomBytes(32), randomBytes(32))
      const joined = spawnSync(process.execPath, [WORKER, "join", "-", "--state", dir], {
        input: join,
        encoding: "utf8",
        env: { ...process.env, APEX_MACHINE_JOIN: join },
      })
      expect(joined.status).toBe(0)
      const status = spawnSync(process.execPath, [WORKER, "status", "--state", dir], { encoding: "utf8" })
      expect(JSON.parse(status.stdout)).toMatchObject({
        paired: false,
        machine: null,
        urls: ["ws://127.0.0.1:9/api/experimental/machine/link"],
      })
      expect((fs.statSync(path.join(dir, "state.json")).mode & 0o777).toString(8)).toBe("600")
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  test("a join string in the environment is removed before a command inherits it", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apex-machines-env-"))
    const join = joinString(randomBytes(32), randomBytes(32))
    const child = spawn(process.execPath, [WORKER, "stdio"], {
      env: { ...process.env, HOME: dir, APEX_MACHINE_JOIN: join },
      stdio: ["pipe", "pipe", "inherit"],
    })
    const messages: Array<Record<string, any>> = []
    let pending = Buffer.alloc(0)
    let wake: (() => void) | undefined
    child.stdout!.on("data", (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk])
      while (pending.length >= 4 && pending.length >= 4 + pending.readUInt32BE(0)) {
        const length = pending.readUInt32BE(0)
        messages.push(JSON.parse(pending.subarray(4, 4 + length).toString("utf8")))
        pending = pending.subarray(4 + length)
        wake?.()
      }
    })
    const until = async (predicate: (message: Record<string, any>) => boolean) => {
      while (!messages.some(predicate)) await new Promise<void>((resolve) => (wake = resolve))
    }
    try {
      await until((message) => message.type === "hello")
      const bytes = Buffer.from(
        JSON.stringify({ type: "start", id: "env1", argv: ["sh", "-c", "echo $" + "{APEX_MACHINE_JOIN:-none}"], cwd: "~", env: {}, stdin: false }),
      )
      const header = Buffer.alloc(4)
      header.writeUInt32BE(bytes.length)
      child.stdin!.write(Buffer.concat([header, bytes]))
      await until((message) => message.type === "exit" && message.id === "env1")
      const printed = Buffer.concat(
        messages.filter((message) => message.type === "output").map((message) => Buffer.from(message.data, "base64")),
      ).toString("utf8")
      expect(printed).toBe("none\n")
    } finally {
      child.kill("SIGKILL")
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  test("the worker's own settings are not in the environment of a command it starts; a value the home sends is", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apex-machines-settings-"))
    const join = joinString(randomBytes(32), randomBytes(32))
    const worker = new PipeHome(dir, {
      APEX_MACHINE_UPDATE_TOKEN: "own-token-1f3a",
      APEX_MACHINE_UPDATE_URL: "https://door.example.test/worker.json?token=own-url-7b2c",
      APEX_MACHINE_JOIN: join,
      REE_UPDATE_TOKEN: "ree-token-9d4e",
      PLAIN_TEST_VALUE: "plain-5a6b",
    })
    try {
      // The first message is the hello.
      expect(await worker.next()).toMatchObject({ type: "hello" })
      worker.send({ type: "start", id: "s1", argv: ["env"], cwd: "~", env: { APEX_MACHINE_HOME_CHOICE: "kept" }, stdin: false })
      const printed = output(await worker.untilExit("s1"))
      expect(printed.includes("PLAIN_TEST_VALUE=plain-5a6b")).toBe(true)
      expect(printed.includes("APEX_MACHINE_HOME_CHOICE=kept")).toBe(true)
      for (const secret of ["own-token-1f3a", "own-url-7b2c", "door.example.test", "ree-token-9d4e", join])
        expect(printed.includes(secret)).toBe(false)
      for (const name of ["APEX_MACHINE_UPDATE_TOKEN=", "APEX_MACHINE_UPDATE_URL=", "APEX_MACHINE_JOIN=", "REE_UPDATE_TOKEN="])
        expect(printed.includes(name)).toBe(false)
    } finally {
      worker.child.kill("SIGKILL")
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  test("a message that expects an answer and is unknown gets an error reply", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apex-machines-unknown-"))
    const pipe = new PipeHome(dir)
    try {
      await pipe.next()
      pipe.send({ type: "teleport", req: 5 })
      expect(await pipe.next()).toMatchObject({ type: "error", req: 5, ok: false })
    } finally {
      pipe.child.kill("SIGKILL")
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  test("a refused protocol exits with code 2 and says which versions disagree", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apex-machines-refused-"))
    const child = spawn(process.execPath, [WORKER, "stdio"], { env: { ...process.env, HOME: dir }, stdio: ["pipe", "pipe", "pipe"] })
    try {
      let stderr = ""
      child.stderr!.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")))
      const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)))
      const bytes = Buffer.from(JSON.stringify({ type: "hello-refused", reason: "protocol", minProtocol: 4, maxProtocol: 4 }))
      const header = Buffer.alloc(4)
      header.writeUInt32BE(bytes.length)
      child.stdin!.write(Buffer.concat([header, bytes]))
      expect(await exited).toBe(2)
      expect(stderr).toContain("speaks machine link protocol 4 to 4")
      expect(stderr).toContain("speaks protocol 3")
    } finally {
      child.kill("SIGKILL")
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  test("without a global WebSocket, join, up and run exit with code 2 and say so; version and help still work", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apex-machines-nows-"))
    // Removes the global WebSocket before the worker starts: the runtime then has none, as Node 20 has none.
    const preload = path.join(dir, "no-websocket.cjs")
    fs.writeFileSync(preload, "delete globalThis.WebSocket\n")
    const bundle = path.join(dir, "worker.mjs")
    try {
      const built = spawnSync(process.execPath, ["build", WORKER, "--target=node", "--outfile", bundle], { encoding: "utf8" })
      expect(built.status).toBe(0)
      const under = (args: string[], input?: string) =>
        spawnSync("node", ["-r", preload, bundle, ...args], { encoding: "utf8", input, env: { ...process.env, HOME: dir } })
      const check = spawnSync("node", ["-r", preload, "-e", "process.stdout.write(typeof WebSocket)"], { encoding: "utf8" })
      expect(check.stdout).toBe("undefined")
      const run = under(["run", "--state", dir])
      expect(run.status).toBe(2)
      expect(run.stderr).toContain("needs a global WebSocket, which Node 22 or newer and Bun have; this runtime is v")
      expect(run.stderr).toContain("Run the worker with Node 22 or newer, or Bun.")
      const join = under(["join", "-", "--state", dir], joinString(randomBytes(32), randomBytes(32)))
      expect(join.status).toBe(2)
      expect(fs.existsSync(path.join(dir, "state.json"))).toBe(false)
      const up = under(["up", "--state", dir])
      expect(up.status).toBe(2)
      expect(under(["version"]).stdout.trim()).toBe(WORKER_VERSION)
      expect(under(["--help"]).status).toBe(0)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  test("the source under Bun without a global WebSocket: run exits with code 2, version works", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apex-machines-nows-src-"))
    const preload = path.join(dir, "no-websocket.ts")
    fs.writeFileSync(preload, "delete (globalThis as { WebSocket?: unknown }).WebSocket\n")
    try {
      const run = spawnSync(process.execPath, ["--preload", preload, WORKER, "run", "--state", dir], { encoding: "utf8", env: { ...process.env, HOME: dir } })
      expect(run.status).toBe(2)
      expect(run.stderr).toContain("needs a global WebSocket")
      const version = spawnSync(process.execPath, ["--preload", preload, WORKER, "version"], { encoding: "utf8" })
      expect(version.stdout.trim()).toBe(WORKER_VERSION)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

await runAll()
