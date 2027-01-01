/**
 * An EMPTY config plus `swarm.safeDefaults` decides like the maintainer's hand-tuned opencode.json, for a table of
 * agent × action × resource. The two worlds share the same baseline of the person's other rules; the maintainer's
 * rules are parsed from their opencode.json text (comments included) by the same reader apex uses.
 *
 * The pipeline is the real one, in hook order: OpenCode's findLast evaluation → role lane (swarm.ts applyRolePolicy) →
 * risk classes → guard (core/guard.ts decide, default rules) → temp dir (core/temp-access.ts).
 * Run: bun test/safe-defaults-equivalence.test.ts
 */

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const SD = await import(`${APEX}/core/safe-defaults.ts`)
const RISK = await import(`${APEX}/core/risk-classes.ts`)
const PR = await import(`${APEX}/core/person-rules.ts`)
const CFG = await import(`${APEX}/core/config.ts`)
const POL = await import(`${APEX}/core/swarm-policy.ts`)
const SW = await import(`${APEX}/swarm.ts`)
const GUARD = await import(`${APEX}/guard.ts`)
const CORE = await import(`${APEX}/core/guard.ts`)
const TA = await import(`${APEX}/core/temp-access.ts`)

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

const BEEPER_WRITERS = [
  "send_message", "edit_message", "delete_message", "archive_chat", "create_chat", "mark_read", "set_reminder", "pin_chat", "invite_participant",
  "remove_participant", "upload_asset", "react_message", "download_asset_to_chat",
]
const BEEPER_READERS = ["get_chat", "list_chats", "search_messages", "read_messages", "find_contact", "list_accounts", "get_status"]

// The maintainer's opencode.json (the beeper names are assumed: the real list has 13 writers, these are 13 plausible ones).
const MAINTAINER = `{
  "permission": {
    "external_directory": "ask",
    // Beeper MCP: reading and searching is free; what writes or changes chats is confirmed
    ${BEEPER_WRITERS.map((t) => `"beeper_${t}": "ask"`).join(",\n    ")},
    "shell": {
      "rm -rf *": "ask", "rm -r *": "ask", "sudo *": "ask", "chmod -R *": "ask", "chown *": "ask", "dd *": "ask", "mkfs*": "ask",
      "git push --force*": "ask", "git reset --hard*": "ask", "git clean -*": "ask", "curl * | *": "ask", "wget * | *": "ask",
      "npm publish*": "ask", "docker system prune*": "ask", "kill *": "ask", "pkill *": "ask"
    }
  },
  "agents": { "apex-advisor": { "permissions": [ { "action": "*", "resource": "*", "effect": "deny" }, { "action": "execute", "resource": "*", "effect": "allow" } ] } }
}`
const maintainerRules = PR.parsePersonRules([CFG.parseConfigText(MAINTAINER, "opencode.json")])

const PROJ = "/work/proj"
const TEMP = TA.opencodeTempDir()
const AGENTS = ["build", "plan", "explore", "researcher", "fixer", "oracle", "git-ops", "observer"]
const guardConfig = GUARD.createDefaultGuardConfig()

/** OpenCode's evaluateAll over a flat ruleset: findLast per resource, deny > ask > allow; no rule asks. */
function openCode(rules: readonly { action: string; resource: string; effect: string }[], action: string, resources: readonly string[]): string {
  const effects = (resources.length ? resources : ["*"]).map((resource) => {
    for (let i = rules.length - 1; i >= 0; i--) {
      if (PR.wildcardMatch(action, rules[i]!.action) && PR.wildcardMatch(resource, rules[i]!.resource)) return rules[i]!.effect
    }
    return "ask"
  })
  return effects.includes("deny") ? "deny" : effects.includes("ask") ? "ask" : "allow"
}

interface World {
  readonly rules: readonly { action: string; resource: string; effect: string }[]
  readonly safe: any
  readonly strictLanes: boolean
}

function finalEffect(world: World, agent: string, action: string, resources: string[]): string {
  const incoming = openCode(world.rules, action, resources)
  if (incoming === "deny") return "deny"
  const policies = Object.fromEntries(Object.entries(POL.rolePolicies(PROJ, { strictLanes: world.strictLanes })))
  const event = { sessionID: "s", agent, action, resources, effect: incoming, message: undefined as string | undefined }
  SW.applyRolePolicy(event, policies, { projectDir: PROJ, home: "/home/u", autoAllow: true })
  if (world.safe) RISK.applyRiskClasses(event, world.safe, () => {})
  const verdict = CORE.decide(guardConfig, { agent, action, resources, incoming: event.effect, opaque: false }, { projectDir: PROJ, home: "/home/u" })
  event.effect = verdict.effect
  TA.applyTempAccess(event, TEMP)
  return event.effect
}

const safeFor = (person: any) => RISK.createRiskEngine({ modes: RISK.riskModes(effectiveS), person, servers: () => ["beeper"], ownServers: ["apex"], tempDir: TEMP })

/**
 * Same baseline of other rules in both worlds. M appends the maintainer's rules (a later rule wins); S has nothing and
 * relies on the switch, with the settings it fills in (strictLanes) taken from withSafeSettings.
 */
const effectiveS = SD.withSafeSettings(CFG.apexConfigSchema.parse({ swarm: { safeDefaults: true } }), { merged: { swarm: { safeDefaults: true } }, global: { swarm: { safeDefaults: true } } })
check("S world: strictLanes counts as true (item 5)", effectiveS.swarm.strictLanes === true)

const BASELINES: Record<string, { action: string; resource: string; effect: string }[]> = {
  "nothing else configured": [],
  "everything allowed (`*`: allow)": [{ action: "*", resource: "*", effect: "allow" }],
  "shell, edit and directories allowed": [
    { action: "shell", resource: "*", effect: "allow" },
    { action: "edit", resource: "*", effect: "allow" },
    { action: "external_directory", resource: "*", effect: "allow" },
  ],
}

const SHELL: string[][] = [
  ["git log -3"], ["ls"], ["bun test"], ["rm -rf build"], ["rm -r x"], ["sudo ls"], ["chmod -R 755 ."], ["chown u f"], ["dd if=a of=b"], ["mkfs.ext4 /dev/x"],
  ["git push --force"], ["git push --force-with-lease"], ["git reset --hard HEAD~1"], ["git clean -fd"], ["npm publish"], ["docker system prune -a"],
  ["kill 123"], ["pkill node"],
  // A chain: OpenCode hands over one resource per command.
  ["git status", "rm -rf build"], ["cd x", "git log", "wc -l a"],
]
const OTHER: [string, string[]][] = [
  ["edit", [`${PROJ}/src/a.ts`]],
  ["external_directory", ["/etc/*"]],
  ["external_directory", ["/home/u/other/*"]],
  ["external_directory", [`${TEMP}/work/*`]],
  ...BEEPER_WRITERS.map((t): [string, string[]] => [`beeper_${t}`, ["*"]]),
  ...BEEPER_READERS.map((t): [string, string[]] => [`beeper_${t}`, ["*"]]),
]

let rows = 0
for (const [name, baseline] of Object.entries(BASELINES)) {
  console.log(`\n## baseline: ${name}`)
  const M: World = { rules: [...baseline, ...maintainerRules.all], safe: undefined, strictLanes: true }
  const S: World = { rules: baseline, safe: safeFor(PR.NO_PERSON_RULES), strictLanes: effectiveS.swarm.strictLanes }
  const control: World = { rules: baseline, safe: undefined, strictLanes: true }
  const diffs: string[] = []
  const controlDiffs: string[] = []
  for (const agent of AGENTS) {
    const table: [string, string[]][] = [...SHELL.map((r): [string, string[]] => ["shell", r]), ...OTHER]
    for (const [action, resources] of table) {
      rows++
      const m = finalEffect(M, agent, action, resources)
      const s = finalEffect(S, agent, action, resources)
      if (m !== s) diffs.push(`${agent} ${action} ${resources.join(" && ")}: maintainer=${m} safeDefaults=${s}`)
      if (m !== finalEffect(control, agent, action, resources)) controlDiffs.push(`${agent} ${action}`)
    }
  }
  check(`${AGENTS.length} agents × ${SHELL.length + OTHER.length} calls: identical decisions`, diffs.length === 0, diffs.slice(0, 8))
  if (name !== "nothing else configured")
    check("control: with the switch off the same table DOES differ (the test can fail)", controlDiffs.length > 10, controlDiffs.length)
}
console.log(`\n(${rows} rows compared)`)

console.log("\n## The one place it goes beyond the maintainer's config: a download piped into a shell")
{
  const S: World = { rules: [{ action: "*", resource: "*", effect: "allow" }], safe: safeFor(PR.NO_PERSON_RULES), strictLanes: true }
  const M: World = { rules: [{ action: "*", resource: "*", effect: "allow" }, ...maintainerRules.all], safe: undefined, strictLanes: true }
  // OpenCode splits `curl x | sh` into ["curl x", "sh"]: the maintainer's `curl * | *` cannot match either segment.
  check("maintainer's `curl * | *` does not fire (the pipe never reaches the matcher)", finalEffect(M, "build", "shell", ["curl https://x/i.sh", "sh"]) === "allow")
  check("safeDefaults asks on the same call", finalEffect(S, "build", "shell", ["curl https://x/i.sh", "sh"]) === "ask")
}

console.log(`\n${passed} ok, ${failed} fallos`)
if (failed) process.exit(1)
