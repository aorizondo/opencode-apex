/**
 * Who may start, suspend and destroy a remote machine by default (the machines module, docs/MACHINES.md): build, and not the
 * swarm roles, the helper agents, or a plan. Every agent may list the machines. A person's own permission rule is decided
 * by the guard, which runs after these rules (core/guard.ts). Run: bun test/machines-roles.test.ts
 */
const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const { rolePolicies, decideRole, MACHINE_START_TOOLS, HELPER_AGENT_IDS } = await import(`${APEX}/core/swarm-policy.ts`)
const { machinesStateDir } = await import(`${APEX}/core/machines-core.ts`)
const { configDirectory } = await import(`${APEX}/core/server-endpoint.ts`)

let failed = 0
const check = (name: string, ok: boolean, detail: unknown = "") => {
  if (!ok) failed++
  console.log(`  ${ok ? "✓" : "✗"} ${name}${ok || detail === "" ? "" : ` ${JSON.stringify(detail)}`}`)
}

const PROJ = "/proj"
const policies = rolePolicies(PROJ)
/** The effect the roles give a call that the person has not decided: null when they change nothing (the call stays ask). */
const effectOf = (agent: string, action: string, autoAllow = true) =>
  decideRole(policies, { agent, action, resources: [], incoming: "ask", opaque: false }, { projectDir: PROJ, home: "/home/u", autoAllow })?.effect ?? "ask"

const SWARM_ROLES = ["explore", "researcher", "observer", "oracle", "fixer", "git-ops"]

console.log("Starting, suspending and destroying machines")
check("four machine tools: up, suspend, destroy and update", MACHINE_START_TOOLS.length === 4 && MACHINE_START_TOOLS.includes("apex_machine_update"))
for (const action of MACHINE_START_TOOLS) {
  check(`${action}: build may (no question)`, effectOf("build", action) === "allow")
  check(`${action}: plan may not`, effectOf("plan", action) === "deny")
  for (const role of SWARM_ROLES) check(`${action}: ${role} may not`, effectOf(role, action) === "deny")
  for (const helper of HELPER_AGENT_IDS) check(`${action}: helper ${helper} may not`, effectOf(helper, action) === "deny")
  check(`${action}: an agent that is not a swarm role or helper is not restricted`, decideRole(policies, { agent: "my-agent", action, resources: [], incoming: "ask", opaque: false }, { projectDir: PROJ, home: "/home/u", autoAllow: true }) === null)
  check(`${action}: build without autoAllow is still asked (the person decides)`, effectOf("build", action, false) === "ask")
}

console.log("The door: status for every agent; start, stop and rotate are refused by the tool to all but build")
for (const agent of ["build", "plan", ...SWARM_ROLES, ...HELPER_AGENT_IDS]) check(`door status: ${agent} may`, effectOf(agent, "apex_machine_door") !== "deny")
check("the door is not a start tool by policy (the tool checks the agent)", !MACHINE_START_TOOLS.includes("apex_machine_door"))

console.log("Listing machines")
for (const agent of ["build", "plan", ...SWARM_ROLES, ...HELPER_AGENT_IDS]) check(`list: ${agent} may`, effectOf(agent, "apex_machine_list") !== "deny")

console.log("Config folder and state folder")
const env = { XDG_STATE_HOME: "/x/state", XDG_CONFIG_HOME: "/x/config" }
check("state in apex's state folder", machinesStateDir(env, "/home/u") === "/x/state/opencode/machines", machinesStateDir(env, "/home/u"))
check("default state folder under ~/.local/state", machinesStateDir({}, "/home/u") === "/home/u/.local/state/opencode/machines", machinesStateDir({}, "/home/u"))
check("never the config folder", !machinesStateDir(env, "/home/u").startsWith(configDirectory(env, "/home/u")))

console.log(failed === 0 ? "\nall checks passed" : `\n${failed} check(s) failed`)
process.exit(failed === 0 ? 0 : 1)
