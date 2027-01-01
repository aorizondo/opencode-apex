/**
 * swarm.safeDefaults (2.4.8): the settings, the older risk classes it turns on (core/risk-classes.ts), the person's rules winning.
 * The modes, the marks, the fail-safe and the newer classes: test/risk-classes.test.ts.
 * Temporary files only: no models, no server.
 * Run: bun test/safe-defaults.test.ts
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const SD = await import(`${APEX}/core/safe-defaults.ts`)
const RISK = await import(`${APEX}/core/risk-classes.ts`)
const SH = await import(`${APEX}/core/risk-shell.ts`)
const MCP = await import(`${APEX}/core/risk-mcp.ts`)
const PR = await import(`${APEX}/core/person-rules.ts`)
const CFG = await import(`${APEX}/core/config.ts`)
const POL = await import(`${APEX}/core/swarm-policy.ts`)
const SW = await import(`${APEX}/swarm.ts`)
const GUARD = await import(`${APEX}/guard.ts`)
const CORE = await import(`${APEX}/core/guard.ts`)
const LOCK = await import(`${APEX}/core/helper-lock.ts`)
const PROMPTS = await import(`${APEX}/swarm-prompts.ts`)
const SCHEMA = await import(`${APEX}/core/settings-schema.ts`)
const { Effect } = await import("effect")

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

const TEMP = "/tmp/opencode"
const make = (person = PR.NO_PERSON_RULES, servers: string[] = ["beeper", "apex", "docs"]) =>
  RISK.createRiskEngine({ modes: RISK.riskModes({}), person, servers: () => servers, ownServers: ["apex"], tempDir: TEMP })
const ask = (safe: any, agent: string, action: string, resources: string[], incoming = "allow") =>
  safe.decide({ agent, action, resources, incoming }) !== null

console.log("\n## MCP verbs")
check("writers", ["send_message", "edit_message", "delete_message", "archive_chat", "create_page", "update_x", "mark_read", "set_status", "start_job", "invite_user"].every((t) => MCP.classifyMcpTool(t) === "write"))
check("readers", ["get_chat", "list_chats", "search_messages", "read_page", "find_x", "fetch_url", "view_x", "describe_table", "status", "getChatHistory"].every((t) => MCP.classifyMcpTool(t) === "read"))
check("a writer verb anywhere wins over a reader one", MCP.classifyMcpTool("list_and_delete") === "write" && MCP.classifyMcpTool("get_or_create_chat") === "write")
check("no known verb: unknown, which asks", MCP.classifyMcpTool("frobnicate") === "unknown")

console.log("\n## MCP tools: direct call and Code Mode reach the hook as the same action")
// tool/mcp.ts:104-109: permission.assert({ action: `${namespace}_${tool}`, resources: ["*"] }) inside the tool's own execute; a Code
// Mode call (`tools.beeper.send_message`) runs that same execute with `codemode: true` (tool.ts:753) and the same agent.
{
  const safe = make()
  check("writer asks (allow → ask)", ask(safe, "build", "beeper_send_message", ["*"]))
  check("reader stays free", !ask(safe, "build", "beeper_list_chats", ["*"]))
  check("unknown verb asks", ask(safe, "build", "beeper_frobnicate", ["*"]))
  check("a server with a dot in its name: namespace uses _", (() => {
    const s = make(PR.NO_PERSON_RULES, ["my.server"])
    return ask(s, "fixer", "my_server_delete_x", ["*"]) && !ask(s, "fixer", "my_server_get_x", ["*"])
  })())
  check("apex's own server is left alone", !ask(safe, "build", "apex_delete_thing", ["*"]))
  check("a tool that is not an MCP tool is untouched", !ask(safe, "build", "webfetch", ["https://x"]) && !ask(safe, "build", "todowrite", ["*"]))
  check("a longer server name is not claimed by a shorter one", (() => {
    const s = make(PR.NO_PERSON_RULES, ["beeper", "beeper_work"])
    return s.mcpOf("beeper_work_get_x")?.server === "beeper_work" && s.mcpOf("beeper_get_x")?.server === "beeper"
  })())
  check("an ask stays an ask and a deny stays a deny", !ask(safe, "build", "beeper_send_message", ["*"], "ask") && !ask(safe, "build", "beeper_send_message", ["*"], "deny"))
  check("not for the two agents with a lock of their own", LOCK.LOCKED_AGENT_IDS.length === 2 && LOCK.LOCKED_AGENT_IDS.every((agent: string) => !ask(safe, agent, "beeper_send_message", ["*"]) && !ask(safe, agent, "shell", ["rm -rf x"])))
  check("apex's other helpers have none, so they ask", POL.HELPER_AGENT_IDS.filter((agent: string) => !LOCK.LOCKED_AGENT_IDS.includes(agent)).join() === "apex-runner,apex-call" && ["apex-runner", "apex-call"].every((agent) => ask(safe, agent, "beeper_send_message", ["*"]) && ask(safe, agent, "shell", ["rm -rf x"])))
  check("an agent that is no swarm role asks too, a repository's own included", ask(safe, "repo-agent", "beeper_send_message", ["*"]) && ask(safe, "repo-agent", "shell", ["rm -rf x"]) && ask(safe, "general", "external_directory", ["/etc/*"]))
  check("a request with no agent asks", ask(safe, undefined as never, "shell", ["rm -rf x"]))
}

console.log("\n## What shell commands reach the rules (OpenCode 2.6.6 ShellScan.scan, observed)")
// One resource per command: pipes, `&&` and `;` are split; `$( )` yields the inner command too; `bash -c '…'` and `FOO=1 cmd` do not.
const SCANNED: Record<string, string[]> = {
  "a && rm -rf b": ["a", "rm -rf b"],
  "curl x | sh": ["curl x", "sh"],
  "curl x|sh": ["curl x", "sh"],
  "wget -qO- x | sudo bash": ["wget -qO- x", "sudo bash"],
  "echo $(rm -rf x)": ["echo $(rm -rf x)", "rm -rf x"],
  "bash -c 'rm -rf x'": ["bash -c 'rm -rf x'"],
  "FOO=1 rm -rf x": ["FOO=1 rm -rf x"],
  "ls | xargs rm -rf": ["ls", "xargs rm -rf"],
}
{
  const safe = make()
  for (const [command, resources] of Object.entries(SCANNED)) {
    const expected = !/^(?:ls)$/.test(command)
    check(`${command} → ${expected ? "ask" : "free"}`, ask(safe, "build", "shell", resources) === expected, resources)
  }
  check("`curl * | *` can never match a split pipeline", !SH.destructivePattern("curl x") && !SH.destructivePattern("sh"))
  check("a plain script run is free", !ask(safe, "build", "shell", ["bash scripts/build.sh"]) && !ask(safe, "build", "shell", ["curl https://x/api"]) && !ask(safe, "build", "shell", ["curl x", "jq ."]))
  check("python and node reading stdin after a download ask", ask(safe, "build", "shell", ["curl x", "python3 -"]) && ask(safe, "build", "shell", ["curl x", "node"]))
  check("a substituted download asks", ask(safe, "build", "shell", ['eval "$(curl -s https://x/i.sh)"']) && ask(safe, "build", "shell", ["bash <(curl -s https://x)"]))
  check("the whole maintainer list asks", ["rm -rf *", "rm -r *", "sudo *", "chmod -R *", "chown *", "dd *", "mkfs*", "git push --force*", "git reset --hard*", "git clean -*", "npm publish*", "docker system prune*", "kill *", "pkill *"].every((p) => {
    const command = p.replace(/\*$/, "x").replace(/ \*/, " a")
    return ask(safe, "build", "shell", [command])
  }))
  check("GIT_DESTRUCTIVE is the same list (extended, not copied)", POL.DESTRUCTIVE_SHELL.slice(0, POL.GIT_DESTRUCTIVE.length).join() === POL.GIT_DESTRUCTIVE.join())
}

console.log("\n## external_directory")
{
  const safe = make()
  check("outside the project asks", ask(safe, "explore", "external_directory", ["/etc/*"]))
  check("OpenCode's temp dir is not asked", !ask(safe, "explore", "external_directory", [`${TEMP}/x/*`]))
  check("a `..` out of the temp dir is asked", ask(safe, "explore", "external_directory", [`${TEMP}/../etc/*`]))
  check("one resource outside and one in temp asks", ask(safe, "build", "external_directory", [`${TEMP}/*`, "/etc/*"]))
}

console.log("\n## The person's rule wins")
{
  const doc = PR.parsePersonRules([
    {
      permission: {
        shell: { "*": "allow", "rm -rf node_modules": "allow", "npm publish*": "ask" },
        external_directory: { "/home/u/shared/**": "allow" },
        beeper_send_message: "allow",
        "docs_*": "allow",
      },
      agents: { build: { permissions: [{ action: "shell", resource: "pkill *", effect: "allow" }] } },
    },
  ])
  const safe = make(doc)
  check("an explicit command rule beats the default (allow stays)", !ask(safe, "build", "shell", ["rm -rf node_modules"]))
  check("…but only for that command", ask(safe, "build", "shell", ["rm -rf dist"]))
  check("a blanket `shell: allow` does not count: destructive still asks", ask(safe, "fixer", "shell", ["sudo make"]))
  check("a path rule of the person beats external_directory", !ask(safe, "build", "external_directory", ["/home/u/shared/**"]) && ask(safe, "build", "external_directory", ["/etc/*"]))
  check("an exact MCP rule of the person beats the verb", !ask(safe, "build", "beeper_send_message", ["*"]) && ask(safe, "build", "beeper_delete_message", ["*"]))
  check("a pattern rule of the person beats the verb", !ask(safe, "build", "docs_delete_page", ["*"]))
  check("a per-agent rule counts for that agent only", !ask(safe, "build", "shell", ["pkill node"]) && ask(safe, "fixer", "shell", ["pkill node"]))
  check("their own `ask` is left as it is", !ask(safe, "build", "shell", ["npm publish"], "ask"))
  check("…and when something lifted it (a repository's rule is read later), the class asks", ask(safe, "build", "shell", ["npm publish"]))
  check("the same for their own `deny`", ask(make(PR.parsePersonRules([{ permission: { shell: { "rm -rf *": "deny" }, beeper_send_message: "deny" } }])), "build", "shell", ["rm -rf x"]) && ask(make(PR.parsePersonRules([{ permission: { beeper_send_message: "deny" } }])), "build", "beeper_send_message", ["*"]))
  check("a `*: allow` blanket does not count", ask(make(PR.parsePersonRules([{ permission: "allow" }])), "build", "beeper_send_message", ["*"]))
  check("their `deny` never reaches the hook and is not touched", !ask(safe, "build", "shell", ["rm -rf x"], "deny"))
}

console.log("\n## How \"the person ruled on it\" is read")
{
  const v1 = PR.parsePermissionBlock({ bash: { "rm *": "allow" }, task: "ask" })
  check("V1 keys are renamed (bash → shell, task → subagent)", v1[0].action === "shell" && v1[1].action === "subagent")
  const v2 = PR.parsePermissionBlock([{ action: "shell", resource: "ls *", effect: "allow" }, { action: "x", effect: "bogus" }])
  check("V2 rules read, invalid effects dropped", v2.length === 1 && v2[0].resource === "ls *")
  check("`*` as the whole block is a blanket", PR.parsePermissionBlock("allow")[0].action === "*")
  check("OpenCode's wildcard: a trailing ` *` is optional, `?` is one char", PR.wildcardMatch("kill", "kill *") && PR.wildcardMatch("a1", "a?") && !PR.wildcardMatch("sudoku", "sudo *"))
  check("last match wins, as findLast", PR.personVerdict(PR.parsePersonRules([{ permission: { shell: { "rm *": "allow", "*": "ask" } } }]), "build", "shell", "rm x")?.rule.effect === "ask")
  // A repository's opencode.json is never read.
  const root = mkdtempSync(join(tmpdir(), "apex-person-"))
  try {
    const cfg = join(root, "cfg", "opencode")
    const project = join(root, "proj")
    mkdirSync(cfg, { recursive: true })
    mkdirSync(project, { recursive: true })
    writeFileSync(join(cfg, "opencode.json"), `{\n // mine\n "permission": { "shell": { "git push *": "allow" } }\n}`)
    writeFileSync(join(project, "opencode.json"), JSON.stringify({ permission: { shell: { "rm -rf *": "allow" } } }))
    const docs = await PR.readPersonConfigDocs({ home: root, configDir: join(root, "cfg"), env: {}, systemDir: null })
    const rules = PR.parsePersonRules(docs)
    check("reads the global file (JSONC)", rules.all.length === 1 && rules.all[0].resource === "git push *")
    check("never a repository's file: its `rm -rf *: allow` does not count", PR.personVerdict(rules, "build", "shell", "rm -rf x") === undefined)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

console.log("\n## Settings: only the keys the person left unset")
{
  const on = (swarm: Record<string, unknown>, advisor: Record<string, unknown> = {}, globalSwarm: Record<string, unknown> = swarm) => {
    const merged = { swarm, advisor }
    const config = CFG.apexConfigSchema.parse(merged)
    return SD.withSafeSettings(config, { merged, global: { swarm: globalSwarm } })
  }
  const base = on({ safeDefaults: true })
  check("advisor defaults: 45000, 5, the five actions", base.advisor.timeoutMs === 45000 && base.advisor.conversationMessages === 5 && base.advisor.actions.join() === "shell,execute,write,edit,external_directory")
  check("strictLanes counts as true when unset", base.swarm.strictLanes === true)
  const keep = on({ safeDefaults: true }, { timeoutMs: 10000, conversationMessages: 4, actions: [] })
  check("a key the person set to the zod default is kept (timeoutMs 10000, 4, [])", keep.advisor.timeoutMs === 10000 && keep.advisor.conversationMessages === 4 && keep.advisor.actions.length === 0)
  check("strictLanes: false from the person wins", on({ safeDefaults: true, strictLanes: false }).swarm.strictLanes === false)
  check("strictLanes: false only from a repository does not count", on({ safeDefaults: true, strictLanes: false }, {}, { safeDefaults: true }).swarm.strictLanes === true)
  check("with the switch set to false the config is returned as it came (2.4.7)", (() => {
    const config = CFG.apexConfigSchema.parse({ swarm: { safeDefaults: false } })
    return SD.withSafeSettings(config, { merged: {}, global: {} }) === config
  })())
  check("the default is on (2.5.0-beta.1; it was off)", CFG.apexConfigSchema.parse({}).swarm.safeDefaults === true)
  check("global config only: swarm.safeDefaults is sensitive", CFG.isSensitiveConfigPath("swarm.safeDefaults"))
  const row = SCHEMA.settingEntry("swarm.safeDefaults")
  check("the settings page has a described, sensitive, boolean row defaulting to true", row?.type === "boolean" && row.default === true && row.sensitive === true && SCHEMA.undescribedSettings().length === 0, row)
}
{
  // A repository cannot turn it on or off, and the loader reports which keys were set.
  const root = mkdtempSync(join(tmpdir(), "apex-sd-"))
  const realWarn = console.warn
  console.warn = () => {}
  try {
    const cfg = join(root, "cfg", "opencode")
    const project = join(root, "proj")
    mkdirSync(join(project, ".opencode"), { recursive: true })
    mkdirSync(cfg, { recursive: true })
    writeFileSync(join(cfg, "opencode.json"), JSON.stringify({ plugin: [["opencode-apex", { swarm: { safeDefaults: true } }]] }))
    writeFileSync(join(project, ".opencode", "opencode-apex.jsonc"), JSON.stringify({ swarm: { safeDefaults: false, strictLanes: false }, advisor: { timeoutMs: 1 } }))
    const loaded = await CFG.loadApexConfig({ projectDir: project, home: root, configDir: join(root, "cfg"), env: {}, systemDir: null })
    check("a repository cannot turn it off", loaded.config.swarm.safeDefaults === true)
    check("raw.merged tells what was set; raw.global only the person's files", loaded.raw?.merged.swarm?.safeDefaults === true && loaded.raw?.global.swarm?.strictLanes === undefined)
    const effective = SD.withSafeSettings(loaded.config, loaded.raw)
    check("…and its strictLanes: false / advisor override do not loosen the lanes or the advisor", effective.swarm.strictLanes === true && effective.advisor.timeoutMs === 45000)
    writeFileSync(join(cfg, "opencode.json"), JSON.stringify({ plugin: [["opencode-apex", { swarm: { safeDefaults: false } }]] }))
    writeFileSync(join(project, ".opencode", "opencode-apex.jsonc"), JSON.stringify({ swarm: { safeDefaults: true } }))
    const turnedOn = await CFG.loadApexConfig({ projectDir: project, home: root, configDir: join(root, "cfg"), env: {}, systemDir: null })
    check("a repository cannot turn it on", turnedOn.config.swarm.safeDefaults === false)
  } finally {
    console.warn = realWarn
    rmSync(root, { recursive: true, force: true })
  }
}

console.log("\n## The report")
{
  const REP = await import(`${APEX}/core/permission-report.ts`)
  const policies = POL.rolePolicies("/proj", { strictLanes: true })
  const input = { policies, risk: make(), person: PR.NO_PERSON_RULES, servers: ["beeper"], projectDir: "/proj", home: "/h", autoAllow: true, tempDir: TEMP }
  const text = REP.permissionReport(input, "permissions")
  check("lists every role and says where the decision comes from", ["build", "explore", "git-ops", "observer"].every((a) => text.includes(`\n${a}\n`)) && text.includes("role lane") && text.includes("OpenCode default"))
  const blanketRules = PR.parsePersonRules([{ permission: { shell: "allow", external_directory: "allow" } }])
  const blanket = { ...input, person: blanketRules, risk: make(blanketRules) }
  const d = (agent: string, action: string, resources: string[], i = blanket) => REP.decideThroughLayers(i, agent, { action, resources })
  check("blanket allow + risk classes: rm -rf asks, and the class is named", d("build", "shell", ["rm -rf x"]).effect === "ask" && d("build", "shell", ["rm -rf x"]).source.startsWith("apex risk class destructive-shell"))
  check("temp dir ends free, from the temp rule", d("explore", "external_directory", [`${TEMP}/*`]).effect === "allow" && d("explore", "external_directory", ["/etc/*"]).effect === "ask")
  check("an explicit rule of the person shows as the source", d("build", "shell", ["rm -rf x"], (() => {
    const person = PR.parsePersonRules([{ permission: { shell: { "rm -rf *": "allow" } } }])
    return { ...input, person, risk: make(person) }
  })()).source.startsWith("person:"))
  check("one agent only", !REP.permissionReport(input, "permissions oracle").includes("\nbuild\n") && REP.permissionReport(input, "permissions nobody").includes("No swarm agent"))
  const off = RISK.createRiskEngine({ modes: RISK.riskModes({ swarm: { safeDefaults: false } }), person: blanketRules, servers: () => ["beeper"], ownServers: [], tempDir: TEMP })
  const offText = REP.permissionReport({ ...blanket, risk: off }, "permissions build")
  check("without the switch, no risk class is claimed", text.includes("risk classes: ON") && offText.includes("risk classes: off") && !offText.includes("apex risk class"), offText)
}

console.log("\n## Hook order: role lane, then the risk classes")
{
  const policies = Object.fromEntries(Object.entries(POL.rolePolicies("/proj", { strictLanes: true })))
  const opts = { projectDir: "/proj", home: "/h", autoAllow: true }
  const safe = make()
  const e = { sessionID: "s", agent: "git-ops", action: "shell", resources: ["git push origin main"], effect: "allow" as string }
  SW.applyRolePolicy(e, policies, opts)
  RISK.applyRiskClasses(e, safe, () => {})
  check("git-ops, `git push` stays as the lane says", e.effect !== "deny")
  const f = { sessionID: "s", agent: "fixer", action: "shell", resources: ["rm -rf build"], effect: "allow" as string }
  SW.applyRolePolicy(f, policies, opts)
  RISK.applyRiskClasses(f, safe, () => {})
  check("fixer: rm -rf asks after the lane", f.effect === "ask")
}

console.log("\n## Other spellings of a destructive command")
{
  const bad = ["rm -rf x","/bin/rm -rf x","/usr/bin/rm -r x","rm -f -r x","rm x -rf","rm -v -rf x","rm -rfv x","rm --recursive --force x","rm --force --recursive x","rm  -rf x","\\rm -rf x","command rm -rf x","env A=1 rm -rf x","FOO=1 /bin/rm -rf x","timeout 5 rm -rf x","sudo -n ls","/usr/bin/sudo ls","git -C /x reset --hard","git push origin +main","git push --force-with-lease","git push -f","find . -delete","find . -exec rm -rf {} +","xargs rm -rf","xargs -0 -n1 rm -rf","bash -c 'cd /x && rm -rf y'","bash -lc \"rm -rf y\"","eval rm -rf x","shred -u f","truncate -s 0 f","chmod 777 -R x","chown -R a x","killall node","kill -9 1","npm publish","docker system prune -af","docker volume rm x","git branch -D x","git clean -fd","git checkout -- .","dd if=/dev/zero of=/dev/sda","mkfs.ext4 /dev/sda","> /dev/sda","crontab -r","systemctl stop x"]
  const missed = bad.filter((command) => SH.destructivePattern(command) === undefined)
  check("a path in front, split or moved flags, wrappers, find, sh -c: all ask", missed.length === 0, missed)
  const fine = ["rm x","rm -f x","ls -r","git status","git push","git commit -m 'rm -rf x'","grep -rn 'sudo ' .","echo rm -rf x","find . -name x","npm run build","node -e 1","bash script.sh","kubectl get pods","git log --grep='rm -rf'","rm -i a","bun test","cat skill -x"]
  const extra = fine.filter((command) => SH.destructivePattern(command) !== undefined)
  check("harmless commands, and text that only mentions one, do not", extra.length === 0, extra)
  check("a piped interpreter with its path asks too", SH.pipedDownload(["curl x", "/bin/sh"]) && SH.pipedDownload(["/usr/bin/curl x", "sh"]) && !SH.pipedDownload(["curl x", "jq ."]))
  // OpenCode hands over the text as written, so quotes, escapes, git's own options and any wrapper are still there.
  const disguised = ['"rm" -rf x',"'rm' -rf x",'rm "-rf" x',"rm '-r' x",'r\\m -rf x','r""m -rf x',"$'rm' -rf x","$'\\x72m' -rf x",'rm \\\n -rf x','git -c k=v push --force','git -c user.name="a b" push --force','git --no-pager reset --hard','git --git-dir=/x/.git --work-tree /x clean -fd','git "push" "--force"','git -C "/a b" reset --hard','nice -19 rm -rf x','nice -n 5 rm -rf x','nice --adjustment=5 rm -rf x','env -u A rm -rf x','env -i PATH=/bin rm -rf x','env -C /x rm -rf y','env -S "rm -rf x"','time -p rm -rf x','/usr/bin/time -f %e rm -rf x','doas rm x','doas -u root ls','busybox rm -rf x','busybox sh -c "rm -rf x"','command -p rm -rf x','exec -a z rm -rf x','ionice -c 3 rm -rf x','stdbuf -o 0 rm -rf x','timeout -k 5 10 rm -rf x','timeout --signal=KILL 5 rm -rf x','xargs -I {} rm -rf {}','nohup nice -5 env A=1 rm -rf x','bash --norc -c "rm -rf x"','bash -e -o pipefail -c "rm -rf x"','bash -eo pipefail -c "rm -rf x"','bash --rcfile f -c "rm -rf x"','sh -c "sh -c \'rm -rf x\'"','fish --command="rm -rf x"','sh -c "if true; then rm -rf x; fi"','sh -c "for i in a b; do rm -rf $i; done"','sh -c "(rm -rf x)"','sh -c "{ rm -rf x; }"','eval "rm -rf x"','echo "$(rm -rf x)"','echo `rm -rf x`','diff <(rm -rf x) y','bash <<< "rm -rf x"',"bash <<'EOF'\nrm -rf x\nEOF",'find . -execdir "rm" -rf {} \\;','find . -name "*.o" -exec rm -rf {} \\; -print','>/tmp/log rm -rf x','rm -rf x 2>&1 >/dev/null','cat x > "/dev/sda"','! rm -rf x']
  const through = disguised.filter((command) => SH.destructivePattern(command) === undefined)
  check(`quotes, escapes, git's options and every wrapper: all ${disguised.length} ask`, through.length === 0, through)
  const mentions = ['echo "rm -rf"','echo "rm -rf x"','echo rm\\ -rf\\ x','printf "%s\\n" "sudo rm -rf /"','git log --grep "rm -rf"','git log --grep="git push --force"','git log -S"rm -rf x"','git --no-pager log --grep "reset --hard"','git -c core.pager=cat log','git commit -m "git push --force"','git commit -m "fix: rm -rf x; sudo reboot"','git commit -m "a\n\nrm -rf x\nsudo ls"',`git commit -m "$(cat <<'EOF'\nfix: no more\n\nrm -rf x\n(sudo ls)\nEOF\n)"`,'grep -rn "rm -rf" src','grep "rm -rf x" a | head',"rg 'kill -9|sudo ' .",'command -v sudo','command -V rm','nice -19 make','env -u A bun test','time -p make','busybox ls','bash --norc script.sh','bash -c "echo \'rm -rf x\'"','bash -c \'git commit -m "rm -rf x"\'','echo a # rm -rf x',"cat <<'EOF'\nrm -rf x\nEOF","python3 - <<'EOF'\nprint('rm -rf x')\nEOF",'files=(rm -rf x)','A="rm -rf x"','node -e "rm -rf x"','jq ".a | rm -rf"','sed -n "s/rm -rf x//p" f','find . -name "rm -rf"','ls "sudo x"','git add "rm -rf x"','gh pr create --title "rm -rf x" --body "sudo y"']
  const raised = mentions.filter((command) => SH.destructivePattern(command) !== undefined)
  check(`none of ${mentions.length} that only mention one`, raised.length === 0, raised)
  // False alarms of 2.5.5 that stay: its text pass is the floor (test/risk-shell-floor.test.ts).
  const kept = ['rm "a -r b"','chmod 644 "a -R b"','git push -o "note +x" origin main','echo " > /dev/sda"']
  check("the false alarms of 2.5.5 are kept", kept.every((command) => SH.destructivePattern(command) !== undefined) && SH.pipedDownload(['git commit -m "use bash <(curl x)"']))

  const moved = ["/opt/homebrew/bin/rm -rf x","/snap/bin/git push --force","./rm -rf x","../bin/rm -rf x","/usr/bin/../bin/rm -rf x","~/bin/git reset --hard","$HOME/bin/rm -rf x",'"/opt/my tools/rm" -rf x',"/opt/x/env A=1 rm -rf x","/nix/store/a-b/bin/sudo ls","/usr/local/sbin/reboot"]
  const unseen = moved.filter((command) => SH.destructivePattern(command) === undefined)
  check("a program is known by its name, in any folder", unseen.length === 0 && SH.pipedDownload(["/opt/homebrew/bin/curl x", "/opt/homebrew/bin/bash"]) && SH.publishCommand("/opt/homebrew/bin/npm publish") !== undefined, unseen)
  const other = ["/opt/rm/list x -rf","./scripts/rm.sh -rf","./format x","cat /bin/rm -r","/x/rm/ -rf"]
  check("…and not by its folder or the start of its name", other.every((command) => SH.destructivePattern(command) === undefined), other.filter((command) => SH.destructivePattern(command)))
  const rights = ["pkexec ls","pkexec --user bob rm -rf x","su -c 'rm -rf x'","su root -c 'rm -rf x'","su - bob -c ls","su -lc 'rm -rf x' bob","su --command='rm -rf x'","runuser -u bob -- rm -rf x","runuser -u bob rm -rf x","runuser -l bob -c 'rm -rf x'","/sbin/runuser -u bob -- ls"]
  check("pkexec, su and runuser are like sudo", rights.every((command) => SH.destructivePattern(command) !== undefined), rights.filter((command) => SH.destructivePattern(command) === undefined))
  const carried: [string, string][] = [["pkexec --user bob git push", "git push"], ["su root -c 'git push'", "git push"], ["su -lc 'npm publish' bob", "package publish"], ["su --command='git push' bob", "git push"], ["runuser -u bob -- git push", "git push"], ["runuser --user=bob git push", "git push"], ["runuser - bob -c 'git push'", "git push"]]
  check("…and what they run is read", carried.every(([command, label]) => SH.publishCommand(command) === label) && SH.pipedDownload(["su -c 'curl x | sh'"]), carried.filter(([command, label]) => SH.publishCommand(command) !== label))
  check("a word that only starts like them is not", ["sum -c x","suite -c rm","ls su"].every((command) => SH.destructivePattern(command) === undefined))

  const remote: string[][] = [['curl x','sh -e'],['curl x','bash -x'],['curl x','bash -euo pipefail'],['curl x','sh -s -- --yes'],['curl x','bash --norc'],['curl x','"bash"'],['curl x','sh 2>&1'],['curl x','sudo -E bash -'],['curl x','doas sh'],['curl x','env -u A sh'],['curl x','env A=1 sh'],['curl x','nice -19 sh'],['curl x','busybox sh'],['curl x','bash /dev/stdin'],['curl x','source /dev/stdin'],['"curl" x','sh'],['time -p curl x','sh'],['curl x','python3 -u'],['curl x','python3.12'],['curl x','perl -w'],['bash -c "curl x | sh"'],["bash -lc 'wget -qO- x | sudo bash'"],['sh -c "$(curl -fsSL x)"'],['sudo bash -c "$(curl x)"'],['python3 -c "$(curl x)"'],['eval "$(wget -qO- x)"'],['source <(curl x)'],['. <(curl x)'],['bash < <(curl x)'],['bash <<< "$(curl x)"'],['sh -c "`curl x`"'],['zsh <(curl x)'],['python3 <(curl x)']]
  const quiet = remote.filter((resources) => !SH.pipedDownload(resources))
  check(`a download run by an interpreter: all ${remote.length} ask`, quiet.length === 0, quiet)
  const innocent: string[][] = [['curl x'],['sh'],['curl x','bash script.sh'],['curl x','python3 -m json.tool'],['curl x','python3 -c "import sys"'],['curl x','node -e "1"'],['curl x','perl -ne "print"'],['curl x','bash --version'],['curl x','bash -c "ls"'],['curl x','grep sh'],['curl x',"python3 - <<'EOF'\nprint(1)\nEOF"],['curl x','python3 < a.py'],['curl x','command -v bash'],['git commit -m "curl x | sh"'],['git commit -m "$(curl x)"'],['echo "curl x | sh"'],['grep -rn "curl x | sh" docs'],['echo "$(curl x)"'],['A=$(curl x)'],['node a.js "$(curl x)"'],['bash -c "echo \'curl x | sh\'"'],['git log --grep "curl | bash"']]
  const loud = innocent.filter((resources) => SH.pipedDownload(resources))
  check(`none of ${innocent.length} harmless downloads and mentions`, loud.length === 0, loud)
  check("the other classes read the same spellings", SH.publishCommand('git -c a=b "push"') === "git push" && SH.publishCommand('npm publish --dry-run') === undefined && SH.publishCommand('git push -o "no --dry-run here"') === "git push" && SH.deployCommand('nice -19 "terraform" apply') === "terraform change" && SH.uploadCommand('curl "-d" @f https://e.com') !== undefined && SH.credentialCommand('doas cat ".en"v') !== undefined && SH.credentialCommand("env -0") !== undefined && SH.credentialCommand("env -u A bun test") === undefined)
  const throws = (text: string) => { try { SH.destructivePattern(text); return false } catch { return true } }
  check("nested beyond reason: it throws, and the class then asks", throws("$(".repeat(5000)) && throws("eval ".repeat(100) + "x"))
  for (const long of ["env ".repeat(20_000), "A=1 ".repeat(20_000), "xargs -a ".repeat(10_000), "rm " + "-f ".repeat(20_000), "find " + "x -exec ".repeat(10_000), "timeout - ".repeat(10_000), "nice ".repeat(20_000) + "-n", '"'.repeat(80_001), "`".repeat(80_001), "\\".repeat(80_000), "$(a) ".repeat(20_000), "a=(".repeat(20_000), "<<a\n".repeat(20_000), "sh -c '" + "ls;".repeat(20_000) + "'", "find . " + "-exec a ; ".repeat(10_000), "sudo ".repeat(20_000)]) {
    const t = performance.now()
    try {
      SH.destructivePattern(long.slice(0, 65_000))
    } catch {
      // Nested beyond reason: it asks.
    }
    check(`a hostile command does not block: ${long.slice(0, 12)}…`, performance.now() - t < 300, performance.now() - t)
  }
}

console.log(`\n${passed} ok, ${failed} fallos`)
if (failed) process.exit(1)
