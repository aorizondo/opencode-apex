// End to end against a real OpenCode server: a private one, started here with its own configuration, data, state and
// cache folders and its own port, and stopped at the end. It never reads or changes the developer's OpenCode, nor a
// server that is already running. The remote hosts are the mock ones (a folder and a local worker process): nothing is
// downloaded and nothing leaves this computer. Not part of npm test: run it by hand with
// `OPENCODE_CLI=/path/to/opencode-cli bun scripts/machines-e2e.ts`. Skipped without $OPENCODE_CLI; refused below OpenCode
// 2.7.0, and refused for the installed OpenCode unless OPENCODE_E2E_ALLOW_INSTALLED=1. Unofficial: not affiliated with or supported by OpenCode.

import { spawn, spawnSync, type ChildProcess } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import fs from "node:fs"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { startMockApi } from "../machines/mock/api"
import { workerPid } from "../machines/mock/host"
import { createManager, type Manager, type MachinesConfig } from "../machines/manager"
import { MachinesDoor } from "../daemon/machines-door"
import { afterAll, beforeAll, describe, expect, runAll, test } from "../test/machines-harness"

// The CLI comes only from $OPENCODE_CLI: no default points at an install. The user's installed OpenCode (/usr/bin/opencode
// and /usr/share/opencode/opencode-cli) is refused unless OPENCODE_E2E_ALLOW_INSTALLED=1.
const CLI = process.env.OPENCODE_CLI ?? ""
const INSTALLED = ["/usr/bin/opencode", "/usr/share/opencode/opencode-cli"]
const MIN_VERSION = [2, 7, 0]
const PROJECT = path.resolve(import.meta.dir, "..")
const PASSWORD = "apex-machines-e2e-password"
const TOKEN = "apex-machines-e2e-token"

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const sha256 = (file: string) => createHash("sha256").update(fs.readFileSync(file)).digest("hex")
// The node on the PATH when it has a global WebSocket (Node 22 or newer), else this bun: a worker under an old node cannot connect.
const runtimeBin = () => {
  const node = Bun.which("node")
  return node && spawnSync(node, ["-e", 'process.exit(typeof WebSocket === "function" ? 0 : 1)']).status === 0 ? node : process.execPath
}
const count = (text: string, needle: string) => text.split(needle).length - 1

const freePort = () => {
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() })
  const port = probe.port!
  void probe.stop(true)
  return port
}

if (!CLI) {
  console.log("skipped: set OPENCODE_CLI to an OpenCode 2.7.0 or later CLI")
  process.exit(0)
}
if (!fs.existsSync(CLI)) {
  console.log(`skipped: no OpenCode CLI at ${CLI}`)
  process.exit(0)
}
if (INSTALLED.some((installed) => path.resolve(CLI) === installed || fs.realpathSync(CLI) === installed) && process.env.OPENCODE_E2E_ALLOW_INSTALLED !== "1") {
  console.error(`refused: ${CLI} is the installed OpenCode; set OPENCODE_E2E_ALLOW_INSTALLED=1 to use it`)
  process.exit(1)
}
{
  const version = spawnSync(CLI, ["--version"], { encoding: "utf8" })
  const found = /(\d+)\.(\d+)\.(\d+)/.exec(`${version.stdout}${version.stderr}`)
  if (!found) {
    console.error(`refused: could not read the version of ${CLI}`)
    process.exit(1)
  }
  const parts = found.slice(1).map(Number)
  const order = parts.map((part, i) => Math.sign(part - MIN_VERSION[i]!)).find((sign) => sign !== 0) ?? 0
  if (order < 0) {
    console.error(`refused: OpenCode ${parts.join(".")} is below ${MIN_VERSION.join(".")}`)
    process.exit(1)
  }
  console.log(`OpenCode CLI: ${CLI} (${version.stdout.trim()})`)
}

let root = ""
let server: ChildProcess | undefined
let serverUrl = ""
let api: ReturnType<typeof startMockApi> | undefined
let manager: Manager
const serverLog: string[] = []

const request = async (method: string, route: string, body?: unknown) => {
  const response = await fetch(new URL(route, serverUrl), {
    method,
    headers: {
      authorization: `Basic ${Buffer.from(`opencode:${PASSWORD}`).toString("base64")}`,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const textOf = await response.text()
  return { status: response.status, text: textOf, json: () => JSON.parse(textOf) }
}

const machineStatus = async (name: string) =>
  (request("GET", "/api/experimental/machine") as Promise<{ json: () => { data: Array<{ id: string; status: { type: string } }> } }>)
    .then((response) => response.json().data.find((machine) => machine.id === name)?.status.type)

const shell = async (cwd: string, command: string) => {
  const created = await request("POST", "/api/shell", { command, cwd })
  expect(created.status).toBe(200)
  return created.json().data as { id: string; file: string; cwd: string }
}

const shellDone = async (id: string, timeoutMs = 20_000) => {
  const deadline = Date.now() + timeoutMs
  while (true) {
    const info = (await request("GET", `/api/shell/${id}`)).json().data as { status: string; exit?: number }
    if (info.status !== "running") return info
    if (Date.now() > deadline) throw new Error(`shell ${id} is still running`)
    await sleep(100)
  }
}

const shellOutput = async (id: string) => ((await request("GET", `/api/shell/${id}/output`)).json().data as { output: string }).output

const waitStatus = async (name: string, wanted: string) => {
  for (let waited = 0; (await machineStatus(name)) !== wanted && waited < 10_000; waited += 100) await sleep(100)
  return machineStatus(name)
}

describe("against a private OpenCode server", () => {
  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "apex-machines-e2e-"))
    for (const dir of ["config", "data", "state", "cache", "cwd", "hosts"]) fs.mkdirSync(path.join(root, dir))
    const port = freePort()
    serverUrl = `http://127.0.0.1:${port}`
    server = spawn(CLI, ["serve", "--hostname", "127.0.0.1", "--port", String(port), "--print-logs"], {
      cwd: path.join(root, "cwd"),
      env: {
        ...process.env,
        // Every directory OpenCode reads or writes is under `root`: its configuration, database, keys and cache.
        XDG_CONFIG_HOME: path.join(root, "config"),
        XDG_DATA_HOME: path.join(root, "data"),
        XDG_STATE_HOME: path.join(root, "state"),
        XDG_CACHE_HOME: path.join(root, "cache"),
        OPENCODE_FLAGS: "machines",
        OPENCODE_SERVER_PASSWORD: PASSWORD,
        OPENCODE_DISABLE_AUTOUPDATE: "1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    })
    await new Promise<void>((resolve, reject) => {
      const onData = (chunk: Buffer) => {
        const lines = chunk.toString("utf8")
        serverLog.push(lines)
        if (lines.includes("server listening")) resolve()
      }
      server!.stdout!.on("data", onData)
      server!.stderr!.on("data", onData)
      server!.once("exit", (code) => reject(new Error(`the OpenCode server exited with ${code}: ${serverLog.join("")}`)))
      setTimeout(() => reject(new Error(`the OpenCode server did not start: ${serverLog.join("")}`)), 40_000)
    })
    // The mock hosts live under this throwaway root, in this process (the mock API and the worker probes) and in the children.
    process.env.APEX_MOCK_ROOT = path.join(root, "hosts")
    const apiPort = freePort()
    api = startMockApi({ port: apiPort, token: TOKEN })
    const config: MachinesConfig = {
      server: { url: serverUrl, password: PASSWORD },
      providers: {
        // A provider driven by commands, as `ssh`, `podman` or a cloud CLI would be.
        "mock-exec": {
          create: { exec: [process.execPath, path.join(PROJECT, "machines", "mock", "host.ts"), "create", "{{name}}"], stdin: "{{join}}", capture: "json" },
          connect: { exec: [process.execPath, path.join(PROJECT, "machines", "mock", "host.ts"), "connect", "{{name}}"], stdin: "{{join?}}" },
          suspend: { exec: [process.execPath, path.join(PROJECT, "machines", "mock", "host.ts"), "suspend", "{{name}}"] },
          destroy: { exec: [process.execPath, path.join(PROJECT, "machines", "mock", "host.ts"), "destroy", "{{name}}"] },
          onlineTimeoutMs: 20_000,
        },
        // A provider driven by HTTP requests, as a cloud API would be.
        "mock-http": {
          vars: { api: `http://127.0.0.1:${apiPort}` },
          create: {
            http: {
              url: "{{vars.api}}/hosts",
              headers: { authorization: "Bearer {{env.APEX_E2E_TOKEN}}" },
              json: { name: "{{name}}", join: "{{join}}" },
              capture: { hostId: "id" },
            },
          },
          connect: { http: { method: "POST", url: "{{vars.api}}/hosts/{{binding.hostId}}/start", headers: { authorization: "Bearer {{env.APEX_E2E_TOKEN}}" }, json: { join: "{{join?}}" } } },
          suspend: { http: { method: "POST", url: "{{vars.api}}/hosts/{{binding.hostId}}/stop", headers: { authorization: "Bearer {{env.APEX_E2E_TOKEN}}" } } },
          destroy: { http: { method: "DELETE", url: "{{vars.api}}/hosts/{{binding.hostId}}", headers: { authorization: "Bearer {{env.APEX_E2E_TOKEN}}" } } },
          onlineTimeoutMs: 20_000,
        },
      },
    }
    manager = createManager({
      config,
      root,
      workerPath: path.join(PROJECT, "machines", "worker", "main.ts"),
      stateDir: path.join(root, "state-machines"),
      env: { ...process.env, APEX_MOCK_ROOT: path.join(root, "hosts"), APEX_E2E_TOKEN: TOKEN },
    })
  }, 60_000)

  afterAll(async () => {
    for (const name of ["build-exec", "build-http"]) await manager?.destroy(name).catch(() => {})
    await api?.stop(true)
    server?.kill("SIGTERM")
    if (server && server.exitCode === null) await new Promise((resolve) => server!.once("exit", resolve))
    fs.rmSync(root, { recursive: true, force: true })
  }, 30_000)

  test("the private server has machines on and none yet", async () => {
    const list = await request("GET", "/api/experimental/machine")
    expect(list.status).toBe(200)
    expect(list.json().data).toEqual([])
  })

  test("a provider made of commands brings an environment online", async () => {
    const result = await manager.up("build-exec", { provider: "mock-exec" })
    expect(result.binding.dir).toBe(path.join(root, "hosts", "build-exec"))
    expect(await machineStatus("build-exec")).toBe("online")
  }, 40_000)

  test("a shell command runs on the environment, with its output there", async () => {
    const home = path.join(root, "hosts", "build-exec", "home")
    const run = await shell("build-exec:~", 'mkdir -p proj && cd proj && echo "built in $(pwd)" | tee artifact.txt')
    expect(run.cwd).toBe(home)
    expect(await shellDone(run.id)).toMatchObject({ status: "exited", exit: 0 })
    expect(await shellOutput(run.id)).toBe(`built in ${home}/proj\n`)
  }, 40_000)

  test("a failing command reports its exit code", async () => {
    const run = await shell("build-exec:~", "echo before; exit 3")
    expect(await shellDone(run.id)).toMatchObject({ status: "exited", exit: 3 })
    expect(await shellOutput(run.id)).toBe("before\n")
  }, 40_000)

  test("a command survives a dropped connection and reports its exit after the reconnect", async () => {
    const run = await shell("build-exec:~", "sleep 3; echo survived")
    await sleep(500)
    // The worker's own diagnostic signal: it drops the link and keeps its processes.
    process.kill(workerPid("build-exec")!, "SIGUSR2")
    expect(await shellDone(run.id, 30_000)).toMatchObject({ status: "exited", exit: 0 })
    expect(await shellOutput(run.id)).toBe("survived\n")
    expect(await machineStatus("build-exec")).toBe("online")
  }, 60_000)

  test("suspend takes it offline, and up brings the same machine back", async () => {
    await manager.suspend("build-exec")
    expect(await waitStatus("build-exec", "offline")).toBe("offline")
    await manager.up("build-exec")
    expect(await machineStatus("build-exec")).toBe("online")
  }, 60_000)

  test("rejoin brings back an environment whose worker lost its identity", async () => {
    await manager.suspend("build-exec")
    fs.rmSync(path.join(root, "hosts", "build-exec", "worker"), { recursive: true, force: true })
    await manager.up("build-exec", { rejoin: true })
    expect(await machineStatus("build-exec")).toBe("online")
  }, 60_000)

  test("a provider made of HTTP requests does the same", async () => {
    const result = await manager.up("build-http", { provider: "mock-http" })
    expect(result.binding).toEqual({ hostId: "build-http" })
    expect(await machineStatus("build-http")).toBe("online")
    const run = await shell("build-http:~", "echo over http")
    expect(await shellDone(run.id)).toMatchObject({ status: "exited", exit: 0 })
    expect(await shellOutput(run.id)).toBe("over http\n")
    await manager.suspend("build-http")
    expect(await waitStatus("build-http", "offline")).toBe("offline")
  }, 60_000)

  test("destroy releases the environment and the server forgets the machine", async () => {
    await manager.destroy("build-exec")
    await manager.destroy("build-http")
    expect(await machineStatus("build-exec")).toBeUndefined()
    expect(await machineStatus("build-http")).toBeUndefined()
    expect(fs.existsSync(path.join(root, "hosts", "build-exec"))).toBe(false)
    expect(await manager.list()).toEqual([])
  }, 60_000)

  // The door in front of the server, the worker as a host runs it, and the update protocol. Every host is a folder under
  // the throwaway root, a worker process started here, and every process is stopped at the end.
  describe("the door, the worker and the update protocol", () => {
    const DOOR_TOKEN = randomBytes(24).toString("base64url")
    const WORKER_SOURCE = path.join(PROJECT, "machines", "worker", "main.ts")
    const guests: ChildProcess[] = []
    let doorDir = ""
    let doorPort = 0
    let base = ""
    let built = ""
    let next = ""
    let supervisor: MachinesDoor | undefined
    let labName = ""
    let labWorker: ChildProcess | undefined
    let lab: ReturnType<typeof guest> | undefined
    const doorSupervisor: string[] = []

    /** Opens one raw connection to the door, writes each step after its delay, and returns what came back. */
    const exchange = (steps: Array<{ at: number; bytes: string }>) =>
      new Promise<string>((resolve) => {
        const socket = net.connect(doorPort, "127.0.0.1")
        let text = ""
        socket.on("data", (chunk) => (text += chunk.toString("latin1")))
        socket.on("error", () => socket.destroy())
        for (const step of steps) setTimeout(() => socket.writable && socket.write(step.bytes), step.at)
        const finish = () => {
          socket.destroy()
          resolve(text)
        }
        socket.on("close", finish)
        setTimeout(finish, steps.at(-1)!.at + 1200)
      })

    const doorLog = () => (fs.existsSync(path.join(doorDir, "door.log")) ? fs.readFileSync(path.join(doorDir, "door.log"), "utf8") : "")
    const auth = { authorization: `Bearer ${DOOR_TOKEN}` }

    const build = (outfile: string, version?: string) => {
      const built = spawnSync(process.execPath, ["build", WORKER_SOURCE, "--target=node", ...(version ? ["--define", `APEX_MACHINE_BUILD_VERSION="${version}"`] : []), "--outfile", outfile], { encoding: "utf8" })
      if (built.status !== 0) throw new Error(`building ${outfile} failed: ${built.stderr}`)
      return outfile
    }

    /** The door's child payload: the worker it serves is `worker`; its link goes to the door's own port, not the server's. */
    const doorPayload = (worker: string) => ({
      token: DOOR_TOKEN,
      tokenInQuery: false,
      publicUrl: base,
      port: doorPort,
      policy: { open: false, fixed: "names", fixedNames: ["ops"], protectedNames: ["keeper"] },
      machines: {
        // No linkUrl: the door dials itself (its public URL as a WebSocket), and the join strings carry that address.
        server: { url: serverUrl, password: PASSWORD },
        providers: {},
        worker: { path: worker },
      },
      configDir: doorDir,
      stateDir: path.join(doorDir, "state"),
      bundledWorker: built,
      server: { url: serverUrl, password: PASSWORD },
      logFile: path.join(doorDir, "door.log"),
    })

    const startDoor = async (worker: string) => {
      await supervisor!.start({ payload: doorPayload(worker), route: "machines-e2e" })
    }

    /** A host: a folder with its own home, where the worker is installed and runs. */
    const guest = (label: string) => {
      const dir = fs.mkdtempSync(path.join(root, `${label}-`))
      const home = path.join(dir, "home")
      fs.mkdirSync(home)
      return { dir, home, state: path.join(home, ".apex-machine", "state"), bin: path.join(home, ".apex-machine", "apex-machine-worker.mjs"), log: path.join(dir, "worker.log") }
    }

    /** Runs the script the door generates for `query` with sh, in the host's home: the host joins the server. Returns the machine name. */
    const provision = async (host: ReturnType<typeof guest>, query: string, env: Record<string, string> = {}) => {
      const response = await fetch(`${base}/ree/worker-id.sh?${query}`, { headers: auth })
      expect(response.status).toBe(200)
      const script = path.join(host.dir, "provision.sh")
      fs.writeFileSync(script, await response.text(), { mode: 0o700 })
      const ran = spawnSync("sh", [script], { env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: host.home, ...env }, encoding: "utf8", timeout: 60_000 })
      expect({ status: ran.status, stderr: ran.stderr }).toMatchObject({ status: 0 })
      return fs.readFileSync(path.join(host.home, ".apex-machine", "name"), "utf8").trim()
    }

    /** The worker as a host runs it after the script: `run` with the state the script wrote. */
    const startWorker = (host: ReturnType<typeof guest>, flags: string[] = [], env: Record<string, string> = {}) => {
      const log = fs.openSync(host.log, "a", 0o600)
      const child = spawn(runtimeBin(), [host.bin, "run", "--state", host.state, ...flags], {
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: host.home, ...env },
        stdio: ["ignore", log, log],
      })
      fs.closeSync(log)
      guests.push(child)
      return child
    }

    const statusOf = async (name: string) =>
      ((await request("GET", "/api/experimental/machine")).json().data as Array<{ id: string; status: { type: string; version?: string } }>).find(
        (machine) => machine.id === name,
      )?.status

    const waitFor = async (check: () => Promise<boolean>, ms: number) => {
      const deadline = Date.now() + ms
      while (!(await check())) {
        if (Date.now() > deadline) return false
        await sleep(100)
      }
      return true
    }

    const waitOnline = (name: string, version?: string) =>
      waitFor(async () => (await statusOf(name))?.type === "online" && (version === undefined || (await statusOf(name))?.version === version), 25_000)

    const cli = async (...args: string[]) => {
      const proc = Bun.spawn([CLI, "machine", ...args, "--server", serverUrl], {
        env: {
          ...process.env,
          XDG_CONFIG_HOME: path.join(root, "config"),
          XDG_DATA_HOME: path.join(root, "data"),
          XDG_STATE_HOME: path.join(root, "state"),
          XDG_CACHE_HOME: path.join(root, "cache"),
          OPENCODE_FLAGS: "machines",
          OPENCODE_SERVER_PASSWORD: PASSWORD,
          OPENCODE_DISABLE_AUTOUPDATE: "1",
        },
        stdout: "pipe",
        stderr: "pipe",
      })
      const code = await proc.exited
      return { code, output: (await new Response(proc.stdout).text()) + (await new Response(proc.stderr).text()) }
    }

    const versionOf = (file: string) =>
      spawnSync(runtimeBin(), [file, "version"], { encoding: "utf8", env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: os.tmpdir() } }).stdout.trim()

    const stopWorker = async (child: ChildProcess) => {
      if (child.exitCode !== null) return
      child.kill("SIGTERM")
      const exited = await waitFor(async () => child.exitCode !== null, 4_000)
      if (!exited) child.kill("SIGKILL")
    }

    beforeAll(async () => {
      doorDir = fs.mkdtempSync(path.join(root, "door-"))
      fs.mkdirSync(path.join(root, "build"))
      built = build(path.join(root, "build", "v0.2.2.mjs"))
      next = build(path.join(root, "build", "v0.2.3.mjs"), "0.2.3")
      doorPort = freePort()
      base = `http://127.0.0.1:${doorPort}`
      supervisor = new MachinesDoor({ file: path.join(doorDir, "machines-door.json"), log: (line) => doorSupervisor.push(line), backoffMs: [50] })
      await startDoor(built)
    }, 120_000)

    afterAll(async () => {
      for (const child of guests) await stopWorker(child)
      await supervisor?.stop()
    }, 30_000)

    test("door provisioning: the script joins a host, and the machine is online with its link through the door", async () => {
      // The door's machines configuration names no linkUrl: the address the host dials is the door's own.
      expect((doorPayload(built).machines.server as Record<string, unknown>).linkUrl).toBeUndefined()
      expect(supervisor!.status().state).toBe("running")
      lab = guest("lab")
      labName = await provision(lab, "name=lab")
      expect(labName.startsWith("lab-")).toBe(true)
      expect(doorLog()).toContain(`invited ${labName}`)
      labWorker = startWorker(lab)
      expect(await waitOnline(labName)).toBe(true)
      // The door's token is in no file under the host's home (the script, the worker, its state): it only ever mints joins.
      const tokenFiles = (folder: string): string[] =>
        fs.readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
          const file = path.join(folder, entry.name)
          if (entry.isDirectory()) return tokenFiles(file)
          return fs.readFileSync(file, "utf8").includes(DOOR_TOKEN) ? [file] : []
        })
      expect(tokenFiles(lab.home)).toEqual([])
      expect(fs.existsSync(path.join(lab.home, ".apex-machine", "state", "update-token"))).toBe(false)
      const listed = await cli("list")
      expect(listed.code).toBe(0)
      expect(listed.output).toContain(labName)
      const state = JSON.parse(fs.readFileSync(path.join(lab.state, "state.json"), "utf8")) as { urls: string[] }
      expect(state.urls[0]).toBe(`ws://127.0.0.1:${doorPort}/api/experimental/machine/link`)
      expect(count(doorLog(), "GET /api/experimental/machine/link link")).toBeGreaterThan(0)
      console.log(`    door: ${count(doorLog(), "link link")} link(s) passed through, ${count(doorLog(), "invited ")} invite(s)`)
    }, 120_000)

    test("the door: a plain link request, or any request pipelined with a WebSocket opening, gets no answer from the server", async () => {
      const basic = `Basic ${Buffer.from(`opencode:${PASSWORD}`).toString("base64")}`
      const plainLink = "GET /api/experimental/machine/link HTTP/1.1\r\nhost: door\r\nconnection: keep-alive\r\n\r\n"
      const opening = `GET /api/experimental/machine/link HTTP/1.1\r\nhost: door\r\nconnection: Upgrade\r\nupgrade: websocket\r\nsec-websocket-version: 13\r\nsec-websocket-key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n`
      for (const authorization of [undefined, basic]) {
        const session = `GET /api/session HTTP/1.1\r\nhost: door\r\n${authorization ? `authorization: ${authorization}\r\n` : ""}\r\n`
        // The plain link request, then the API request on the same socket: the second gets nothing.
        const plain = await exchange([{ at: 0, bytes: plainLink }, { at: 300, bytes: session }])
        expect(plain.split("HTTP/1.1 ").length - 1).toBe(1)
        expect(plain.includes("HTTP/1.1 400")).toBe(true)
        expect(plain.includes("HTTP/1.1 200")).toBe(false)
        // A WebSocket opening with the API request pipelined behind it: refused before the server, never answered.
        const pipelined = await exchange([{ at: 0, bytes: opening + session }])
        expect(pipelined.includes("HTTP/1.1 200")).toBe(false)
        expect(pipelined.includes("HTTP/1.1 101")).toBe(false)
        expect(pipelined.includes("HTTP/1.1 400")).toBe(true)
      }
      // The same API request with the right Basic header, sent straight to the server, is answered: the proof is the door's.
      const direct = await fetch(`${serverUrl}/api/session`, { headers: { authorization: basic } })
      expect(direct.status).toBe(200)
    }, 60_000)

    test("a command runs on the provisioned machine, through the server", async () => {
      const run = await shell(`${labName}:~`, "echo through-the-door")
      expect(await shellDone(run.id)).toMatchObject({ status: "exited", exit: 0 })
      expect(await shellOutput(run.id)).toBe("through-the-door\n")
    }, 40_000)

    test("opencode machine update: a plain update is up to date; --to 0.2.3 replaces the worker, which returns on 0.2.3 with its identity", async () => {
      await startDoor(next)
      const manifest = (await (await fetch(`${base}/ree/worker.json`, { headers: auth })).json()) as Record<string, string>
      expect(manifest).toEqual({ version: "0.2.3", sha256: sha256(next), path: "/ree/worker.mjs" })
      expect(await waitOnline(labName)).toBe(true)
      const plain = await request("POST", `/api/experimental/machine/${labName}/update`, {})
      expect(plain.json().data).toMatchObject({ state: "up-to-date" })
      expect((await cli("update", labName)).code).toBe(0)
      const pid = labWorker!.pid
      const before = sha256(lab!.bin)
      expect(before).toBe(sha256(built))
      const asked = await cli("update", labName, "--to", "0.2.3", "--wait")
      expect(asked).toMatchObject({ code: 0 })
      expect(await waitOnline(labName, "0.2.3")).toBe(true)
      expect(sha256(lab!.bin)).toBe(sha256(next))
      expect(sha256(`${lab!.bin}.previous`)).toBe(before)
      expect(labWorker!.pid).toBe(pid)
      expect(labWorker!.exitCode).toBe(null)
      expect(versionOf(lab!.bin)).toBe("0.2.3")
      expect((await cli("list")).output).toContain(labName)
    }, 120_000)

    test("--refuse-updates: the home's update is refused and the worker stays as it was", async () => {
      const refuser = guest("refuser")
      const name = await provision(refuser, "name=refuser")
      // The host runs the 0.2.2 file; the door serves 0.2.3, which the refusal must leave alone.
      fs.copyFileSync(built, refuser.bin)
      const child = startWorker(refuser, ["--refuse-updates"])
      expect(await waitOnline(name, "0.2.2")).toBe(true)
      const asked = await cli("update", name, "--to", "0.2.3")
      expect(asked.code).not.toBe(0)
      expect(asked.output).toContain("does not take updates from the home")
      expect(sha256(refuser.bin)).toBe(sha256(built))
      expect(child.exitCode).toBe(null)
      expect(await statusOf(name)).toMatchObject({ type: "online", version: "0.2.2" })
    }, 120_000)

    test("--auto-update: the newer version is applied once idle; a running command is not interrupted", async () => {
      const auto = guest("auto")
      const name = await provision(auto, "name=auto")
      fs.copyFileSync(built, auto.bin)
      const child = startWorker(auto, ["--auto-update", "--update-quiet", "3"], { APEX_MACHINE_UPDATE_CHECK_EVERY: "0" })
      expect(await waitOnline(name, "0.2.2")).toBe(true)
      const job = await shell(`${name}:~`, "sleep 5; echo kept")
      await sleep(3_000)
      expect(sha256(auto.bin)).toBe(sha256(built))
      expect(child.exitCode).toBe(null)
      expect(await shellDone(job.id, 30_000)).toMatchObject({ status: "exited", exit: 0 })
      expect(await shellOutput(job.id)).toBe("kept\n")
      expect(await waitOnline(name, "0.2.3")).toBe(true)
      expect(sha256(auto.bin)).toBe(sha256(next))
      expect(child.exitCode).toBe(null)
    }, 120_000)

    test("a dropped link (SIGUSR2): the worker reconnects as the same machine, with no new invite", async () => {
      const links = count(doorLog(), "link link")
      const invites = count(doorLog(), "invited ")
      labWorker!.kill("SIGUSR2")
      expect(await waitFor(async () => count(doorLog(), "link link") > links, 15_000)).toBe(true)
      expect(await waitOnline(labName)).toBe(true)
      expect(count(doorLog(), "invited ")).toBe(invites)
      expect(labWorker!.exitCode).toBe(null)
    }, 60_000)

    test("fast stop: SIGTERM ends the connected worker within 3.5 s", async () => {
      const started = Date.now()
      const code = await new Promise<number | null>((resolve) => {
        if (labWorker!.exitCode !== null) return resolve(labWorker!.exitCode)
        labWorker!.once("exit", (exitCode) => resolve(exitCode))
        labWorker!.kill("SIGTERM")
      })
      const elapsed = Date.now() - started
      console.log(`    stop: exit ${code} after ${elapsed} ms`)
      expect(code).toBe(0)
      expect(elapsed).toBeLessThan(3500)
      expect(await waitFor(async () => (await statusOf(labName))?.type !== "online", 10_000)).toBe(true)
    }, 30_000)

    test("door policy: fixed=1 takes over a name in fixedNames; a protected name is refused (403) and its host stays online", async () => {
      const first = guest("ops-first")
      expect(await provision(first, "name=ops&fixed=1")).toBe("ops")
      startWorker(first)
      expect(await waitOnline("ops")).toBe(true)
      const second = guest("ops-second")
      expect(await provision(second, "name=ops&fixed=1")).toBe("ops")
      startWorker(second)
      expect(await waitOnline("ops")).toBe(true)
      expect(doorLog()).toContain("invited ops")

      const keeper = guest("keeper")
      const keeperName = await provision(keeper, "name=keeper")
      startWorker(keeper)
      expect(await waitOnline(keeperName)).toBe(true)
      const refused = await fetch(`${base}/ree/worker-id.sh?name=keeper&fixed=1`, { headers: auth })
      expect(refused.status).toBe(403)
      expect(await refused.text()).toContain("refused")
      const notInList = await fetch(`${base}/ree/worker-id.sh?name=stranger&fixed=1`, { headers: auth })
      expect(notInList.status).toBe(403)
      expect(await statusOf(keeperName)).toMatchObject({ type: "online" })
    }, 150_000)

    test("a host whose first node has no WebSocket: the script skips it and joins through bun behind it", async () => {
      const host = guest("oldnode")
      const shims = path.join(host.dir, "shims")
      fs.mkdirSync(shims)
      // The first node on the PATH reports Node 20 and fails the WebSocket probe.
      fs.writeFileSync(path.join(shims, "node"), '#!/bin/sh\nif [ "$1" = -p ]; then echo v20.19.2; exit 0; fi\nexit 1\n', { mode: 0o755 })
      const bins = path.join(host.dir, "bin")
      fs.mkdirSync(bins)
      fs.symlinkSync(process.execPath, path.join(bins, "bun"))
      const name = await provision(host, "name=oldnode", { PATH: `${shims}:${bins}:${process.env.PATH ?? "/usr/bin:/bin"}` })
      expect(name.startsWith("oldnode-")).toBe(true)
      expect(fs.existsSync(host.bin)).toBe(true)
      startWorker(host)
      expect(await waitOnline(name)).toBe(true)
    }, 120_000)
  })
})

await runAll()
