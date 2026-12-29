// End to end against a real OpenCode server: a private one, started here with its own configuration, data, state and
// cache folders and its own port, and stopped at the end. It never reads or changes the developer's OpenCode, nor a
// server that is already running. The remote hosts are the mock ones (a folder and a local worker process): nothing is
// downloaded and nothing leaves this computer. Not part of npm test: run it by hand with `bun scripts/machines-e2e.ts`.
// Skipped when the OpenCode CLI is not installed. Set $OPENCODE_CLI to point at another build. Unofficial: not
// affiliated with or supported by OpenCode.

import { spawn, type ChildProcess } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { startMockApi } from "../machines/mock/api"
import { workerPid } from "../machines/mock/host"
import { createManager, type Manager, type MachinesConfig } from "../machines/manager"
import { afterAll, beforeAll, describe, expect, runAll, test } from "../test/machines-harness"

const CLI = process.env.OPENCODE_CLI ?? "/usr/share/opencode/opencode-cli"
const PROJECT = path.resolve(import.meta.dir, "..")
const PASSWORD = "apex-machines-e2e-password"
const TOKEN = "apex-machines-e2e-token"

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

const freePort = () => {
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() })
  const port = probe.port!
  void probe.stop(true)
  return port
}

if (!fs.existsSync(CLI)) {
  console.log(`skipped: no OpenCode CLI at ${CLI}`)
  process.exit(0)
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
})

await runAll()
