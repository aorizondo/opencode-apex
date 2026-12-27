/**
 * 2.4.42: the call's butler is the butler (mayordomo in Spanish) everywhere a person or a model reads. The old names ("brain",
 * "super-orchestrator" and their Spanish forms) stay only in the changelog entry that explains the rename, in the design history, and as the
 * old setting keys (`voice.call.brain.*`) that are still read. Run: bun test/voice-names.test.ts
 */
import { readdirSync, readFileSync, statSync } from "node:fs"
import { join } from "node:path"

let pass = 0
let fail = 0
const check = (name: string, ok: boolean, extra?: unknown) => {
  if (ok) pass++
  else {
    fail++
    console.log(`  ✗ ${name}`, extra ?? "")
  }
}

const root = join(import.meta.dir, "..")
const OLD = /brain|cerebro|super-?orchestrator|super-?orquestador/i
/** What may still say it: the old keys, and the lines that say they are the old names. */
const allowed = (line: string): boolean => /voice\.call\.brain|\bbrain:|\.brain\b|brain\.(enabled|model)|Old name|Old:|Nombre antiguo|Antiguo:|old keys|Old keys|old names|Old names/.test(line)

const files: string[] = []
const walk = (dir: string): void => {
  for (const name of readdirSync(join(root, dir))) {
    const path = join(dir, name)
    if (statSync(join(root, path)).isDirectory()) {
      if (!["node_modules", ".git", "dist", "design", "images", "research", "fixtures"].includes(name)) walk(path)
    } else if (/\.(md|ts|json)$/.test(name)) files.push(path)
  }
}
for (const dir of ["docs", "core", "daemon", "gui", "skills", "bin", "mcp"]) walk(dir)
files.push("README.md", "README.es.md", "guard.ts", "memory.ts", "advisor.ts", "index.ts", "ui.ts")

const hits: string[] = []
for (const file of files) {
  // config.ts implements the old keys; CHANGELOG.md keeps its history and explains the rename.
  if (file === "core/config.ts" || file === "CHANGELOG.md") continue
  readFileSync(join(root, file), "utf8")
    .split("\n")
    .forEach((line, n) => {
      if (OLD.test(line) && !allowed(line)) hits.push(`${file}:${n + 1}: ${line.trim().slice(0, 100)}`)
    })
}
check("no old name in the docs, the settings texts, the prompts or the code comments", hits.length === 0, hits)
const changelog = readFileSync(join(root, "CHANGELOG.md"), "utf8")
const section = changelog.slice(changelog.indexOf("## [2.4.42]"), changelog.indexOf("## [2.4.41]"))
check("the 2.4.42 entry explains the rename and the equivalence of the keys", /butler/i.test(section) && /mayordomo/.test(section) && /voice\.call\.brain\.enabled/.test(section) && /voice\.call\.butler\.model/.test(section) && /voice\.call\.mode/.test(section))
check("the old entries of the changelog are not rewritten", /brain/i.test(changelog.slice(changelog.indexOf("## [2.4.41]"))))

console.log(`\n${pass} ✓ · ${fail} ✗`)
process.exit(fail === 0 ? 0 : 1)
