/**
 * core/env-inject.ts, machines (2.4.42): where a shell command runs decides what it receives, and the agent is told, by
 * name, which variable a command on another machine did not get. Invented values only.
 * Run: bun test/env-inject-machines.test.ts
 */
import { Effect } from "effect"

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const I = await import(`${APEX}/core/env-inject.ts`)
const S = await import(`${APEX}/core/env-secrets.ts`)
const { isSensitiveConfigPath } = await import(`${APEX}/core/config.ts`)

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

const LOCAL = { PATH: "/usr/bin", HOME: "/home/tester" } as Record<string, string | undefined>
const REMOTE = {} as Record<string, string | undefined>
const entry = (name: string, env: string, password: string) => ({
  name,
  password,
  value: password,
  kind: "generic",
  fields: { [S.ENV_FIELD]: env },
  protectedFields: [],
})
const entries = [entry("svc", "SVC_TOKEN", "value-svc-0001"), entry("other", "OTHER_TOKEN", "value-other-0002")]
const { bindings } = S.envBindingsOf(entries)
const decide = (input: { env: Record<string, string | undefined>; workdir: string | undefined; machines: Record<string, "*" | readonly string[]>; bindings: readonly { name: string }[] }) =>
  I.decideInjection({ target: I.targetOf(input.env, input.workdir), machines: input.machines, bindings: input.bindings })

console.log("where a command runs")
{
  check("no workdir, server environment: this computer", I.targetOf(LOCAL, undefined).kind === "local")
  check("a workdir on a machine names it", JSON.stringify(I.targetOf(LOCAL, "gpu:~/x")) === JSON.stringify({ kind: "machine", name: "gpu" }))
  check("local:~/x with the server environment: this computer", I.targetOf(LOCAL, "local:~/x").kind === "local")
  check("local:~/x without the server environment: unknown", I.targetOf(REMOTE, "local:~/x").kind === "unknown")
  check("a Windows drive is not a machine name", I.targetOf(LOCAL, "C:\\work").kind === "local")
  const moved = I.targetOf(REMOTE, undefined)
  check("session moved with cd (no workdir, no PATH): unknown, the reason says the name cannot be known", moved.kind === "unknown" && /cannot be known/.test(moved.reason), moved)
  check("PATH is found in any case", I.targetOf({ path: "C:\\Windows" }, undefined).kind === "local")
}

console.log("what it receives")
{
  const local = decide({ env: LOCAL, workdir: undefined, machines: {}, bindings })
  check("local: every variable", local.bindings.length === 2)
  const none = decide({ env: REMOTE, workdir: "gpu:~/x", machines: {}, bindings })
  check("a machine not listed in cred.env.machines: nothing, and the reason names the key", none.bindings.length === 0 && none.reason.includes("cred.env.machines"))
  const listed = decide({ env: REMOTE, workdir: "gpu:~/x", machines: { gpu: ["SVC_TOKEN"] }, bindings })
  check("a listed machine: only the listed names", listed.bindings.map((b: { name: string }) => b.name).join() === "SVC_TOKEN", listed.bindings)
  const all = decide({ env: REMOTE, workdir: "gpu:~/x", machines: { gpu: "*" }, bindings })
  check("\"*\": every variable", all.bindings.length === 2)
  const other = decide({ env: REMOTE, workdir: "build1:~/x", machines: { gpu: "*" }, bindings })
  check("another machine's name does not inherit gpu's list", other.bindings.length === 0)
  const moved = decide({ env: REMOTE, workdir: undefined, machines: { gpu: "*", build1: "*" }, bindings })
  check("listed machines still get nothing when the name is unknown (session moved with cd)", moved.bindings.length === 0)
  const proto = decide({ env: REMOTE, workdir: "constructor:~/x", machines: {}, bindings })
  check("a prototype key is not a listed machine", proto.bindings.length === 0)
}

console.log("the names the command mentions")
{
  check("`$NAME`, `${NAME}` and `$env:NAME` count", I.unsentNames("a $SVC_TOKEN b ${OTHER_TOKEN} c $env:SVC_TOKEN", bindings, []).sort().join() === "OTHER_TOKEN,SVC_TOKEN")
  check("a longer name is not the variable", I.unsentNames("echo $SVC_TOKENX", bindings, []).length === 0)
  check("a variable that was sent is not reported", I.unsentNames("echo $SVC_TOKEN $OTHER_TOKEN", bindings, [bindings.find((b: { name: string }) => b.name === "SVC_TOKEN")]).join() === "OTHER_TOKEN")
  const note = I.unsentNote(["GITHUB_TOKEN"], { kind: "machine", name: "build1" })
  check("the note names the variable and the machine, never a value", note === "apex: GITHUB_TOKEN is not set on build1: apex does not send stored secrets to other machines. The person can allow it with cred.env.machines.", note)
  check("the note on an unknown target says another machine", I.unsentNote(["A_B", "C_D"], { kind: "unknown", reason: "x" }).includes("A_B, C_D are not set on another machine"))
}

console.log("the prompt")
{
  check("the machines sentence is there only when OpenCode's machines flag is on", I.envSecretsPrompt(["A_B"], true).includes("not set on other machines unless") && !I.envSecretsPrompt(["A_B"]).includes("other machines"))
}

console.log("the configuration key")
{
  check("cred.env.machines is sensitive (global config only, inside the cred block)", isSensitiveConfigPath("cred.env.machines"))
}

function fakeCtx() {
  const hooks: Record<string, any> = {}
  const ctx: any = {
    tool: { hook: (name: string, cb: any) => Effect.sync(() => void (hooks[`tool.${name}`] = cb)) },
    session: { hook: (name: string, cb: any) => Effect.sync(() => void (hooks[`session.${name}`] = cb)) },
    shell: { hook: (name: string, cb: any) => Effect.sync(() => void (hooks[`shell.${name}`] = cb)) },
  }
  return { ctx, hooks }
}

async function hookRun(machines: Record<string, "*" | readonly string[]>, workdir: string | undefined, env: Record<string, string | undefined>, command: string) {
  const { ctx, hooks } = fakeCtx()
  await Effect.runPromise(Effect.scoped(I.registerEnvInject(ctx, {
    source: { entries: () => entries, unlocked: () => true },
    hostFlag: async () => "off",
    machinesFlag: async () => "on",
    machines: () => machines,
    redactProtects: () => true,
    register: () => undefined,
  })))
  const input = workdir === undefined ? { command } : { command, workdir }
  await Effect.runPromise(hooks["tool.execute.before"]({ tool: "shell", id: "call-1", input }))
  const invocation = { command, env: { ...env } as Record<string, string | undefined> }
  await Effect.runPromise(hooks["shell.create.before"](invocation))
  const after = { tool: "shell", id: "call-1", status: "completed", result: { content: "ok" } } as any
  await Effect.runPromise(hooks["tool.execute.after"](after))
  const prompt = { system: [] as any[] }
  await Effect.runPromise(hooks["session.context"](prompt))
  return { env: invocation.env, content: after.result.content, prompt: prompt.system.map((p: any) => p.text ?? "").join("") }
}

console.log("through the hooks")
{
  const listed = await hookRun({ gpu: ["SVC_TOKEN"] }, "gpu:~/x", REMOTE, "echo $OTHER_TOKEN $SVC_TOKEN")
  check("a listed machine gets the listed variable", listed.env.SVC_TOKEN === "value-svc-0001" && listed.env.OTHER_TOKEN === undefined, Object.keys(listed.env))
  check("the tool result tells the agent by name which variable did not come, once, without its value", listed.content === "ok\napex: OTHER_TOKEN is not set on gpu: apex does not send stored secrets to other machines. The person can allow it with cred.env.machines." && !listed.content.includes("value-other"), listed.content)
  check("the prompt has the machines sentence when the flag is on", listed.prompt.includes("not set on other machines unless"))

  const moved = await hookRun({ gpu: "*" }, undefined, REMOTE, "echo $SVC_TOKEN")
  check("session moved with cd: nothing injected, the note says another machine", moved.env.SVC_TOKEN === undefined && moved.content === "ok\napex: SVC_TOKEN is not set on another machine: apex does not send stored secrets to other machines. The person can allow it with cred.env.machines.", moved.content)

  const local = await hookRun({}, "local:~/x", LOCAL, "echo $SVC_TOKEN")
  check("local:~/x: injected as before, no note", local.env.SVC_TOKEN === "value-svc-0001" && local.content === "ok")

  const notListed = await hookRun({}, "gpu:~/x", REMOTE, "echo hi")
  check("a command that mentions no variable: no note", notListed.content === "ok" && notListed.env.SVC_TOKEN === undefined)
}

console.log("pairing: a command takes the record of the call that started it")
{
  const pure = I.pairCall
  check("no candidate: not the agent's call", pure([], "x", LOCAL) === undefined)
  check("a local:~/x record is not a remote call", pure([{ command: "x", workdir: "local:~/x" }], "x", REMOTE) === undefined)
  check("this computer takes the first record that names no other machine", JSON.stringify(pure([{ command: "x", workdir: "gpu:~/x" }, { command: "x", workdir: undefined }], "x", LOCAL)?.indexes) === "[1]")
  check("same target twice: the first record", JSON.stringify(pure([{ command: "x", workdir: "gpu:~/x" }, { command: "x", workdir: "gpu:~/y" }], "x", REMOTE)?.indexes) === "[0]")
  const mixed = pure([{ command: "x", workdir: "gpu:~/x" }, { command: "x", workdir: "build2:~/x" }], "x", REMOTE)
  check("two machines pending: ambiguous, every candidate taken, unknown target", JSON.stringify(mixed?.indexes) === "[0,1]" && mixed?.target.kind === "unknown", mixed)
}

async function session(machines: Record<string, "*" | readonly string[]>) {
  const { ctx, hooks } = fakeCtx()
  await Effect.runPromise(Effect.scoped(I.registerEnvInject(ctx, {
    source: { entries: () => entries, unlocked: () => true },
    hostFlag: async () => "off",
    machinesFlag: async () => "off",
    machines: () => machines,
    redactProtects: () => true,
    register: () => undefined,
  })))
  return {
    started: (id: string, command: string, workdir?: string) =>
      Effect.runPromise(hooks["tool.execute.before"]({ tool: "shell", id, input: workdir === undefined ? { command } : { command, workdir } })),
    start: async (command: string, env: Record<string, string | undefined>) => {
      const invocation = { command, env: { ...env } as Record<string, string | undefined> }
      await Effect.runPromise(hooks["shell.create.before"](invocation))
      return invocation.env
    },
    finish: async (id: string) => {
      const after = { tool: "shell", id, status: "completed", result: { content: "ok" } } as any
      await Effect.runPromise(hooks["tool.execute.after"](after))
      return after.result.content as string
    },
  }
}

console.log("same command on gpu (*) and build2 (not listed)")
{
  const a = await session({ gpu: "*" })
  await a.started("g1", "echo $SVC_TOKEN", "gpu:~/x")
  await a.started("b1", "echo $SVC_TOKEN", "build2:~/x")
  const ga = await a.start("echo $SVC_TOKEN", REMOTE)
  const ba = await a.start("echo $SVC_TOKEN", REMOTE)
  check("gpu first, build2 second: nothing reaches either", ga.SVC_TOKEN === undefined && ba.SVC_TOKEN === undefined, [ga, ba])
  check("the call that ran remotely is told, by name, that the variable is not set on another machine", (await a.finish("g1")).includes("SVC_TOKEN is not set on another machine"))

  const b = await session({ gpu: "*" })
  await b.started("b1", "echo $SVC_TOKEN", "build2:~/x")
  await b.started("g1", "echo $SVC_TOKEN", "gpu:~/x")
  const bb = await b.start("echo $SVC_TOKEN", REMOTE)
  const bg = await b.start("echo $SVC_TOKEN", REMOTE)
  check("build2 first, gpu second: build2 gets nothing", bb.SVC_TOKEN === undefined, bb)
  check("and gpu gets nothing either: the command could not be told apart", bg.SVC_TOKEN === undefined, bg)
}

console.log("same command local and on gpu (not listed), both orders")
{
  const a = await session({})
  await a.started("l1", "echo $SVC_TOKEN $OTHER_TOKEN")
  await a.started("g1", "echo $SVC_TOKEN $OTHER_TOKEN", "gpu:~/x")
  const la = await a.start("echo $SVC_TOKEN $OTHER_TOKEN", LOCAL)
  const ga = await a.start("echo $SVC_TOKEN $OTHER_TOKEN", REMOTE)
  check("local first: the local command gets everything", la.SVC_TOKEN === "value-svc-0001" && la.OTHER_TOKEN === "value-other-0002", la)
  check("local first: gpu gets nothing", ga.SVC_TOKEN === undefined && ga.OTHER_TOKEN === undefined, ga)

  const b = await session({})
  await b.started("g1", "echo $SVC_TOKEN $OTHER_TOKEN", "gpu:~/x")
  await b.started("l1", "echo $SVC_TOKEN $OTHER_TOKEN")
  const lb = await b.start("echo $SVC_TOKEN $OTHER_TOKEN", LOCAL)
  const gb = await b.start("echo $SVC_TOKEN $OTHER_TOKEN", REMOTE)
  check("gpu first: the local command still gets everything", lb.SVC_TOKEN === "value-svc-0001" && lb.OTHER_TOKEN === "value-other-0002", lb)
  check("gpu first: gpu gets nothing", gb.SVC_TOKEN === undefined && gb.OTHER_TOKEN === undefined, gb)
}

console.log("two calls to the same listed machine")
{
  const s = await session({ gpu: ["SVC_TOKEN"] })
  await s.started("g1", "echo $SVC_TOKEN $OTHER_TOKEN", "gpu:~/x")
  await s.started("g2", "echo $SVC_TOKEN $OTHER_TOKEN", "gpu:~/y")
  const first = await s.start("echo $SVC_TOKEN $OTHER_TOKEN", REMOTE)
  const second = await s.start("echo $SVC_TOKEN $OTHER_TOKEN", REMOTE)
  check("both get the listed name, and not the other", first.SVC_TOKEN === "value-svc-0001" && second.SVC_TOKEN === "value-svc-0001" && first.OTHER_TOKEN === undefined && second.OTHER_TOKEN === undefined, [first, second])
  check("the note of a call names only the variable it did not get", (await s.finish("g1")).includes("apex: OTHER_TOKEN is not set on gpu") && !(await s.finish("g2")).includes("value-"))
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed > 0 ? 1 : 0)
