/**
 * The advisor and the librarian cannot be widened by a global allow, with the guard enforcing (the default) or not.
 * Run: bun test/helper-lock.test.ts
 */
const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const GUARD = await import(`${APEX}/guard.ts`)
const CORE = await import(`${APEX}/core/guard.ts`)
const LOCK = await import(`${APEX}/core/helper-lock.ts`)
const { Effect } = await import("effect")

/** OpenCode's Wildcard.match (util/wildcard.ts), enough for these rules. */
const wild = (value: string, pattern: string) => new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`, "s").test(value)

let passed = 0
let failed = 0
const check = (name: string, ok: boolean, detail?: unknown) => {
  if (ok) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.log(`  ✗ ${name}`, detail ?? "")
  }
}

console.log("\n## The advisor and librarian cannot be widened by a global allow")
// OpenCode, permission.ts evaluateInput: agent rules = [plugin's rules…, then the person's global rules] (config/plugin/agent.ts:70-71),
// evaluated with findLast (permission/policy.ts matchLast). The hook is then triggered with that effect, allow included.
{
  const openCode = (rules: { action: string; resource: string; effect: string }[], action: string, resource: string) => {
    const hit = [...rules].reverse().find((r) => wild(action, r.action) && wild(resource, r.resource))
    return hit?.effect ?? "ask"
  }
  const advisorRules = [
    { action: "*", resource: "*", effect: "deny" },
    { action: "execute", resource: "*", effect: "allow" },
    { action: "apex_advisor_decide", resource: "*", effect: "allow" },
  ]
  const globalAllow = [{ action: "shell", resource: "*", effect: "allow" }, { action: "edit", resource: "*", effect: "allow" }]
  check("PROOF 1: with the plugin's deny-all alone, shell is denied", openCode(advisorRules, "shell", "ls") === "deny")
  check("PROOF 2: a global `shell: allow` appended after it makes OpenCode say allow", openCode([...advisorRules, ...globalAllow], "shell", "rm -rf x") === "allow")
  const incoming = openCode([...advisorRules, ...globalAllow], "shell", "rm -rf x")
  const cfg = GUARD.createDefaultGuardConfig()
  const guardEffect = (agent: string, action: string, resources: string[]) =>
    CORE.decide(cfg, { agent, action, resources, incoming: "allow", opaque: false }, { projectDir: "/proj", home: "/home/u" }).effect
  check("with the guard enforcing (the default) the built-in deny lowers it", incoming === "allow" && guardEffect("apex-advisor", "shell", ["rm -rf x"]) === "deny")
  check("the librarian: a global `read: allow` does not reach outside its wiki", guardEffect("apex-librarian", "read", ["/etc/passwd"]) === "deny")
  // With the guard off or only reporting, nothing lowered it: the hook below now does.
  const event = (agent: string, action: string, resources: string[]) => ({ agent, action, resources, effect: "allow" as string, message: undefined as string | undefined })
  const lockCtx: { hook?: (e: any) => any } = {}
  const ctx = { location: { directory: "/proj" }, permission: { hook: (_n: string, cb: (e: any) => any) => ((lockCtx.hook = cb), Effect.void) } }
  await Effect.runPromise(Effect.scoped(LOCK.registerHelperLock(ctx as never, { ...cfg, mode: "report" })))
  const run = (e: any) => (Effect.runSync(lockCtx.hook!(e)), e.effect)
  check("WITHOUT the guard enforcing, the lock denies the advisor's shell and edit", run(event("apex-advisor", "shell", ["rm -rf x"])) === "deny" && run(event("apex-advisor", "edit", ["/proj/a.ts"])) === "deny")
  check("…keeps its tools: execute and apex_advisor_decide stay allowed", run(event("apex-advisor", "execute", ["*"])) === "allow" && run(event("apex-advisor", "apex_advisor_decide", ["*"])) === "allow")
  check("the librarian: wiki read allowed, anything else denied", run(event("apex-librarian", "read", [`${LIB_WIKI()}/x.md`])) === "allow" && run(event("apex-librarian", "read", ["/etc/passwd"])) === "deny" && run(event("apex-librarian", "shell", ["ls"])) === "deny")
  check("other agents are untouched", run(event("build", "shell", ["rm -rf x"])) === "allow")
  check("a deny message the model can read", (() => {
    const e = event("apex-advisor", "shell", ["ls"])
    run(e)
    return typeof e.message === "string" && e.message.includes("apex.guard")
  })())
  check("the person's own guard.agents rule for the advisor still widens it (explicit)", (() => {
    const widened = { ...cfg, agents: CORE.mergeGuardAgents(cfg.agents, { "apex-advisor": [{ action: "read", effect: "allow" }] }) }
    return CORE.decide(widened, { agent: "apex-advisor", action: "read", resources: ["/proj/a"], incoming: "allow", opaque: false }, { projectDir: "/proj", home: "/h" }).effect === "allow"
  })())
}
function LIB_WIKI(): string {
  return GUARD.createDefaultGuardConfig().agents["apex-librarian"].find((r: any) => r.action === "read")!.resource.replace(/\/\*\*$/, "")
}


console.log(`\n${passed} ok, ${failed} fallos`)
if (failed) process.exit(1)
