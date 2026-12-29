/**
 * Packaged skills, their references and the tour script name only what exists (2.4.29). A skill teaches an agent by
 * naming tools, commands, config keys and other skills: one name that does not exist, or that is retired, sends the
 * agent down a path that fails. The truth comes from the code, not from a copied list:
 *   - tools: the names the sources register (`name: "apex_…"` and the `…_TOOL = "apex_…"` constants);
 *   - deprecated tools: DEPRECATED_TOOLS (core/deprecation.ts); retired keys: RETIRED_CONFIG_KEYS (core/config.ts);
 *   - config keys: the zod schema through settingsSchemaEntries; RPC methods: APEX_RPC_DEFINITION;
 *   - commands: the names the sources register; skills: the folders of skills/.
 * Retired or deprecated names may appear only under a heading that says "retired" or "deprecated".
 * What it cannot see: a name that exists but is the wrong one for the job, a tool named without its `apex_` prefix,
 * a key written without a backtick or whose first segment is no apex section, a flag or field of OpenCode itself, and
 * what a command or tool does. Also checks size (about 7 KB), frontmatter and that every reference file is linked.
 * Run: bun test/skills-names.test.ts
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { join } from "node:path"

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const { RETIRED_CONFIG_KEYS } = await import(`${APEX}/core/config.ts`)
const { DEPRECATED_TOOLS, REMOVED_TOOLS } = await import(`${APEX}/core/deprecation.ts`)
const { settingsSchemaEntries } = await import(`${APEX}/core/settings-schema.ts`)
const { APEX_RPC_DEFINITION } = await import(`${APEX}/core/rpc.ts`)
const { loadPackagedSkills, parseSkillFile } = await import(`${APEX}/core/skills.ts`)
const { tourScript, TOUR_STEPS } = await import(`${APEX}/core/tour-script.ts`)
const { tourStep } = await import(`${APEX}/core/tour-state.ts`)

let passed = 0
let failed = 0
const check = (name: string, ok: boolean, detail: unknown = "") => {
  if (ok) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.log(`  ✗ ${name} ${detail === "" ? "" : JSON.stringify(detail)}`)
  }
}

// --- Sources of truth ------------------------------------------------------------------------------------------

const sourceFiles: string[] = []
const walk = (dir: string) => {
  for (const name of readdirSync(dir)) {
    if (["node_modules", "test", "dist", ".git", "docs", "skills", "scripts"].includes(name)) continue
    const path = join(dir, name)
    if (statSync(path).isDirectory()) walk(path)
    else if (/\.tsx?$/.test(name)) sourceFiles.push(path)
  }
}
walk(APEX)
const sources = sourceFiles.map((file) => readFileSync(file, "utf8")).join("\n")
const collect = (pattern: RegExp) => new Set([...sources.matchAll(pattern)].map((match) => match[1]!))

/** Tools: `name: "apex_x"` in a registration, or a constant such as `HINT_TOOL = "apex_x"`. */
const TOOLS = collect(/(?:\bname:\s*|\b[A-Z_]*TOOL(?:_NAME)?\s*=\s*)"(apex_[a-z_]+)"/g)
/** Commands: registered with `name: "…"` or `run("…"`; the ones apex names all start with one of these words. */
const COMMANDS = collect(/(?:\bname:\s*|\brun\()"((?:apex|advisor|learn|memory)-[a-z0-9-]+)"/g)
/** OpenCode's own, which the skills may name (packages/cli/src/commands/commands.ts, built-in skill `opencode`). */
const OPENCODE_COMMANDS = new Set(["reload"])
/** OpenCode's built-in skill (packages/core/src/plugin/skill/opencode.md). */
const OPENCODE_SKILLS = new Set(["opencode"])
const SKILLS = new Set([...(readdirSync(join(APEX, "skills"), { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name)), ...OPENCODE_SKILLS])
const SETTINGS: string[] = settingsSchemaEntries().map((entry: { path: string }) => entry.path)
const SECTIONS = new Set(SETTINGS.map((path) => path.split(".")[0]!))
const RPC = new Set(Object.keys(APEX_RPC_DEFINITION.methods))
/** Retired or deprecated names that are neither a key path nor a tool: the old settings file and two event keys. */
const RETIRED_PLAIN = ["opencode-apex.jsonc", "promptTemplate", "deliverAs"]
const RETIRED_WORDS: string[] = [...RETIRED_CONFIG_KEYS, ...DEPRECATED_TOOLS, ...REMOVED_TOOLS]

// --- The checker -----------------------------------------------------------------------------------------------

/** Parts of a markdown text: [heading, body] pairs; a part is "retired" when its heading or a parent's says so. */
function sections(text: string): { retired: boolean; body: string }[] {
  const out: { retired: boolean; body: string }[] = []
  const stack: { level: number; retired: boolean }[] = []
  let current = { retired: false, lines: [] as string[] }
  const flush = () => out.push({ retired: current.retired, body: current.lines.join("\n") })
  let fenced = false
  for (const line of text.split("\n")) {
    if (/^```/.test(line)) fenced = !fenced
    const heading = fenced ? null : /^(#{1,6})\s+(.*)$/.exec(line)
    if (heading) {
      flush()
      const level = heading[1]!.length
      while (stack.length > 0 && stack[stack.length - 1]!.level >= level) stack.pop()
      stack.push({ level, retired: /retired|deprecated/i.test(heading[2]!) })
      current = { retired: stack.some((entry) => entry.retired), lines: [] }
    } else current.lines.push(line)
  }
  flush()
  return out
}

const isRetired = (token: string) => RETIRED_WORDS.some((word) => token === word || token.startsWith(`${word}.`) || token.startsWith(`${word}_`))

/** Every problem in one text. `baseDir` resolves `references/…`; `apexKeys` is false for texts about OpenCode's own config. */
export function problems(text: string, baseDir: string | null, apexKeys = true): string[] {
  const found: string[] = []
  for (const part of sections(text)) {
    const body = part.body
    const retiredHere = part.retired
    for (const match of body.matchAll(/\bapex_[a-z][a-z_]*\*?/g)) {
      const token = match[0]
      const prefix = token.endsWith("*") ? token.slice(0, -1) : null
      if (prefix === null && (REMOVED_TOOLS as readonly string[]).includes(token)) {
        if (!retiredHere) found.push(`tool ${token} was removed: name it only under a "retired" heading`)
      } else if (prefix !== null ? ![...TOOLS].some((name) => name.startsWith(prefix)) : !TOOLS.has(token)) found.push(`tool ${token} is not registered`)
      else if (prefix === null && (DEPRECATED_TOOLS as readonly string[]).includes(token) && !retiredHere) found.push(`tool ${token} is deprecated: name it only under a "retired" heading`)
    }
    for (const match of body.matchAll(/`\/([a-z][a-z0-9-]*)(?=[ `])/g)) {
      const name = match[1]!
      if (!COMMANDS.has(name) && !OPENCODE_COMMANDS.has(name)) found.push(`command /${name} does not exist`)
    }
    for (const match of body.matchAll(/\bskills? `([a-z][a-z0-9-]*)`/g)) {
      if (!SKILLS.has(match[1]!)) found.push(`skill ${match[1]} does not exist`)
    }
    if (apexKeys) {
      for (const match of body.matchAll(/`([a-z][A-Za-z]*(?:\.[A-Za-z][\w-]*|\.<[a-z]+>|\.\*)+)(?=[`:\s=,.)])/g)) {
        const whole = match[1]!.split(".")
        if (!SECTIONS.has(whole[0]!)) continue
        const cut = whole.findIndex((segment) => /[<*]/.test(segment))
        const key = (cut < 0 ? whole : whole.slice(0, cut)).join(".")
        if (RPC.has(key)) continue
        if (isRetired(key)) {
          if (!retiredHere) found.push(`config key ${key} is retired or deprecated: name it only under a "retired" heading`)
        } else if (!SETTINGS.some((setting) => setting === key || setting.startsWith(`${key}.`))) found.push(`config key ${key} is not in the settings schema`)
      }
    }
    for (const word of RETIRED_PLAIN) {
      if (!retiredHere && body.includes(word)) found.push(`${word} is retired or deprecated: name it only under a "retired" heading`)
    }
    for (const match of body.matchAll(/\b(docs\/(?:design\/)?[A-Za-z0-9_-]+\.md|references\/[\w-]+\.md|CHANGELOG\.md)/g)) {
      const file = match[1]!
      const where = file.startsWith("references/") ? (baseDir ? join(baseDir, file) : null) : join(APEX, file)
      if (where === null || !existsSync(where)) found.push(`file ${file} does not exist`)
    }
  }
  return [...new Set(found)]
}

// --- The packaged texts ----------------------------------------------------------------------------------------

console.log("\nPackaged skills")
const skillsDir = join(APEX, "skills")
const skills = loadPackagedSkills()
const expected = ["apex-automation", "apex-credentials", "apex-fanout", "apex-machines", "apex-setup", "apex-swarm-models", "opencode-config"]
check("the seven skills, and no others", JSON.stringify(skills.map((skill: { id: string }) => skill.id).sort()) === JSON.stringify(expected), skills.map((skill: { id: string }) => skill.id))

for (const skill of skills as { id: string; name: string; description?: string; content: string }[]) {
  const dir = join(skillsDir, skill.id)
  const raw = readFileSync(join(dir, "SKILL.md"), "utf8")
  const front = /^---\n([\s\S]*?)\n---\n/.exec(raw)?.[1] ?? ""
  check(`${skill.id}: frontmatter is plain \`key: value\` lines, name matches the folder`, front.split("\n").every((line) => /^[A-Za-z][\w-]*: .+$/.test(line)) && skill.name === skill.id, front)
  check(`${skill.id}: the description says when to use it`, (skill.description ?? "").length >= 80 && /use/i.test(skill.description ?? ""), skill.description)
  check(`${skill.id}: SKILL.md is about 7 KB at most (${Buffer.byteLength(raw)} bytes)`, Buffer.byteLength(raw) <= 7500)
  const bad = problems(skill.content, dir, skill.id !== "opencode-config")
  check(`${skill.id}: every name exists and none is retired`, bad.length === 0, bad)
  const refDir = join(dir, "references")
  const refs = existsSync(refDir) ? readdirSync(refDir).filter((name) => name.endsWith(".md")) : []
  for (const ref of refs) {
    check(`${skill.id}/references/${ref}: linked from SKILL.md`, skill.content.includes(`references/${ref}`))
    const refBad = problems(readFileSync(join(refDir, ref), "utf8"), dir, skill.id !== "opencode-config")
    check(`${skill.id}/references/${ref}: every name exists and none is retired`, refBad.length === 0, refBad)
  }
}

console.log("\nTour script")
{
  const modes = ["first-run", "update", "repeat"] as const
  const all = [...modes.flatMap((mode) => ["", ...TOUR_STEPS].map((step) => tourScript({ mode, step, version: "2.4.29" })))]
  check("the script renders for every mode and step", all.every((text) => text.startsWith("[apex · tour] apex 2.4.29")))
  const bad = [...new Set(all.flatMap((text) => problems(text, null)))]
  check("every name in the tour exists and none is retired", bad.length === 0, bad)
  check("the whole tour shows news only after an update, stats not on a first run",
    tourScript({ mode: "update", step: "", version: "2" }).includes("**news**") && !tourScript({ mode: "repeat", step: "", version: "2" }).includes("**news**") &&
    !tourScript({ mode: "first-run", step: "", version: "2" }).includes("**stats**"))
  check("a named step sends that step alone", !tourScript({ mode: "repeat", step: "swarm", version: "2" }).includes("**redact**"))
  check("`/apex-tour <step>` keeps working: the old names and every step reach their text",
    tourStep("novedades") === "news" && tourStep("cifras") === "stats" &&
    TOUR_STEPS.every((step: string) => tourScript({ mode: "repeat", step: tourStep(step), version: "2" }).includes(`**${step}**`)))
  check("an unknown step runs the whole tour", tourScript({ mode: "repeat", step: "nope", version: "2" }).includes("**swarm**"))
}

console.log("\nThe checker catches a bad name")
{
  const dir = join(skillsDir, "apex-automation")
  const flagged = (text: string, part: string, keys = true) => problems(text, dir, keys).some((problem) => problem.includes(part))
  check("a tool that is not registered", flagged("Call `apex_does_not_exist` now.", "apex_does_not_exist is not registered"))
  check("a glob that matches no tool", flagged("Use apex_nothing_*.", "apex_nothing_* is not registered"))
  check("a glob that matches tools", !flagged("Use apex_cred_* and apex_callback_create.", "not registered"))
  check("a removed tool", flagged("Use `apex_subscribe`.", "apex_subscribe was removed"))
  check("a deprecated tool", flagged("Use `apex_webhook`.", "apex_webhook is deprecated"))
  check("a deprecated tool under a retired heading", problems("# Retired\n\n`apex_subscribe` no longer works.", dir).length === 0)
  check("a retired heading ends with the next heading of its level", flagged("## Retired\n\nold\n\n## Next\n\n`apex_webhook`", "apex_webhook is deprecated"))
  check("a command that does not exist", flagged("Run `/apex-confg`.", "command /apex-confg does not exist"))
  check("the command the tour used to name wrongly", flagged("Run `/advisor stats`.", "command /advisor does not exist"))
  check("a real command and OpenCode's /reload", !flagged("Run `/apex-config`, then `/reload`.", "does not exist"))
  check("a skill that does not exist", flagged("Load skill `apex-callbacks`.", "skill apex-callbacks does not exist"))
  check("the built-in skill", !flagged("Load skill `opencode` first.", "does not exist"))
  check("a config key that is not in the schema", flagged("Set `swarm.fanout.maxPerDay`.", "config key swarm.fanout.maxPerDay is not in the settings schema"))
  check("a config key under a placeholder", !flagged("Set `agents.<id>.promptAppend` and `swarm.fanout.*`.", "config key"))
  check("a real key with a value", !flagged("Set `tour.demos.webhook: \"off\"`.", "config key"))
  check("a retired key", flagged("Set `voice.tts.engine`.", "voice.tts.engine is retired"))
  check("a retired key under a heading that says deprecated", problems("### Deprecated keys\n\n`voice.tts.engine`", dir).length === 0)
  check("the old settings file", flagged("Edit opencode-apex.jsonc.", "opencode-apex.jsonc is retired"))
  check("an RPC method that is not a key", !flagged("Call `events.ingest`.", "config key"))
  check("a missing reference and a missing doc", flagged("See references/nothing.md.", "references/nothing.md does not exist") && flagged("See docs/NOPE.md.", "docs/NOPE.md does not exist"))
  check("OpenCode's own keys are not read as apex keys", !flagged("Set `agents.build.system`.", "config key", false))
  check("the tour script would be caught the same way", problems(tourScript({ mode: "update", step: "news", version: "2" }) + "\n`apex_webhook`", null).some((problem) => problem.includes("apex_webhook")))
  check("a skill file is parsed as the loader does", parseSkillFile("x", "/p", "---\nname: x\ndescription: d\n---\nbody").description === "d")
  // 2.5: OpenCode 2.7.0 loads the person's skills before plugins, and `add` replaces a skill with the same id. Apex fills only free ids.
  const { registerSkills } = await import(`${APEX}/core/skills.ts`)
  const { Effect: Fx } = await import("effect")
  const added: string[] = []
  const taken = new Set(["opencode-config"])
  const editor = { get: (id: string) => (taken.has(id) ? { id } : undefined), add: (skill: { id: string }) => void added.push(skill.id) }
  const fakeCtx = { skill: { transform: (run: (e: typeof editor) => void) => Fx.sync(() => run(editor)) } }
  await Fx.runPromise(Fx.scoped(registerSkills(fakeCtx as never, { events: true })))
  check("a skill with the same id as the person's is not replaced", !added.includes("opencode-config") && added.includes("apex-setup"), added)
}

console.log(`\n${passed} ✓ · ${failed} ✗`)
if (failed > 0) process.exit(1)
