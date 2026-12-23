/**
 * False blocks of the swarm policy (2.4.3), each with what stays denied: strict `sed -n` print forms, a standard bin
 * dir before the program (`/usr/bin/bun test`), and git-ops writing its commit-message file in OpenCode's temp dir only.
 * Run: bun test/swarm-policy-shell.test.ts
 */
import { mkdirSync, mkdtempSync, symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { decideRole, rolePolicies } from "../core/swarm-policy.js"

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

const PROJ = "/work/proj"
const policies = rolePolicies(PROJ)
const opts = { projectDir: PROJ, home: "/home/u", autoAllow: true }
/** Effect for one shell segment as the role sees it (incoming ask: what OpenCode would ask). */
const shellEffect = (agent: string, command: string) =>
  decideRole(policies, { agent, action: "shell", resources: [command], incoming: "ask", opaque: false }, opts)?.effect ?? "ask"
const fileEffect = (agent: string, action: string, resource: string) =>
  decideRole(policies, { agent, action, resources: [resource], incoming: "ask", opaque: false }, opts)?.effect ?? "ask"

console.log("[sed -n: only numeric prints]")
for (const agent of ["oracle", "researcher", "explore"]) {
  for (const ok of ["sed -n 10,20p file.ts", "sed -n '10,20p' src/a.ts", 'sed -n "5p" a.ts b.ts', "sed -n '1,3p;8,9p' a.ts", "sed -n 7p"]) {
    check(`${agent}: allows ${ok}`, shellEffect(agent, ok) === "allow", shellEffect(agent, ok))
  }
  for (const bad of [
    "sed -i 10p file", "sed -n 'w out.txt' file", "sed -n '1p;w out' file", "sed -n '1e' file", "sed -n 's/a/b/e' file", "sed 's/a/b/' file",
    "sed -n 10,20p -i file", "sed -n -e 10p file", "sed -n '10p' $(whoami)", "sed -n 10p -- file", "sed -n 10,20p file > out", "sed -n '10p;1e id' file",
    "sed -n 10p /etc/x*", "sed -n 10p a;rm b", "sed *",
  ]) {
    check(`${agent}: ${bad} is not allowed`, shellEffect(agent, bad) !== "allow", shellEffect(agent, bad))
  }
}
check("a chain of read-only commands with sed -n now passes segment by segment", ["git log -3", "sed -n 1,5p a.ts", "wc -l a.ts"].every((c) => shellEffect("oracle", c) === "allow"))

console.log("[a standard bin dir before the program]")
check("oracle: /usr/bin/bun test x.test.ts", shellEffect("oracle", "/usr/bin/bun test x.test.ts") === "allow")
check("oracle: /bin/ls and /usr/local/bin/rg", shellEffect("oracle", "/bin/ls -la") === "allow" && shellEffect("oracle", "/usr/local/bin/rg foo") === "allow")
check("fixer: /usr/bin/npm test", shellEffect("fixer", "/usr/bin/npm test") === "allow")
check("another directory is not normalised", shellEffect("oracle", "/home/u/bin/bun test x") !== "allow" && shellEffect("oracle", "/opt/bin/bun test x") !== "allow")
check("a path with .. or a subdirectory is not normalised", shellEffect("oracle", "/usr/bin/../bin/bun test") !== "allow" && shellEffect("oracle", "/usr/bin/x/bun test") !== "allow")
check("/usr/bin/git push still hits GIT_WRITE for fixer", shellEffect("fixer", "/usr/bin/git push origin main") === "deny")
check("/usr/bin/git commit still denied for fixer", shellEffect("fixer", "/usr/bin/git commit -m x") === "deny")
check("/bin/rm is not allowed (asks)", shellEffect("oracle", "/bin/rm -rf x") === "deny" || shellEffect("oracle", "/bin/rm -rf x") === "ask")
check("/bin/rm for build still asks", shellEffect("build", "/bin/rm -rf x") === "ask")
check("/usr/bin/git push --force for git-ops still asks", shellEffect("git-ops", "/usr/bin/git push --force") === "ask")
check("/usr/bin/sed -i is not allowed", shellEffect("oracle", "/usr/bin/sed -i s/a/b/ f") !== "allow")
check("/usr/bin/sed -n 1,2p f is", shellEffect("oracle", "/usr/bin/sed -n 1,2p f") === "allow")

console.log("[git-ops writes only in OpenCode's temp dir]")
const TMP = join(tmpdir(), "opencode")
for (const action of ["write", "edit"]) {
  check(`git-ops ${action}: a file in the temp dir`, fileEffect("git-ops", action, `${TMP}/msg.txt`) === "allow", fileEffect("git-ops", action, `${TMP}/msg.txt`))
  check(`git-ops ${action}: a file in a subfolder`, fileEffect("git-ops", action, `${TMP}/pr/body.md`) === "allow")
  check(`git-ops ${action}: the project is still denied`, fileEffect("git-ops", action, `${PROJ}/src/a.ts`) === "deny")
  check(`git-ops ${action}: /tmp itself and a look-alike are denied`, fileEffect("git-ops", action, `${tmpdir()}/x.txt`) === "deny" && fileEffect("git-ops", action, `${TMP}-other/x`) === "deny")
  check(`git-ops ${action}: .. cannot leave the temp dir`, fileEffect("git-ops", action, `${TMP}/../escape.txt`) === "deny" && fileEffect("git-ops", action, `${TMP}/a/../../escape.txt`) === "deny")
  check(`git-ops ${action}: a relative path is the project's`, fileEffect("git-ops", action, "msg.txt") === "deny")
}
check("git-ops patch/apply_patch: the temp dir only", fileEffect("git-ops", "patch", `${TMP}/x.patch`) === "allow" && fileEffect("git-ops", "apply_patch", `${PROJ}/x`) === "deny")
{
  // A symlink inside the temp dir that points out of it.
  mkdirSync(TMP, { recursive: true })
  const outside = mkdtempSync(join(tmpdir(), "apex-outside-"))
  const link = join(TMP, `link-${process.pid}`)
  try {
    symlinkSync(outside, link)
    check("git-ops: a symlink in the temp dir pointing out is denied", fileEffect("git-ops", "write", `${link}/x.txt`) === "deny", fileEffect("git-ops", "write", `${link}/x.txt`))
  } catch (error) {
    check("symlink test could be set up", false, String(error))
  }
}
check("other roles are unchanged: explore still cannot write in the temp dir", fileEffect("explore", "write", `${TMP}/x`) === "deny")
check("fixer outside the project still asks", fileEffect("fixer", "write", `${TMP}/x`) === "ask")

console.log(`\n${passed} ok, ${failed} fallos`)
if (failed > 0) process.exit(1)
