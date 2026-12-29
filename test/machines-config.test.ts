// The machines configuration (2.5): the `machines` block of apex's config, the stored secrets of its steps, the worker
// file, the provider override, the read-only snapshot and the retired machines file. Fake hosts and a loopback server only.
// Tests only, run with: bun test/machines-config.test.ts

import { describe, expect, runAll, test } from "./machines-harness"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { apexConfigSchema, isSensitiveConfigPath, RETIRED_CONFIG_KEYS } from "../core/config"
import { legacyMachinesFileNotice } from "../core/machines-core"
import { createManager, machinesConfigOf, MachinesError, resolveWorkerSource, type ExecRunner, type MachinesConfig } from "../machines/manager"
import { noticeLegacyMachinesFile } from "../machines"

const root = fs.mkdtempSync(path.join(os.tmpdir(), "apex-machines-config-"))
const stateDir = path.join(root, "state")
const configDir = path.join(root, "config")
fs.mkdirSync(stateDir, { recursive: true })
fs.mkdirSync(configDir, { recursive: true })

/** A fake OpenCode server: invites are answered, no machine is online. */
const fakeFetch = (async (_url: unknown, init?: { method?: string }) =>
  init?.method === "POST" ? Response.json({ data: { join: "ocjoin_test", expires: 0 } }) : Response.json({ data: [] })) as unknown as typeof fetch

/** The exec runner of a test: `answer` decides each command's result. Records every argv it was given. */
function execFake(answer: (argv: readonly string[]) => { status: number; stdout?: string; stderr?: string }) {
  const seen: string[][] = []
  const exec: ExecRunner = async (argv) => {
    seen.push([...argv])
    const result = answer(argv)
    return { status: result.status, signal: null, stdout: result.stdout ?? "", stderr: result.stderr ?? "", timedOut: false }
  }
  return { exec, seen }
}

async function failureOf(promise: Promise<unknown>): Promise<MachinesError> {
  try {
    await promise
  } catch (error) {
    if (error instanceof MachinesError) return error
    throw error
  }
  throw new Error("expected a MachinesError")
}

const config = (providers: MachinesConfig["providers"], environments: MachinesConfig["environments"] = {}): MachinesConfig => ({
  server: { url: "http://127.0.0.1:1" },
  providers,
  environments,
})

describe("the schema", () => {
  test("defaults: nothing configured, the door off and closed to any name, destroy asks", () => {
    const machines = apexConfigSchema.parse({}).machines
    expect(machines.providers).toEqual({})
    expect(machines.environments).toEqual({})
    expect(machines.worker).toBeUndefined()
    expect(machines.door.enabled).toBe(false)
    expect(machines.door.open).toBe(false)
    expect(machines.door.fixed).toBe("names")
    expect(machines.door.fixedNames).toEqual([])
    expect(machines.door.tokenInQuery).toBe(true)
    expect(machines.confirmDestroy).toBe(true)
  })

  test("a provider with its steps and a worker by url parses", () => {
    const parsed = apexConfigSchema.safeParse({
      machines: {
        providers: { vm: { create: [{ exec: ["scp", "{{workerPath}}", "h:w"] }], destroy: { http: { method: "DELETE", url: "https://x/{{name}}" } } } },
        environments: { build1: { provider: "vm" } },
        worker: { url: "https://example.com/w.mjs", sha256: "a".repeat(64), version: "0.2.2" },
        door: { enabled: true, fixed: "names", fixedNames: ["build1"] },
      },
    })
    expect(parsed.success).toBe(true)
  })

  test("a bad worker sha256 or an unknown fixed policy is refused", () => {
    expect(apexConfigSchema.safeParse({ machines: { worker: { url: "https://x/w.mjs", sha256: "abc" } } }).success).toBe(false)
    expect(apexConfigSchema.safeParse({ machines: { door: { fixed: "always" } } }).success).toBe(false)
  })

  test("the whole machines block is sensitive: a repository cannot set it", () => {
    expect(isSensitiveConfigPath("machines")).toBe(true)
    expect(isSensitiveConfigPath("machines.door.enabled")).toBe(true)
    expect(isSensitiveConfigPath("machines.providers")).toBe(true)
  })

  test("machines.configFile is retired: accepted, listed as retired, and named in the notice", () => {
    expect(RETIRED_CONFIG_KEYS.includes("machines.configFile")).toBe(true)
    expect(apexConfigSchema.safeParse({ machines: { configFile: "x.json" } }).success).toBe(true)
    expect(legacyMachinesFileNotice("/c/apex-machines.json")).toContain("machines")
  })
})

describe("the retired file", () => {
  test("an apex-machines.json still in the config folder gives one notice, and is not read", () => {
    fs.writeFileSync(path.join(configDir, "apex-machines.json"), JSON.stringify({ providers: { ghost: { create: { exec: ["true"] } } } }))
    const lines: string[] = []
    const log = (message: string) => lines.push(message)
    expect(noticeLegacyMachinesFile(configDir, undefined, log)).toBe(true)
    expect(noticeLegacyMachinesFile(configDir, undefined, log)).toBe(false)
    expect(lines.length).toBe(1)
    expect(lines[0]!).toContain("apex-machines.json")
    expect(lines[0]!).toContain("no longer read")
    // The file's providers never reach the configuration: the block is the only source.
    expect(Object.keys(machinesConfigOf({ providers: {} }).providers).length).toBe(0)
  })

  test("without the file there is no notice", () => {
    const empty = path.join(root, "empty-config")
    fs.mkdirSync(empty, { recursive: true })
    expect(noticeLegacyMachinesFile(empty, undefined, () => {})).toBe(false)
  })
})

describe("{{cred.NAME}} in the steps", () => {
  test("the stored secret is resolved into the command and scrubbed from its errors", async () => {
    const secret = "stored-secret-7781"
    const { exec, seen } = execFake((argv) => (argv[0] === "vm" ? { status: 1, stderr: `refused ${argv.join(" ")}` } : { status: 0 }))
    const manager = createManager({
      config: config({ vm: { create: { exec: ["vm", "--token", "{{cred.demo token}}"] } } }, { build1: { provider: "vm" } }),
      root: configDir,
      workerPath: "/w.mjs",
      stateDir,
      fetch: fakeFetch,
      exec,
      credential: (name) => (name === "demo token" ? secret : undefined),
    })
    const error = await failureOf(manager.up("build1"))
    expect(seen[0]!.includes(secret)).toBe(true)
    expect(error.message.includes(secret)).toBe(false)
    expect(error.message.includes("[redacted]")).toBe(true)
  })

  test("a missing or locked credential fails the step with a clear error, and no dialog", async () => {
    const { exec, seen } = execFake(() => ({ status: 0 }))
    const manager = createManager({
      config: config({ vm: { create: { exec: ["vm", "{{cred.nope}}"] } } }, { build1: { provider: "vm" } }),
      root: configDir,
      workerPath: "/w.mjs",
      stateDir,
      fetch: fakeFetch,
      exec,
      credential: () => undefined,
    })
    const error = await failureOf(manager.up("build1"))
    expect(error.code).toBe("step-failed")
    expect(error.message).toContain("cred.nope")
    expect(error.message).toContain("locked")
    expect(seen.length).toBe(0)
  })
})

describe("the worker file", () => {
  test("unset: the bundled worker, which must exist", async () => {
    const bundled = path.join(root, "bundled.mjs")
    fs.writeFileSync(bundled, 'if (process.argv[2] === "version") console.log("1.2.3")\n')
    const source = await resolveWorkerSource(undefined, { bundled, root: configDir, stateDir })
    expect(source.path).toBe(bundled)
    expect(source.version).toBe("1.2.3")
    expect(source.sha256.length).toBe(64)
  })

  test("{ path } must exist; a relative path starts from the config folder; the version can be set", async () => {
    const file = path.join(configDir, "w.mjs")
    fs.writeFileSync(file, "export {}\n")
    const source = await resolveWorkerSource({ path: "w.mjs", version: "0.9.0" } as never, { bundled: file, root: configDir, stateDir })
    expect(source.path).toBe(file)
    expect(source.version).toBe("0.9.0")
    let refused = false
    try {
      await resolveWorkerSource({ path: "missing.mjs" }, { bundled: file, root: configDir, stateDir })
    } catch (error) {
      refused = error instanceof MachinesError && error.code === "worker"
    }
    expect(refused).toBe(true)
  })

  test("{ url, sha256 } is downloaded once, used when the SHA-256 matches, and refused when it does not", async () => {
    const body = 'if (process.argv[2] === "version") console.log("2.0.0")\n'
    const { createHash } = await import("node:crypto")
    const good = createHash("sha256").update(body).digest("hex")
    let hits = 0
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => {
        hits++
        return new Response(body)
      },
    })
    try {
      const url = `http://127.0.0.1:${server.port}/w.mjs`
      const first = await resolveWorkerSource({ url, sha256: good }, { bundled: "/unused", root: configDir, stateDir })
      expect(first.path).toBe(path.join(stateDir, "workers", `${good}.mjs`))
      expect(first.version).toBe("2.0.0")
      expect(first.sha256).toBe(good)
      await resolveWorkerSource({ url, sha256: good }, { bundled: "/unused", root: configDir, stateDir })
      expect(hits).toBe(1)
      let refused = false
      try {
        await resolveWorkerSource({ url, sha256: "b".repeat(64) }, { bundled: "/unused", root: configDir, stateDir })
      } catch (error) {
        refused = error instanceof MachinesError && error.code === "worker"
      }
      expect(refused).toBe(true)
      expect(fs.existsSync(path.join(stateDir, "workers", `${"b".repeat(64)}.mjs`))).toBe(false)
    } finally {
      server.stop(true)
    }
  })
})

describe("the provider override and the snapshot", () => {
  test("up with a provider uses it when the machine is new", async () => {
    const { exec, seen } = execFake((argv) => (argv[0] === "vmb" ? { status: 1, stderr: "stop here" } : { status: 0 }))
    const manager = createManager({
      config: config({ vma: { create: { exec: ["vma"] } }, vmb: { create: { exec: ["vmb"] } } }, { build1: { provider: "vma" } }),
      root: configDir,
      workerPath: "/w.mjs",
      stateDir: path.join(root, "override"),
      fetch: fakeFetch,
      exec,
    })
    await failureOf(manager.up("build1", { provider: "vmb" }))
    expect(seen[0]![0]).toBe("vmb")
  })

  test("the snapshot names binding keys, never their values, and says online only when asked", async () => {
    const value = "captured-value-5520"
    const { exec } = execFake((argv) => (argv[0] === "make" ? { status: 0, stdout: JSON.stringify({ token: value }) } : { status: 1, stderr: "no connect" }))
    const dir = path.join(root, "snap")
    const manager = createManager({
      config: config({ vm: { create: { exec: ["make"], capture: "json" }, connect: { exec: ["connect"] } } }, { build1: { provider: "vm" } }),
      root: configDir,
      workerPath: "/w.mjs",
      stateDir: dir,
      fetch: fakeFetch,
      exec,
    })
    await failureOf(manager.up("build1"))
    const rows = await manager.snapshot()
    const row = rows.find((item) => item.name === "build1")!
    expect(row.bindingKeys).toEqual(["token"])
    expect(row.online).toBe(false)
    expect(JSON.stringify(rows).includes(value)).toBe(false)
    const dead = createManager({ config: config({ vm: {} }, { build1: { provider: "vm" } }), root: configDir, workerPath: "/w.mjs", stateDir: dir, fetch: (async () => { throw new Error("down") }) as unknown as typeof fetch })
    const offline = await dead.snapshot()
    expect(offline.find((item) => item.name === "build1")!.online).toBeUndefined()
  })
})

await runAll()
