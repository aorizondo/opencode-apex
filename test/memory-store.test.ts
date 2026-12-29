/** memory.store "opencode": layout paths, config override, migration by copy with dry run, conflicts and undo, skills mark. */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const M = await import(`${APEX}/core/memory-store.ts`)
const I = await import(`${APEX}/memory-import.ts`)
const LS = await import(`${APEX}/core/learn-store.ts`)

let failed = 0
const check = (name: string, ok: boolean, detail = "") => {
  if (ok) console.log(`  ✓ ${name}`)
  else {
    failed++
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ""}`)
  }
}
const root = mkdtempSync(join(tmpdir(), "apex-store-"))
const put = (p: string, t: string) => {
  mkdirSync(join(p, ".."), { recursive: true })
  writeFileSync(p, t)
}
try {
  console.log("\n## Layout")
  const s = M.opencodeStore({ XDG_DATA_HOME: "/d", XDG_CONFIG_HOME: "/c" }, "/h")
  check("data and config paths as OpenCode derives them", s.filesDir === "/d/opencode/files" && s.memoryDir === "/d/opencode/files/memory" && s.docsDir === "/d/opencode/files/docs" && s.scriptsDir === "/d/opencode/files/scripts" && s.skillsDir === "/c/opencode/skills")
  check("defaults under home", M.opencodeStore({}, "/h").memoryDir === "/h/.local/share/opencode/files/memory" && M.opencodeStore({ OPENCODE_CONFIG_DIR: "/x" }, "/h").skillsDir === "/x/skills")
  const real = M.opencodeStore({ XDG_DATA_HOME: join(root, "data"), XDG_CONFIG_HOME: join(root, "cfg") }, root)
  M.ensureOpencodeStore(real)
  check("home_memory folders prepared", ["memory", "memory/projects", "docs", "scripts"].every((d) => existsSync(join(real.filesDir, d))) && existsSync(real.skillsDir))
  const applied = M.applyMemoryStore({ memory: { store: "opencode" }, advisor: { learn: { wiki: { dir: "/elsewhere", apply: false } } } }, real)
  check("config: wiki dir becomes memory/", applied.config.advisor.learn.wiki.dir === real.memoryDir && applied.config.advisor.learn.wiki.apply === false && applied.store === real)
  const same = { memory: { store: "apex" } }
  check("apex store leaves the config alone", M.applyMemoryStore(same, real).config === same)

  console.log("\n## Migration")
  const apexWiki = join(root, "apex-wiki")
  const apexSkills = join(root, "apex-skills")
  put(join(apexWiki, "entities", "User.md"), "# User\n\n## facts\n- likes tea ⟨src:user⟩\n")
  put(join(apexWiki, "entities", "Ana.md"), "# Ana\n\n## facts\n- from apex\n")
  put(join(apexWiki, "log", "2026-12.md"), "# Log 2026-12\n\n## 2026-12-01 10:00 · t\nbody\n")
  put(join(apexWiki, "orders.json"), "[]\n")
  put(join(apexSkills, "learned-deploy", "SKILL.md"), "---\nname: learned-deploy\ndescription: d\nlearned: true\n---\nsteps\n")
  put(join(real.memoryDir, "entities", "Ana.md"), "# Ana\n\n## facts\n- from home_memory\n")
  const stateDir = join(root, "state")
  const opts = { homeStore: real, apexWikiDir: apexWiki, apexSkillsDir: apexSkills, stateDir, wikiDir: apexWiki, claude: { enabled: false, intervalMinutes: 60 } }
  const dry = I.runStoreCommand(opts, "migrate opencode --dry-run")
  check("dry run reports, writes nothing", dry.includes("dry run") && !existsSync(join(real.memoryDir, "entities", "User.md")) && !existsSync(join(stateDir, "store-migration.json")), dry)
  const out = I.runStoreCommand(opts, "migrate opencode")
  check("copied into memory/ and skills/", readFileSync(join(real.memoryDir, "entities", "User.md"), "utf8").includes("likes tea") && existsSync(join(real.memoryDir, "log", "2026-12.md")) && existsSync(join(real.memoryDir, "orders.json")) && existsSync(join(real.skillsDir, "learned-deploy", "SKILL.md")), out)
  check("conflict keeps both", readFileSync(join(real.memoryDir, "entities", "Ana.md"), "utf8").includes("home_memory") && readFileSync(join(real.memoryDir, "entities", "Ana.from-apex.md"), "utf8").includes("from apex"))
  check("source untouched", existsSync(join(apexWiki, "entities", "User.md")) && existsSync(join(apexSkills, "learned-deploy", "SKILL.md")) && readFileSync(join(apexWiki, "entities", "Ana.md"), "utf8").includes("from apex"))
  const again = I.runStoreCommand(opts, "migrate opencode")
  check("second run copies nothing", again.includes("files copied: 0,"), again)
  writeFileSync(join(real.memoryDir, "entities", "User.md"), "# User\n\n## facts\n- likes tea ⟨src:user⟩\n- edited after the copy\n")
  const undo = I.runStoreCommand(opts, "undo")
  check("undo removes untouched copies only", undo.includes("edited since the copy and left alone: 1") && !existsSync(join(real.memoryDir, "log", "2026-12.md")) && !existsSync(join(real.memoryDir, "entities", "Ana.from-apex.md")) && !existsSync(join(real.skillsDir, "learned-deploy", "SKILL.md")) && existsSync(join(real.memoryDir, "entities", "User.md")), undo)
  check("undo never touches what was there before", readFileSync(join(real.memoryDir, "entities", "Ana.md"), "utf8").includes("home_memory"))
  check("undo twice", I.runStoreCommand(opts, "undo").includes("nothing to undo"))
  const back = I.runStoreCommand(opts, "migrate apex")
  check("back to apex is a copy too (conflict kept beside)", back.includes("copied") && readFileSync(join(apexWiki, "entities", "Ana.md"), "utf8").includes("from apex") && existsSync(join(apexWiki, "entities", "Ana.from-opencode.md")), back)
  check("usage", I.runStoreCommand(opts, "migrate nowhere").includes("usage") && I.runStoreCommand(opts, "migrate opencode --force").includes("usage"))

  I.runStoreCommand(opts, "migrate opencode")
  put(join(apexWiki, "entities", "Later.md"), "# Later\n\n## facts\n- added after the first copy\n")
  I.runStoreCommand(opts, "migrate opencode")
  I.runStoreCommand(opts, "undo")
  check("undo covers both copies in the same direction", !existsSync(join(real.memoryDir, "entities", "Later.md")) && !existsSync(join(real.memoryDir, "log", "2026-12.md")))

  console.log("\n## Skills in OpenCode's folder")
  const w = LS.writeLearnedSkill(join(root, "learn"), { proposalID: "p1", id: "learned-x", description: "Do x", body: "steps" }, 1, real.skillsDir, true)
  const text = readFileSync(w.path, "utf8")
  check("written where home_memory writes its own, marked", w.path === join(real.skillsDir, "learned-x", "SKILL.md") && text.includes("apex: learned") && text.includes("learned: true"))
  const plain = LS.writeLearnedSkill(join(root, "learn"), { proposalID: "p2", id: "learned-y", description: "Do y", body: "steps" }, 2)
  check("default store unchanged (no mark)", !readFileSync(plain.path, "utf8").includes("apex: learned"))
  const rb = LS.rollbackSkill(join(root, "learn"), "learned-x", 3)
  check("rollback finds it through the ledger path", rb.ok && !existsSync(w.path), rb.message)
} finally {
  rmSync(root, { recursive: true, force: true })
}
if (failed) process.exit(1)
console.log("\nall passed")
