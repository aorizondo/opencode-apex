/**
 * Project id migration (2.5, core/project-id-migrate.ts): archived legacy projects are paired with the live git project
 * at the same folder; the personal layer folder and the grants file move to the new id once, never over newer data.
 * Temporary folders only: no server, no OpenCode state.
 * Run: bun test/project-id-migrate.test.ts
 */

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const mig = await import(`${APEX}/core/project-id-migrate.ts`)
const grants = await import(`${APEX}/core/grants.ts`)
const { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync, readFileSync, renameSync } = await import("node:fs")
const { tmpdir } = await import("node:os")
const { join } = await import("node:path")

let passed = 0
let failed = 0
const check = (name: string, ok: boolean) => {
  if (ok) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.log(`  ✗ ${name}`)
  }
}

const OLD = "1a2b3c4d5e6f7a8b"
const NEW = "9f8e7d6c5b4a3921"
const FOLDER = "/work/repo"
const root = mkdtempSync(join(tmpdir(), "apex-idmig-"))
const globalDir = join(root, "global")
const grantsBase = join(root, "state")
const logs: string[] = []
const log = (level: string, text: string) => logs.push(`${level} ${text}`)
const exists = (p: string) => existsSync(p)
const row = (id: string, canonical: string, extra: Record<string, unknown> = {}) => ({ id, canonical, archived: false, ...extra })
const legacy = row(OLD, FOLDER, { archived: true, vcs: "git" })
const live = row(NEW, FOLDER, { vcs: "git" })

function seed(): void {
  mkdirSync(join(globalDir, "project", OLD, "skills"), { recursive: true })
  writeFileSync(join(globalDir, "project", OLD, "apex.jsonc"), '{"plan":{"minSteps":3}}')
  mkdirSync(join(grantsBase, "apex", "grants"), { recursive: true })
  writeFileSync(grants.grantsFile(`project:${OLD}`, grantsBase), '{"version":1,"project":"old","grants":[]}')
}
const clean = () => {
  rmSync(join(root, "global"), { recursive: true, force: true })
  rmSync(join(root, "state"), { recursive: true, force: true })
}
const run = (rows: unknown[], rename?: (a: string, b: string) => void) =>
  mig.migrateProjectIds(rows, { globalDir, grantsBase, rename, log })

console.log("pairing")
check("archived legacy and live git project at one folder pair", JSON.stringify(mig.pairIdChanges([legacy, live])) === JSON.stringify([{ from: OLD, to: NEW, canonical: FOLDER }]))
check("different folder: no pair", mig.pairIdChanges([legacy, row(NEW, "/other", { vcs: "git" })]).length === 0)
check("live project that is not git: no pair", mig.pairIdChanges([legacy, row(NEW, FOLDER)]).length === 0)
check("two live git projects at one folder (ambiguous): no pair", mig.pairIdChanges([legacy, live, row("aaaa1111", FOLDER, { vcs: "git" })]).length === 0)
check("trailing slash on the folder still pairs", mig.pairIdChanges([row(OLD, FOLDER + "/", { archived: true, vcs: "git" }), live]).length === 1)
check("unchanged id: nothing", mig.pairIdChanges([row(NEW, FOLDER, { archived: true, vcs: "git" }), live]).length === 0)
check("projectless legacy id (global): nothing", mig.pairIdChanges([row("global", FOLDER, { archived: true }), live]).length === 0)
check("parseProjectRows reads archived from time.archived", mig.parseProjectRows([{ id: OLD, canonical: FOLDER + "/", time: { archived: 5 } }])[0].archived === true && mig.parseProjectRows([{ id: OLD, canonical: FOLDER, time: {} }])[0].canonical === FOLDER)
check("parseProjectRows drops rows without id or canonical", mig.parseProjectRows([{ id: 1 }, null, "x"]).length === 0)

console.log("moves")
clean()
seed()
let result = run([legacy, live])
check("target absent: personal folder and grants file move", result.moved === 2 && existsSync(join(globalDir, "project", NEW, "apex.jsonc")) && !existsSync(join(globalDir, "project", OLD)))
check("grants file renamed to the new key, content kept", existsSync(grants.grantsFile(`project:${NEW}`, grantsBase)) && !existsSync(grants.grantsFile(`project:${OLD}`, grantsBase)) && readFileSync(grants.grantsFile(`project:${NEW}`, grantsBase), "utf8").includes('"project":"old"'))
check("moved content kept: apex.jsonc and skills folder", readFileSync(join(globalDir, "project", NEW, "apex.jsonc"), "utf8").includes("minSteps") && existsSync(join(globalDir, "project", NEW, "skills")))
check("the move is logged, one line per move", logs.filter((l) => l.includes("moved")).length === 2)

console.log("idempotent")
logs.length = 0
result = run([legacy, live])
check("second run moves nothing and does not fail", result.moved === 0 && result.failed === 0 && logs.length === 0)

console.log("target exists")
clean()
seed()
mkdirSync(join(globalDir, "project", NEW), { recursive: true })
writeFileSync(join(globalDir, "project", NEW, "apex.jsonc"), '{"newer":true}')
writeFileSync(grants.grantsFile(`project:${NEW}`, grantsBase), '{"newer":true}')
result = run([legacy, live])
check("existing target folder is not overwritten; old folder stays", readFileSync(join(globalDir, "project", NEW, "apex.jsonc"), "utf8") === '{"newer":true}' && existsSync(join(globalDir, "project", OLD, "apex.jsonc")))
check("existing grants target is not overwritten; old grants file stays", readFileSync(grants.grantsFile(`project:${NEW}`, grantsBase), "utf8") === '{"newer":true}' && existsSync(grants.grantsFile(`project:${OLD}`, grantsBase)))
check("nothing moved when both targets exist", result.moved === 0)

console.log("failing rename")
clean()
seed()
let thrown = false
try {
  result = mig.migrateProjectIds([legacy, live], {
    globalDir,
    grantsBase,
    rename: () => {
      throw new Error("EACCES test")
    },
    log,
  })
} catch {
  thrown = true
}
check("a failing rename does not throw, is counted and logged", !thrown && result.failed === 2 && result.moved === 0 && logs.some((l) => l.startsWith("warn") && l.includes("EACCES")))
check("the old files stay after a failed rename", existsSync(join(globalDir, "project", OLD, "apex.jsonc")) && existsSync(grants.grantsFile(`project:${OLD}`, grantsBase)))

console.log("no-ops")
clean()
seed()
logs.length = 0
result = run([row(NEW, FOLDER, { vcs: "git" })])
check("no archived project: nothing happens", result.changes === 0 && result.moved === 0 && existsSync(join(globalDir, "project", OLD, "apex.jsonc")))
result = run([])
check("empty list: nothing happens", result.moved === 0)
const planNoFiles = mig.planMigration([{ from: OLD, to: NEW, canonical: FOLDER }], { globalDir, grantsBase, exists: () => false })
check("no source files: no steps", planNoFiles.length === 0)
const planNonGit = mig.planMigration(mig.pairIdChanges([legacy, row(NEW, "/elsewhere")]), { globalDir, grantsBase, exists })
check("non-git pairing plans nothing", planNonGit.length === 0)

console.log("server run")
{
  // The live path (runProjectIdMigration) against a fake server: the endpoint and password are injected, the folders are temp.
  const { resolveServerEndpoint } = await import(`${APEX}/core/server-endpoint.ts`)
  const endpoint = resolveServerEndpoint({ directory: FOLDER, argv: ["opencode", "serve", "--port", "4096"], pid: 1, stateDir: join(root, "no-service") })
  const sent: Array<{ url: string; authorization: string | null }> = []
  const answering = (async (input: string | URL | Request, init?: RequestInit) => {
    sent.push({ url: String(input), authorization: new Headers(init?.headers).get("authorization") })
    return new Response(JSON.stringify([{ id: OLD, canonical: FOLDER, vcs: "git", time: { archived: 1 } }, { id: NEW, canonical: FOLDER, vcs: "git", time: {} }]), { status: 200, headers: { "content-type": "application/json" } })
  }) as unknown as typeof fetch
  const unreachable = (async () => {
    throw new TypeError("fetch failed")
  }) as unknown as typeof fetch
  const deps = (env: Record<string, string>, fetchImpl: typeof fetch) => ({ endpoint, env, fetch: fetchImpl, globalDir, grantsBase })

  clean()
  seed()
  await mig.runProjectIdMigration(FOLDER, deps({ OPENCODE_SERVER_PASSWORD: "pw-canary" }, answering))
  const basic = `Basic ${Buffer.from("opencode:pw-canary").toString("base64")}`
  check("with a password: the project list is asked with the Basic header, and the migration runs", sent.length === 1 && sent[0]?.url === "http://127.0.0.1:4096/api/project?archived=true" && sent[0]?.authorization === basic && existsSync(join(globalDir, "project", NEW, "apex.jsonc")))

  clean()
  seed()
  sent.length = 0
  await mig.runProjectIdMigration(FOLDER, deps({}, answering))
  check("without a password: no Authorization header, and the migration still runs", sent.length === 1 && sent[0]?.authorization === null && existsSync(join(globalDir, "project", NEW, "apex.jsonc")) && !existsSync(join(globalDir, "project", OLD)))

  clean()
  seed()
  let rejected = false
  try {
    await mig.runProjectIdMigration(FOLDER, deps({}, unreachable))
  } catch {
    rejected = true
  }
  check("server unreachable: no throw, nothing moved", !rejected && existsSync(join(globalDir, "project", OLD, "apex.jsonc")) && !existsSync(join(globalDir, "project", NEW)))
}

clean()
rmSync(root, { recursive: true, force: true })
console.log(`\n${passed} ok, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)