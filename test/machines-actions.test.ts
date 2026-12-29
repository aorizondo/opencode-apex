// The provider steps: templates, commands, HTTP requests, the errors they raise (which hold no secret), the timeout
// that stops a whole process group, and the check on captured values. Unofficial: not affiliated with or supported by
// OpenCode. Tests only, run with: bun test/machines-actions.test.ts

import { afterAll, describe, expect, runAll, test } from "./machines-harness"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { DEFAULT_STEP_TIMEOUT_MS, render, runCommand, runSteps, type StepContext } from "../machines/manager"
import { MachinesError } from "../machines/manager/errors"

const context = (redact: (text: string) => string = (text) => text): StepContext => ({
  fetch,
  exec: runCommand,
  redact,
})

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apex-machines-actions-"))
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }))

describe("templates", () => {
  test("reach nested values and refuse a name that is not set", () => {
    const vars = { name: "vm1", binding: { id: "42" }, env: { TOKEN: "t" } }
    expect(render({ url: "https://api/{{binding.id}}", list: ["{{name}}", "{{ env.TOKEN }}"] }, vars)).toEqual({
      url: "https://api/42",
      list: ["vm1", "t"],
    })
    expect(render("[{{join?}}]", vars)).toBe("[]")
    expect(() => render("{{join}}", vars)).toThrow(MachinesError)
  })

  test("a captured value must match the safe pattern before it is inserted", () => {
    expect(render("{{binding.id}}", { binding: { id: "vm-1.2:3/4@x_y" } })).toBe("vm-1.2:3/4@x_y")
    let code: string | undefined
    try {
      render("{{binding.id}}", { binding: { id: "a b" } })
    } catch (cause) {
      code = (cause as MachinesError).code
    }
    expect(code).toBe("step-failed")
    expect(() => render("{{binding.id}}", { binding: { id: "x".repeat(257) } })).toThrow(MachinesError)
  })
})

describe("steps", () => {
  test("an exec step captures JSON into the binding and passes it on", async () => {
    const binding = await runSteps(
      [
        { exec: ["sh", "-c", "printf '{\"id\":\"vm1\"}'"], capture: "json" },
        { exec: ["sh", "-c", "printf '{\"seen\":\"%s\"}' \"$1\"", "sh", "{{binding.id}}"], capture: "json" },
      ],
      { name: "vm1", binding: {} },
      context(),
    )
    expect(binding).toEqual({ id: "vm1", seen: "vm1" })
  })

  test("a failing command names its step, its exit code and its output", async () => {
    const error = await runSteps({ exec: ["sh", "-c", "echo boom >&2; exit 3"] }, { binding: {} }, context()).catch(
      (cause: unknown) => cause,
    )
    expect(error).toBeInstanceOf(MachinesError)
    expect((error as MachinesError).message).toBe("step 1: sh exited with 3: boom")
    expect((error as MachinesError).step).toBe(1)
  })

  test("an http step sends JSON and captures from the response", async () => {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        if (request.headers.get("authorization") !== "Bearer secret") return new Response("no", { status: 401 })
        const body = (await request.json()) as { name: string }
        return Response.json({ server: { id: `id-${body.name}` } })
      },
    })
    try {
      const step = {
        http: {
          url: "{{vars.api}}/servers",
          headers: { authorization: "Bearer {{env.TOKEN}}" },
          json: { name: "{{name}}" },
          capture: { serverId: "server.id" },
        },
      }
      const vars = { name: "vm1", vars: { api: `http://127.0.0.1:${server.port}` }, env: { TOKEN: "secret" }, binding: {} }
      expect(await runSteps(step, vars, context())).toEqual({ serverId: "id-vm1" })
      await expect(runSteps(step, { ...vars, env: { TOKEN: "bad" } }, context())).rejects.toThrow(/answered 401/)
    } finally {
      await server.stop(true)
    }
  })
})

describe("errors hold no secret", () => {
  test("a value from {{env.X}} or {{join}} is replaced even when the caller redacts nothing", async () => {
    const error = (await runSteps(
      { exec: ["sh", "-c", "cat >&2; echo ${0} >&2; exit 4", "{{env.APEX_TEST_TOKEN}}"], stdin: "{{join}}" },
      { binding: {}, env: { APEX_TEST_TOKEN: "tok-visible-123" }, join: "ocjoin_secretvalue" },
      context(),
    ).catch((cause: unknown) => cause)) as MachinesError
    expect(error.message).toContain("exited with 4")
    expect(error.message).toContain("[redacted]")
    expect(error.message).not.toContain("tok-visible-123")
    expect(error.message).not.toContain("ocjoin_secretvalue")
  })

  test("the caller's redact function is applied to the output", async () => {
    const error = (await runSteps(
      { exec: ["sh", "-c", "echo hello-redact >&2; exit 1"] },
      { binding: {} },
      context((text) => text.replace("hello", "HELLO")),
    ).catch((cause: unknown) => cause)) as MachinesError
    expect(error.message).toBe("step 1: sh exited with 1: HELLO-redact")
  })

  test("the output an error quotes is at most 300 characters", async () => {
    const error = (await runSteps(
      { exec: ["sh", "-c", "head -c 2000 /dev/zero | tr '\\0' a >&2; exit 2"] },
      { binding: {} },
      context(),
    ).catch((cause: unknown) => cause)) as MachinesError
    expect(error.message.length).toBeLessThan("step 1: sh exited with 2: ".length + 301)
  })

  test("an http error quotes the URL from the unrendered template", async () => {
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("nope", { status: 500 }) })
    try {
      const error = (await runSteps(
        { http: { url: "{{vars.api}}/servers/{{name}}" } },
        { name: "vm1", vars: { api: `http://127.0.0.1:${server.port}` }, binding: {} },
        context(),
      ).catch((cause: unknown) => cause)) as MachinesError
      expect(error.message).toBe("step 1: GET {{vars.api}}/servers/{{name}} answered 500: nope")
    } finally {
      await server.stop(true)
    }
  })
})

describe("timeouts", () => {
  test("the default is ten minutes", () => {
    expect(DEFAULT_STEP_TIMEOUT_MS).toBe(10 * 60 * 1000)
  })

  test("a step over its time limit is stopped with the whole process group", async () => {
    const pidFile = path.join(dir, "grandchild.pid")
    const started = Date.now()
    const error = (await runSteps(
      { exec: ["sh", "-c", `sleep 30 & echo $! > ${pidFile}; wait`], timeoutMs: 300 },
      { binding: {} },
      context(),
    ).catch((cause: unknown) => cause)) as MachinesError
    expect(Date.now() - started).toBeLessThan(5_000)
    expect(error.message).toContain("did not finish within 300 ms; its process group was killed")
    const pid = Number(fs.readFileSync(pidFile, "utf8"))
    for (let waited = 0; alive(pid) && waited < 3_000; waited += 50) await sleep(50)
    expect(alive(pid)).toBe(false)
  })
})

describe("binding values never reach an error", () => {
  test("a captured value a failing step prints on stdout and stderr, and in an HTTP body, is replaced", async () => {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => new Response("the body says CANARY-ROOT-9d1e and tok-canary-55", { status: 500 }),
    })
    try {
      const captured = await runSteps(
        [{ exec: ["sh", "-c", "echo '{\"rootPassword\":\"CANARY-ROOT-9d1e\",\"nested\":{\"token\":\"tok-canary-55\"}}'"], capture: "json" }],
        { binding: {} },
        context(),
      )
      const exec = (await runSteps(
        [
          { exec: ["sh", "-c", "echo 'create ok'"] },
          { exec: ["sh", "-c", "echo CANARY-ROOT-9d1e; echo CANARY-ROOT-9d1e >&2; echo tok-canary-55 >&2; exit 1"] },
        ],
        { binding: captured },
        context(),
      ).catch((cause: unknown) => cause)) as MachinesError
      expect(exec).toBeInstanceOf(MachinesError)
      expect(exec.message).toContain("[redacted]")
      expect(exec.message.includes("CANARY-ROOT-9d1e")).toBe(false)
      expect(exec.message.includes("tok-canary-55")).toBe(false)
      const http = (await runSteps(
        { http: { url: `http://127.0.0.1:${server.port}/x` } },
        { binding: captured },
        context(),
      ).catch((cause: unknown) => cause)) as MachinesError
      expect(http.message).toContain("answered 500")
      expect(http.message.includes("CANARY-ROOT-9d1e")).toBe(false)
      expect(http.message.includes("tok-canary-55")).toBe(false)
    } finally {
      server.stop(true)
    }
  })

  test("a short captured value is replaced as a whole word only", async () => {
    const error = (await runSteps(
      { exec: ["sh", "-c", "echo 'answer 42 and 4242' >&2; exit 1"] },
      { binding: { pin: "42" } },
      context(),
    ).catch((cause: unknown) => cause)) as MachinesError
    expect(error.message).toContain("answer [redacted] and 4242")
  })
})

await runAll()
