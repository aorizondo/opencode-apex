// The worker's updates, its stop and its version, run as the other machines suites are: a script that prints one line per
// check. The update tests build a newer worker from the source, serve it from a local update source, and check that the
// file is fetched, verified and swapped in, that running work is waited for or stopped, and that a refused request stays
// refused. Also: a stop ends the worker within 3 s while a connection attempt is pending, `version` prints the version,
// and the REE_* names are read where the APEX_MACHINE_* ones are unset. Unofficial: not affiliated with or supported by
// OpenCode. Tests only, run with: bun test/machines-update.test.ts

import { afterAll, beforeAll, describe, expect, runAll, test } from "./machines-harness"
import { spawn, spawnSync } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import fs from "node:fs"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { handOverCommand } from "../machines/worker/handover"
import { ProcessTable } from "../machines/worker/processes"
import { newer, Updater } from "../machines/worker/update"
import { WORKER_VERSION } from "../machines/worker/version"

const WORKER = path.resolve(import.meta.dir, "../machines/worker/main.ts")

/** A join string as OpenCode mints it, dialling `url`. */
const joinAt = (url: string) =>
  "ocjoin_" +
  Buffer.from(
    JSON.stringify({
      v: 1,
      home: randomBytes(32).toString("base64url"),
      secret: randomBytes(32).toString("base64url"),
      expires: Date.now() + 3_600_000,
      reach: [{ type: "url", url }],
    }),
  ).toString("base64url")

describe("updates", () => {
  let dir: string
  let newer: Buffer
  let served: { version: string; sha256: string; path: string; body: Buffer }
  let source: ReturnType<typeof Bun.serve>
  let fetches = { manifest: 0, file: 0 }

  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "apex-update-"))
    const outfile = path.join(dir, "newer.mjs")
    const built = Bun.spawnSync([
      process.execPath, "build", WORKER,
      "--target=node", "--define", 'APEX_MACHINE_BUILD_VERSION="0.9.0"', "--outfile", outfile,
    ])
    expect(built.exitCode).toBe(0)
    newer = fs.readFileSync(outfile)
    served = { version: "0.9.0", sha256: createHash("sha256").update(newer).digest("hex"), path: "/apex/worker.mjs", body: newer }
    source = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (request) => {
        const url = new URL(request.url)
        if (url.searchParams.get("token") !== "t") return new Response("no", { status: 401 })
        if (url.pathname === "/apex/worker.json") {
          fetches.manifest++
          return Response.json({ version: served.version, sha256: served.sha256, path: served.path })
        }
        if (url.pathname === served.path) {
          fetches.file++
          return new Response(new Uint8Array(served.body))
        }
        return new Response("not found", { status: 404 })
      },
    })
  })

  afterAll(() => {
    void source.stop(true)
    fs.rmSync(dir, { recursive: true, force: true })
  })

  /** An updater over a copy of a worker file, recording what it tells the home. */
  const setUp = (
    options: { source?: string; script?: string; refuseRemote?: boolean; auto?: boolean; quiet?: () => boolean; checkEveryMs?: number } = {},
  ) => {
    const script = options.script ?? path.join(fs.mkdtempSync(path.join(dir, "host-")), "apex-machine-worker.mjs")
    if (!options.script) fs.writeFileSync(script, "// the running worker\n", { mode: 0o755 })
    const sent: Array<Record<string, unknown>> = []
    const table = new ProcessTable()
    let restarted!: () => void
    const restart = new Promise<void>((resolve) => (restarted = resolve))
    const updater = new Updater({
      current: WORKER_VERSION,
      ...(options.source === undefined ? { source: `http://127.0.0.1:${source.port}/apex/worker.json?token=t` } : options.source ? { source: options.source } : {}),
      script,
      table,
      send: (message) => sent.push(message as Record<string, unknown>),
      restart: restarted,
      pollMs: 20,
      ...(options.refuseRemote ? { refuseRemote: true } : {}),
      ...(options.auto ? { auto: true } : {}),
      ...(options.quiet ? { quiet: options.quiet } : {}),
      ...(options.checkEveryMs === undefined ? {} : { checkEveryMs: options.checkEveryMs }),
    })
    const settled = async () => {
      for (let waited = 0; waited < 10_000; waited += 20) {
        const last = sent.at(-1)
        if (last && (last.ok === false || last.state === "restarting" || last.state === "up-to-date")) return last
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
      throw new Error(`no final answer: ${JSON.stringify(sent)}`)
    }
    return { script, sent, table, updater, restart, settled }
  }

  test("refuses what it cannot do, and answers the version it runs as up to date", () => {
    const plain = setUp()
    plain.updater.handle({ req: 1, version: "nope" })
    plain.updater.handle({ req: 2, version: "0.2.2" })
    expect(plain.sent).toEqual([
      { type: "update", req: 1, ok: false, reason: "invalid-version", message: '"nope" is not major.minor.patch' },
      { type: "update", req: 2, ok: true, state: "up-to-date" },
    ])
    const sourceless = setUp({ source: "" })
    sourceless.updater.handle({ req: 3, version: "0.9.0" })
    expect(sourceless.sent[0]).toMatchObject({ req: 3, ok: false, reason: "unsupported" })
    const fromSource = setUp({ script: WORKER })
    fromSource.updater.handle({ req: 4, version: "0.9.0" })
    expect(fromSource.sent[0]).toMatchObject({ req: 4, ok: false, reason: "unsupported" })
  })

  test("refuses a version its source does not offer, a file that fails its check, and one that does not start", async () => {
    const other = setUp()
    other.updater.handle({ req: 5, version: "0.8.0" })
    expect(other.sent[0]).toEqual({ type: "update", req: 5, ok: true, state: "downloading" })
    expect(await other.settled()).toMatchObject({ req: 5, ok: false, reason: "unavailable" })

    const tampered = setUp()
    served = { ...served, body: Buffer.concat([newer, Buffer.from("\n// changed in transit\n")]) }
    tampered.updater.handle({ req: 6, version: "0.9.0" })
    expect(await tampered.settled()).toMatchObject({ req: 6, ok: false, reason: "verification-failed" })

    const broken = Buffer.from("this is not a worker\n")
    served = { ...served, body: broken, sha256: createHash("sha256").update(broken).digest("hex") }
    const unstartable = setUp()
    unstartable.updater.handle({ req: 7, version: "0.9.0" })
    expect(await unstartable.settled()).toMatchObject({ req: 7, ok: false, reason: "verification-failed" })
    // A failed update leaves the running file alone and nothing behind it.
    expect(fs.readFileSync(unstartable.script, "utf8")).toBe("// the running worker\n")
    expect(fs.readdirSync(path.dirname(unstartable.script))).toEqual(["apex-machine-worker.mjs"])
    served = { ...served, body: newer, sha256: createHash("sha256").update(newer).digest("hex") }
  })

  test("waits for running commands, refuses new ones meanwhile, then swaps the file and restarts", async () => {
    const host = setUp()
    void host.table.start({ id: "long", argv: ["sleep", "0.5"], cwd: "~", env: {}, stdin: false } as never)
    await new Promise((resolve) => setTimeout(resolve, 50))
    host.updater.handle({ req: 8, version: "0.9.0", mode: "drain" })
    host.updater.handle({ req: 9, version: "0.9.0" })
    expect(host.sent[1]).toMatchObject({ req: 9, ok: false, reason: "busy" })
    for (let waited = 0; !host.sent.some((message) => message.state === "draining") && waited < 5_000; waited += 10)
      await new Promise((resolve) => setTimeout(resolve, 10))
    // While it drains, nothing new starts: the late command never joins the running one.
    void host.table.start({ id: "late", argv: ["sleep", "5"], cwd: "~", env: {}, stdin: false } as never)
    expect(host.table.running()).toBe(1)
    await host.restart
    const states = host.sent.filter((message) => message.req === 8).map((message) => message.state)
    expect(states).toEqual(["downloading", "draining", "restarting"])
    expect(host.sent.find((message) => message.state === "draining")).toMatchObject({ runningProcesses: 1 })
    expect(host.table.running()).toBe(0)
    expect(fs.readFileSync(host.script).equals(newer)).toBe(true)
    expect(fs.readFileSync(`${host.script}.previous`, "utf8")).toBe("// the running worker\n")
    expect(fs.statSync(host.script).mode & 0o777).toBe(0o755)
  })

  test("force stops running commands instead of waiting for them", async () => {
    const host = setUp()
    void host.table.start({ id: "forever", argv: ["sleep", "60"], cwd: "~", env: {}, stdin: false } as never)
    await new Promise((resolve) => setTimeout(resolve, 50))
    const started = Date.now()
    host.updater.handle({ req: 10, version: "0.9.0", mode: "force" })
    await host.restart
    expect(Date.now() - started).toBeLessThan(10_000)
    expect(host.table.running()).toBe(0)
  })

  const restartedWithin = (restart: Promise<void>, ms: number) =>
    Promise.race([restart.then(() => true), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), ms))])

  test("a host that refuses updates turns the home down, whatever the version", () => {
    const host = setUp({ refuseRemote: true })
    host.updater.handle({ req: 11, version: "0.9.0" })
    expect(host.sent).toEqual([
      { type: "update", req: 11, ok: false, reason: "refused", message: "this host does not take updates from the home" },
    ])
    expect(fs.readFileSync(host.script, "utf8")).toBe("// the running worker\n")
  })

  test("self-update: nothing to do when the source offers no newer version, and checks are spaced out", async () => {
    fetches = { manifest: 0, file: 0 }
    served = { ...served, version: "0.2.2" }
    const same = setUp({ auto: true })
    same.updater.connected()
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(fetches).toEqual({ manifest: 1, file: 0 })
    // A reconnection within the spacing does not ask again.
    same.updater.connected()
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(fetches.manifest).toBe(1)
    served = { ...served, version: "0.0.9" }
    const older = setUp({ auto: true, checkEveryMs: 0 })
    older.updater.connected()
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(fetches).toEqual({ manifest: 2, file: 0 })
    expect(await restartedWithin(older.restart, 100)).toBe(false)
    served = { ...served, version: "0.9.0" }
  })

  test("self-update waits for running work, uncollected output and a quiet home, refusing nothing meanwhile", async () => {
    let quiet = false
    const host = setUp({ auto: true, checkEveryMs: 0, quiet: () => quiet })
    void host.table.start({ id: "job", argv: ["sleep", "0.4"], cwd: "~", env: {}, stdin: false } as never)
    await new Promise((resolve) => setTimeout(resolve, 50))
    host.updater.connected()
    // The new version is fetched and checked straight away...
    for (let waited = 0; !fs.existsSync(path.join(path.dirname(host.script), ".apex-machine-worker.next-0.9.0.mjs")) && waited < 10_000; waited += 20)
      await new Promise((resolve) => setTimeout(resolve, 20))
    // ...but nothing is swapped while work is in progress, and new work is still taken.
    void host.table.start({ id: "more", argv: ["true"], cwd: "~", env: {}, stdin: false } as never)
    await new Promise((resolve) => setTimeout(resolve, 600))
    expect(host.table.list().map((entry) => entry.id).sort()).toEqual(["job", "more"])
    expect(fs.readFileSync(host.script, "utf8")).toBe("// the running worker\n")
    // Both have exited, but their output has not been collected: still no restart.
    expect(host.table.running()).toBe(0)
    expect(await restartedWithin(host.restart, 200)).toBe(false)
    host.table.release("job")
    host.table.release("more")
    // Collected, but the home is still busy.
    expect(await restartedWithin(host.restart, 200)).toBe(false)
    quiet = true
    expect(await restartedWithin(host.restart, 5_000)).toBe(true)
    expect(fs.readFileSync(host.script).equals(newer)).toBe(true)
    expect(host.sent.map((message) => message.state)).toEqual(["downloading", "restarting"])
    expect(host.sent.every((message) => message.req === undefined)).toBe(true)
  })

  test("self-update and refused requests together: the host updates only by itself", async () => {
    const host = setUp({ auto: true, refuseRemote: true, checkEveryMs: 0 })
    host.updater.handle({ req: 12, version: "0.9.0" })
    expect(host.sent[0]).toMatchObject({ req: 12, ok: false, reason: "refused" })
    host.updater.connected()
    expect(await restartedWithin(host.restart, 5_000)).toBe(true)
    expect(fs.readFileSync(host.script).equals(newer)).toBe(true)
  })
})

describe("a stop", () => {
  test("ends the worker within 3 s while a connection attempt is pending", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apex-update-stop-"))
    const sockets: net.Socket[] = []
    let accepted!: () => void
    const reached = new Promise<void>((resolve) => (accepted = resolve))
    // Accepts the TCP connection and never answers the WebSocket upgrade, so the attempt stays pending.
    const silent = net.createServer((socket) => {
      sockets.push(socket)
      accepted()
    })
    await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", resolve))
    try {
      const port = (silent.address() as net.AddressInfo).port
      const joined = spawnSync(process.execPath, [WORKER, "join", "-", "--state", dir], {
        input: joinAt(`ws://127.0.0.1:${port}/api/experimental/machine/link`),
        encoding: "utf8",
      })
      expect(joined.status).toBe(0)
      const child = spawn(process.execPath, [WORKER, "run", "--state", dir], { stdio: ["ignore", "ignore", "pipe"] })
      const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)))
      await reached
      const started = Date.now()
      child.kill("SIGTERM")
      expect(await exited).toBe(0)
      expect(Date.now() - started).toBeLessThan(3_500)
    } finally {
      for (const socket of sockets) socket.destroy()
      silent.close()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }, 30_000)
})

describe("the version command and the REE_* names", () => {
  test("version prints the worker's version, which is at least OpenCode's 0.2.0", () => {
    const out = spawnSync(process.execPath, [WORKER, "version"], { encoding: "utf8" })
    expect(out.status).toBe(0)
    expect(out.stdout.trim()).toBe(WORKER_VERSION)
    expect(WORKER_VERSION).toMatch(/^\d+\.\d+\.\d+$/)
    expect(newer("0.2.0", WORKER_VERSION)).toBe(false)
  })

  test("REE_JOIN and REE_WORKER_STATE are read when the APEX_MACHINE_ names are unset, and APEX_MACHINE_ names win", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apex-update-env-"))
    try {
      const join = joinAt("ws://127.0.0.1:9/api/experimental/machine/link")
      const legacy = spawnSync(process.execPath, [WORKER, "join"], {
        encoding: "utf8",
        env: { ...process.env, HOME: dir, REE_JOIN: join, REE_WORKER_STATE: path.join(dir, "legacy") },
      })
      expect(legacy.status).toBe(0)
      expect(fs.existsSync(path.join(dir, "legacy", "state.json"))).toBe(true)

      const preferred = spawnSync(process.execPath, [WORKER, "join"], {
        encoding: "utf8",
        env: {
          ...process.env,
          HOME: dir,
          APEX_MACHINE_JOIN: join,
          APEX_MACHINE_STATE: path.join(dir, "apex"),
          REE_JOIN: "ocjoin_not-used",
          REE_WORKER_STATE: path.join(dir, "ignored"),
        },
      })
      expect(preferred.status).toBe(0)
      expect(fs.existsSync(path.join(dir, "apex", "state.json"))).toBe(true)
      expect(fs.existsSync(path.join(dir, "ignored"))).toBe(false)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("update token", () => {
  test("the manifest request sends the token as a header, unless the source's query carries it", async () => {
    const seen: Array<{ url: string; authorization?: string }> = []
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(request) {
        seen.push({ url: new URL(request.url).pathname + new URL(request.url).search, authorization: request.headers.get("authorization") ?? undefined })
        return Response.json({ version: WORKER_VERSION, sha256: "0".repeat(64), path: "/ree/worker.mjs" })
      },
    })
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apex-update-token-"))
    try {
      const source = `http://127.0.0.1:${server.port}/ree/worker.json`
      const check = async (options: { source: string; token?: string }) => {
        const updater = new Updater({
          current: WORKER_VERSION,
          source: options.source,
          script: path.join(dir, "apex-machine-worker.mjs"),
          table: new ProcessTable(),
          send: () => {},
          restart: () => {},
          auto: true,
          checkEveryMs: 0,
          ...(options.token === undefined ? {} : { token: options.token }),
        })
        updater.connected()
        await new Promise((resolve) => setTimeout(resolve, 150))
      }
      seen.length = 0
      await check({ source, token: "header-token" })
      expect(seen[0]!.authorization).toBe("Bearer header-token")
      expect(seen[0]!.url.includes("header-token")).toBe(false)
      seen.length = 0
      await check({ source: `${source}?token=query-token`, token: "header-token" })
      expect(seen[0]!.authorization).toBe(undefined)
      expect(seen[0]!.url.includes("token=query-token")).toBe(true)
    } finally {
      server.stop(true)
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  test("the restarted worker's command line has no update URL or token; its environment has both", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apex-handover-"))
    try {
      // A stand-in for the updated worker: it records its own argument list and environment, then exits.
      const probe = path.join(dir, "probe.mjs")
      fs.writeFileSync(probe, 'import fs from "node:fs"\nfs.writeFileSync(process.env.PROBE_OUT, JSON.stringify({ argv: process.argv.slice(2), url: process.env.APEX_MACHINE_UPDATE_URL ?? null, token: process.env.APEX_MACHINE_UPDATE_TOKEN ?? null }))\n')
      const out = path.join(dir, "seen.json")
      const url = "https://door.example.test/ree/worker.json?token=query-part-of-url"
      const token = "header-token-0123456789abcdefghijklmnop"
      const { args, env } = handOverCommand(probe, dir, { updateSource: url, updateToken: token, refuseUpdates: false, autoUpdate: true, updateQuietSeconds: 60 })
      const run = spawnSync(process.execPath, args, { env: { ...env, PROBE_OUT: out }, encoding: "utf8" })
      expect(run.status).toBe(0)
      const seen = JSON.parse(fs.readFileSync(out, "utf8")) as { argv: string[]; url: string | null; token: string | null }
      const commandLine = seen.argv.join(" ")
      expect(commandLine.includes("--update-url")).toBe(false)
      expect(commandLine.includes(token)).toBe(false)
      expect(commandLine.includes("query-part-of-url")).toBe(false)
      expect(commandLine.includes("door.example.test")).toBe(false)
      expect(seen.argv[0]).toBe("run")
      expect(seen.url).toBe(url)
      expect(seen.token).toBe(token)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  test("after a hand-over the new worker keeps its update source and token; a command it runs sees neither", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apex-handover-env-"))
    const seen: Array<{ authorization: string | null }> = []
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(request) {
        seen.push({ authorization: request.headers.get("authorization") })
        return Response.json({ version: WORKER_VERSION, sha256: "0".repeat(64), path: "/ree/worker.mjs" })
      },
    })
    try {
      const token = "handover-token-0123456789abcdefghijklmnop"
      const url = `http://127.0.0.1:${server.port}/ree/worker.json`
      // A stand-in for the updated worker: it fetches the manifest with the updater it was given, then records its
      // argument list, its update settings and what a command it starts sees.
      const probe = path.join(dir, "probe.mjs")
      fs.writeFileSync(
        probe,
        [
          'import fs from "node:fs"',
          'import { spawnSync } from "node:child_process"',
          `import { commandEnvironment } from ${JSON.stringify(path.resolve(import.meta.dir, "../machines/worker/settings.ts"))}`,
          `import { ProcessTable } from ${JSON.stringify(path.resolve(import.meta.dir, "../machines/worker/processes.ts"))}`,
          `import { Updater } from ${JSON.stringify(path.resolve(import.meta.dir, "../machines/worker/update.ts"))}`,
          `import { WORKER_VERSION } from ${JSON.stringify(path.resolve(import.meta.dir, "../machines/worker/version.ts"))}`,
          "const updater = new Updater({ current: WORKER_VERSION, source: process.env.APEX_MACHINE_UPDATE_URL, token: process.env.APEX_MACHINE_UPDATE_TOKEN, script: process.argv[1], table: new ProcessTable(), send: () => {}, restart: () => {}, auto: true, checkEveryMs: 0 })",
          "updater.connected()",
          "await new Promise((resolve) => setTimeout(resolve, 300))",
          'const command = spawnSync("sh", ["-c", "env"], { encoding: "utf8", env: commandEnvironment() }).stdout',
          "fs.writeFileSync(process.env.PROBE_OUT, JSON.stringify({ argv: process.argv.slice(2), url: process.env.APEX_MACHINE_UPDATE_URL ?? null, token: process.env.APEX_MACHINE_UPDATE_TOKEN ?? null, shell: process.env.APEX_MACHINE_SHELL ?? null, command }))",
        ].join("\n"),
      )
      const out = path.join(dir, "seen.json")
      const { args, env } = handOverCommand(probe, dir, {
        settings: { APEX_MACHINE_SHELL: "/bin/sh" },
        updateSource: url,
        updateToken: token,
        refuseUpdates: false,
        autoUpdate: true,
        updateQuietSeconds: 60,
      })
      // Asynchronous: the update source in this process must answer the probe's manifest request while it runs.
      const status = await new Promise<number | null>((resolve) => {
        const child = spawn(process.execPath, args, { env: { ...env, PROBE_OUT: out }, stdio: "ignore" })
        child.once("exit", (code) => resolve(code))
      })
      expect(status).toBe(0)
      const result = JSON.parse(fs.readFileSync(out, "utf8")) as { argv: string[]; url: string | null; token: string | null; shell: string | null; command: string }
      // The new worker fetched the manifest with its token, in the header, since the source's query does not carry it.
      expect(seen.length > 0).toBe(true)
      expect(seen[0]!.authorization).toBe(`Bearer ${token}`)
      expect(result.url).toBe(url)
      expect(result.token).toBe(token)
      expect(result.shell).toBe("/bin/sh")
      expect(result.argv.join(" ").includes(token)).toBe(false)
      expect(result.argv.join(" ").includes(url)).toBe(false)
      expect(result.command.includes(token)).toBe(false)
      expect(result.command.includes(url)).toBe(false)
      expect(/^(APEX_MACHINE_|REE_)/m.test(result.command)).toBe(false)
    } finally {
      server.stop(true)
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

await runAll()
