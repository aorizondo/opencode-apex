/**
 * core/env-inject.ts + core/env-secrets.ts: shell injection of .kdbx entries that name a variable (`cred.env.inject`).
 * Run: bun test/env-inject.test.ts
 */
import { Effect } from "effect"

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const I = await import(`${APEX}/core/env-inject.ts`)
const S = await import(`${APEX}/core/env-secrets.ts`)
const { apexConfigSchema } = await import(`${APEX}/core/config.ts`)
const { createRedactEngine } = await import(`${APEX}/core/redact.ts`)
const Cred = await import(`${APEX}/core/cred.ts`)

let passed = 0
let failed = 0
const check = (name: string, ok: boolean, detail?: unknown) => {
  if (ok) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.log(`  ✗ ${name}${detail === undefined ? "" : ` — ${JSON.stringify(detail)}`}`)
  }
}

// Invented values only.
const entry = (name: string, env: string | undefined, password: string, extra: Record<string, unknown> = {}) => ({
  name,
  password,
  value: password,
  kind: "generic",
  fields: env === undefined ? {} : { [S.ENV_FIELD]: env },
  protectedFields: [],
  ...extra,
})

console.log("names and values")
{
  check("a plain name is fine", S.envNameProblem("ELEVENLABS_API_KEY") === undefined)
  for (const bad of ["PATH", "LD_PRELOAD", "LD_LIBRARY_PATH", "NODE_OPTIONS", "BASH_ENV", "HOME", "OPENCODE_SESSION_ID", "BASH_FUNC_x%%", "DYLD_INSERT_LIBRARIES", "GIT_SSH_COMMAND", "lowercase", "1ABC", "A-B", ""]) {
    check(`refused: ${bad || "(empty)"}`, S.envNameProblem(bad) !== undefined)
  }
  const { bindings, skipped } = S.envBindingsOf([
    entry("a-api", "A_TOKEN", "value-aaaa-1111"),
    entry("b-dup", "A_TOKEN", "value-bbbb-2222"),
    entry("c-path", "PATH", "value-cccc-3333"),
    entry("d-none", undefined, "value-dddd-4444"),
    entry("e-short", "E_SHORT", "abc"),
    entry("f-short-ok", "F_SHORT", "abcd"),
    entry("g-type", "G_SSH", "value-gggg-7777", { kind: "ssh" }),
    entry("h-empty", "H_EMPTY", ""),
    entry("i-prot", "I_PROT", "", { password: undefined, value: undefined, fields: { [S.ENV_FIELD]: "I_PROT", token: "value-iiii-9999" }, protectedFields: ["token"] }),
  ])
  const names = bindings.map((b: any) => b.name).sort().join()
  check("every kind with a name and a value is bound (ssh too); duplicates, dangerous, short and empty are not", names === "A_TOKEN,F_SHORT,G_SSH,I_PROT", names)
  check("a protected custom field is the value when there is no password", bindings.find((b: any) => b.name === "I_PROT")?.value === "value-iiii-9999")
  check("the first entry by name wins a duplicated variable", bindings.find((b: any) => b.name === "A_TOKEN")?.entryName === "a-api")
  check("skips say why and never carry a value", skipped.length === 4 && !JSON.stringify(skipped).includes("value-"), skipped)
}

console.log("injection into an environment")
{
  const known: string[] = []
  const bindings = [{ name: "AAA_TOKEN", entryName: "a", value: "value-aaaa-1111" }, { name: "BBB_TOKEN", entryName: "b", value: "value-bbbb-2222" }]
  const env: Record<string, string | undefined> = { PATH: "/usr/bin", bbb_token: "already" }
  const added = I.injectBindings(env, bindings, (v: string) => known.push(v))
  check("a variable that is not there is added", env.AAA_TOKEN === "value-aaaa-1111" && added.join() === "AAA_TOKEN")
  check("a variable the environment already has is never overridden (case-insensitive)", env.bbb_token === "already" && env.BBB_TOKEN === undefined)
  check("only injected values were registered for the redactor", known.join() === "value-aaaa-1111", known)
  const removed: Record<string, string | undefined> = { AAA_TOKEN: undefined }
  I.injectBindings(removed, bindings, () => undefined)
  check("a variable another hook removed stays removed", removed.AAA_TOKEN === undefined)
  const prompt = I.envSecretsPrompt(["AAA_TOKEN", "BBB_TOKEN"])
  check("the prompt names variables and carries no value", prompt.includes("<env-secrets>") && prompt.includes("$NAME") && prompt.includes("AAA_TOKEN") && !prompt.includes("value-"))
}

// A fake host: hooks captured by name.
function fakeCtx(hasShell = true) {
  const hooks: Record<string, any> = {}
  const ctx: any = {
    tool: { hook: (name: string, cb: any) => Effect.sync(() => void (hooks[`tool.${name}`] = cb)) },
    session: { hook: (name: string, cb: any) => Effect.sync(() => void (hooks[`session.${name}`] = cb)) },
    ...(hasShell ? { shell: { hook: (name: string, cb: any) => Effect.sync(() => void (hooks[`shell.${name}`] = cb)) } } : {}),
  }
  return { ctx, hooks }
}
const run = (e: any) => Effect.runPromise(e)

async function scenario(opts: { unlocked?: boolean; protects?: boolean; flag?: "on" | "off" | "unknown" } = {}) {
  const { ctx, hooks } = fakeCtx()
  const known: string[] = []
  const entries = [entry("svc", "SVC_TOKEN", "value-svc-0001"), entry("dangerous", "LD_PRELOAD", "value-evil-0002"), entry("short", "SHORT_ONE", "abc")]
  await run(
    Effect.scoped(
      I.registerEnvInject(ctx, {
        source: { entries: () => entries, unlocked: () => opts.unlocked ?? true },
        hostFlag: async () => opts.flag ?? "off",
        machinesFlag: async () => "off",
        machines: () => ({}),
        redactProtects: () => opts.protects ?? true,
        register: (v: string) => known.push(v),
      }),
    ),
  )
  const agentCall = async (command: string) => {
    await run(hooks["tool.execute.before"]({ tool: "shell", input: { command } }))
    const invocation = { command, env: { PATH: "/usr/bin" } as Record<string, string | undefined> }
    await run(hooks["shell.create.before"](invocation))
    return invocation
  }
  const otherShell = async (command: string) => {
    const invocation = { command, env: { PATH: "/usr/bin" } as Record<string, string | undefined> }
    await run(hooks["shell.create.before"](invocation))
    return invocation
  }
  const promptFor = async () => {
    const event = { system: [] as any[] }
    await run(hooks["session.context"](event))
    return event.system.map((p: any) => p.text ?? "").join("\n")
  }
  return { agentCall, otherShell, promptFor, known, hooks }
}

console.log("the hooks: which shell gets the variables")
{
  const s = await scenario()
  const a = await s.agentCall("echo $SVC_TOKEN")
  check("the agent's shell command gets the variable", a.env.SVC_TOKEN === "value-svc-0001")
  check("a dangerous name is refused, a short value too", a.env.LD_PRELOAD === undefined && a.env.SHORT_ONE === undefined)
  const person = await s.otherShell("echo $SVC_TOKEN")
  check("a shell that is not the agent's (person's terminal, automation, plan, other plugin) gets nothing", person.env.SVC_TOKEN === undefined)
  await run(s.hooks["tool.execute.before"]({ tool: "read", input: { command: "echo $SVC_TOKEN" } }))
  const wrongTool = await s.otherShell("echo $SVC_TOKEN")
  check("a record from another tool is not a shell record", wrongTool.env.SVC_TOKEN === undefined)
  await run(s.hooks["tool.execute.before"]({ tool: "shell", input: { command: "ls" } }))
  const changed = await s.otherShell("ls -la")
  check("a command another hook rewrote does not match: nothing injected", changed.env.SVC_TOKEN === undefined)
  const again = await s.agentCall("pwd")
  check("a record is consumed once: the next agent command is paired on its own", again.env.SVC_TOKEN === "value-svc-0001")
  const prompt = await s.promptFor()
  check("the prompt lists only the names that are injected", prompt.includes("SVC_TOKEN") && !prompt.includes("LD_PRELOAD") && !prompt.includes("SHORT_ONE") && !prompt.includes("value-"), prompt)
  check("every injected value was made a known secret of the redactor first", [...new Set(s.known)].every((v) => v === "value-svc-0001") && new Set(s.known).size === 1, [...new Set(s.known)])
}
{
  const s = await scenario({ unlocked: false })
  const a = await s.agentCall("echo hi")
  check("locked store: nothing injected, nothing in the prompt", a.env.SVC_TOKEN === undefined && (await s.promptFor()) === "")
}
{
  const s = await scenario({ protects: false })
  const a = await s.agentCall("echo hi")
  check("redaction off (or warn mode): nothing injected", a.env.SVC_TOKEN === undefined && (await s.promptFor()) === "")
}
{
  const s = await scenario({ flag: "on" })
  const a = await s.agentCall("echo hi")
  check("OpenCode's own env_secrets on: apex does not inject nor list", a.env.SVC_TOKEN === undefined && (await s.promptFor()) === "")
}
{
  const { ctx } = fakeCtx(false)
  await run(Effect.scoped(I.registerEnvInject(ctx, { source: { entries: () => [], unlocked: () => true }, hostFlag: async () => "off", machinesFlag: async () => "off", machines: () => ({}), redactProtects: () => true })))
  check("a host without shell hooks: no throw", true)
}

console.log("pairing with the call: slow permissions, denied calls, a command changed by a later hook")
{
  let clock = 1_000_000
  const { ctx, hooks } = fakeCtx()
  const known: string[] = []
  await run(Effect.scoped(I.registerEnvInject(ctx, {
    source: { entries: () => [entry("svc", "SVC_TOKEN", "value-svc-0001")], unlocked: () => true },
    hostFlag: async () => "off", machinesFlag: async () => "off", machines: () => ({}), redactProtects: () => true, register: (v: string) => known.push(v), now: () => clock,
  })))
  check("the values are known to the redactor from the start, before any command", known.includes("value-svc-0001"))
  const start = async (command: string) => {
    const invocation = { command, env: { PATH: "/usr/bin" } as Record<string, string | undefined> }
    await run(hooks["shell.create.before"](invocation))
    return invocation.env.SVC_TOKEN
  }
  await run(hooks["tool.execute.before"]({ tool: "shell", id: "c1", input: { command: "slow" } }))
  clock += 10 * 60_000
  check("a permission answered ten minutes later: the command still gets its variables", (await start("slow")) === "value-svc-0001")
  await run(hooks["tool.execute.before"]({ tool: "shell", id: "c2", input: { command: "denied" } }))
  await run(hooks["tool.execute.after"]({ tool: "shell", id: "c2", status: "error" }))
  check("a denied call leaves nothing behind for the person's own command", (await start("denied")) === undefined)
  const event = { tool: "shell", id: "c3", input: { command: "use [SECRET:x]" } }
  await run(hooks["tool.execute.before"](event))
  event.input = { command: "use restored" }
  check("a command changed by a later hook still pairs", (await start("use restored")) === "value-svc-0001")
}

console.log("an injected value is always masked in output, short ones too")
{
  const key = Buffer.alloc(32, 7)
  for (const value of ["abcd", "pw-7Zx", "value-svc-0001"]) {
    Cred.registerKnownSecret(value)
    const engine = createRedactEngine({ patterns: () => Cred.activeCredPatterns(), allowlist: [], prefix: "[SECRET:", suffix: "]", key, mode: "strict" })
    const out = engine.redactText(`token=${value}\nbase64=${Buffer.from(value).toString("base64")}.`)
    check(`"${value.length}-char value" and its base64 come back as markers`, !out.includes(value) && out.includes("[SECRET:"), out)
  }
}

console.log("through the cred module with a real .kdbx")
{
  const { register } = await import(`${APEX}/cred.ts`)
  const { register: registerRedact, createDefaultRedactConfig } = await import(`${APEX}/redact.ts`)
  const { openKdbxStore } = await import(`${APEX}/core/kdbx.ts`)
  const { mkdtempSync, rmSync } = await import("node:fs")
  const { tmpdir } = await import("node:os")
  const { join } = await import("node:path")
  const dir = mkdtempSync(join(tmpdir(), "apex-env-inject-"))
  const path = join(dir, "c.kdbx")
  process.env.APEX_TEST_ENV_PW = "master-pass-env"
  const hooks: Record<string, any> = {}
  const ctx: any = {
    storage: { get: () => Effect.succeed({}), set: () => Effect.void },
    session: { hook: (n: string, cb: any) => Effect.sync(() => void (hooks[`session.${n}`] = cb)) },
    tool: { transform: () => Effect.void, hook: (n: string, cb: any) => Effect.sync(() => void (hooks[`tool.${n}`] = cb)) },
    shell: { hook: (n: string, cb: any) => Effect.sync(() => void (hooks[`shell.${n}`] = cb)) },
    location: { directory: dir },
  }
  const base = { enabled: true, minLength: 6, group: "apex", approval: { minutes: 15, uses: 0 }, kdbx: { enabled: true, path, password: "env:APEX_TEST_ENV_PW", keyFile: "", createIfMissing: true, watch: false }, env: { inject: true, mirror: false } }
  const seed: any = await openKdbxStore({ path, password: "master-pass-env", createIfMissing: true, group: "apex" })
  const rec = (name: string, env: string, password: string) => ({ name, username: "", password, url: "", notes: "", fields: { "apex:env": env }, protectedFields: [], kind: "database" })
  seed.set(rec("short-one", "SHORT_PW", "pw42x"))
  seed.set(rec("long-one", "LONG_PW", "long-secret-value-77"))
  await Bun.write(path, await seed.bytes())
  const invoke = async (command: string) => {
    await Effect.runPromise(hooks["tool.execute.before"]({ tool: "shell", input: { command } }))
    const invocation = { command, env: { PATH: "/usr/bin" } as Record<string, string | undefined> }
    await Effect.runPromise(hooks["shell.create.before"](invocation))
    return invocation.env
  }
  try {
    await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      yield* (registerRedact as any)(ctx, { ...createDefaultRedactConfig(), key: "hex:" + "07".repeat(32) })
      yield* (register as any)(ctx, base)
      const env = yield* Effect.promise(() => invoke("env"))
      check("an entry whose secret is shorter than cred.minLength is injected anyway", env.SHORT_PW === "pw42x" && env.LONG_PW === "long-secret-value-77", Object.keys(env))
      const probe = createRedactEngine({ patterns: () => Cred.activeCredPatterns(), allowlist: [], prefix: "[SECRET:", suffix: "]", key: Buffer.alloc(32, 7), mode: "strict" })
      check("and it is a known value for the redactor", !probe.redactText("out: pw42x").includes("pw42x"))
      const event = { system: [] as any[] }
      yield* hooks["session.context"](event) as Effect.Effect<void>
      const text = event.system.map((p: any) => p.text).join("")
      check("the prompt lists both names, never a value", text.includes("SHORT_PW") && text.includes("LONG_PW") && !text.includes("pw42x") && !text.includes("long-secret"), text)
    }) as Effect.Effect<void, never, never>))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

console.log("the settings")
{
  const d = apexConfigSchema.parse({})
  check("inject is on by default (2.5.0-beta.1, inert without a .kdbx), mirror stays off", d.cred.env.inject === true && d.cred.env.mirror === false)
  check("a 2.4.13 cred block parses as before", apexConfigSchema.parse({ cred: { minLength: 8 } }).cred.minLength === 8)
  const { isSensitiveConfigPath } = await import(`${APEX}/core/config.ts`)
  check("global only: cred.env.* is sensitive", isSensitiveConfigPath("cred.env.inject") && isSensitiveConfigPath("cred.env.mirror"))
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed > 0 ? 1 : 0)
