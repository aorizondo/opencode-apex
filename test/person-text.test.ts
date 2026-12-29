/**
 * Every text the server writes for a person has English and Spanish (core/text/*-text.ts), and none is written loose in the code:
 * the scan reads the places a person's text goes through. Text for a model stays in the code, in English.
 */
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"

const root = join(import.meta.dir, "..")
let failed = 0
const check = (name: string, ok: boolean, detail?: unknown) => {
  if (ok) console.log(`  ✓ ${name}`)
  else {
    failed++
    console.log(`  ✗ ${name}${detail === undefined ? "" : ` ${JSON.stringify(detail).slice(0, 1500)}`}`)
  }
}
const holes = (text: string): string[] => [...new Set(text.match(/\{\w+\}/g) ?? [])].sort()

const tables = readdirSync(join(root, "core", "text")).filter((name) => name.endsWith("-text.ts")).sort()
const sources = [...readdirSync(root).filter((name) => name.endsWith(".ts")), ...readdirSync(join(root, "core")).filter((name) => name.endsWith(".ts")).map((name) => `core/${name}`)]
const code = new Map(sources.map((name) => [name, readFileSync(join(root, name), "utf8")]))
const everything = [...code.values(), ...readdirSync(join(root, "core", "voice")).map((name) => readFileSync(join(root, "core", "voice", name), "utf8"))].join("\n")

/** Some two words in a row of the phrase are in the code (it may be built from pieces there); a phrase of one word, as it is. */
const written = (text: string): boolean => {
  const pairs = text.split(/\{\w+\}| · /).flatMap((part) => [...part.matchAll(/(?=(\S+ \S+))/g)].map((match) => match[1]!).filter((pair) => pair.length >= 9))
  return pairs.length > 0 ? pairs.some((pair) => everything.includes(pair)) : text.split(/\{\w+\}| · /).every((part) => everything.includes(part.trim()))
}

console.log("## catalogues")
check("the folder is read", tables.length >= 12, tables)
for (const file of tables) {
  const table = (await import(join(root, "core", "text", file))) as Record<string, Record<string, string>>
  const { EN, ES } = table as { EN: Record<string, string>; ES: Record<string, string> }
  const keys = Object.keys(EN)
  check(`${file}: same keys`, JSON.stringify(keys.slice().sort()) === JSON.stringify(Object.keys(ES).sort()), { onlyEn: keys.filter((key) => !(key in ES)), onlyEs: Object.keys(ES).filter((key) => !(key in EN)) })
  check(`${file}: nothing empty, same placeholders`, keys.every((key) => EN[key]!.trim() !== "" && ES[key]?.trim() !== "" && JSON.stringify(holes(EN[key]!)) === JSON.stringify(holes(ES[key] ?? ""))), keys.filter((key) => JSON.stringify(holes(EN[key]!)) !== JSON.stringify(holes(ES[key] ?? ""))))
  check(`${file}: Spanish is Spanish`, keys.filter((key) => /[a-z]{4,} [a-z]{3,} [a-z]{2,}/.test(EN[key]!)).every((key) => EN[key] !== ES[key]), keys.filter((key) => /[a-z]{4,} [a-z]{3,} [a-z]{2,}/.test(EN[key]!) && EN[key] === ES[key]))
  // Phrases another part writes in English (log, state file) and the person reads translated: they must still be written like that.
  for (const [name, phrases] of Object.entries(table)) {
    if (name === "EN" || name === "ES") continue
    const gone = Object.keys(phrases).filter((text) => !written(text))
    check(`${file} ${name}: each phrase is still written somewhere`, gone.length === 0, gone)
    check(`${file} ${name}: only known placeholders`, Object.entries(phrases).every(([en, es]) => holes(es).every((hole) => holes(en).includes(hole))))
  }
}

console.log("## fixed phrases of the config loader")
{
  const { PHRASES_ES } = await import("../core/text/config-text")
  const { RISKY_REPOSITORY_PATHS } = await import("../core/project-config")
  const { phrase, speakIn } = await import("../core/speaking")
  const labels = [...code.get("core/config.ts")!.matchAll(/\blabel: "([^"]+)"/g)].map((match) => match[1]!)
  const reasons = [...code.get("core/config.ts")!.matchAll(/\breason: (["'])(.+?)\1 ?\}/g)].map((match) => match[2]!)
  const missing = [...labels, ...reasons, ...RISKY_REPOSITORY_PATHS.map((item) => item.why)].filter((text) => !(text in PHRASES_ES))
  check("every layer, reason and warning has its Spanish", labels.length >= 5 && reasons.length >= 2 && missing.length === 0, missing)
  check("a reason with a cause inside", speakIn("es", () => phrase(PHRASES_ES, "the configuration was invalid (x: y); personal project file ignored")) === "la configuración no era válida (x: y); se ignora: archivo personal del proyecto")
}

console.log("## commands")
{
  const { EN } = await import("../core/text/commands-text")
  // Blocks that register a command: up to its `execute`.
  const loose: string[] = []
  const used = new Set<string>()
  for (const [file, text] of code) {
    for (const match of text.matchAll(/command\s*\.transform\(/g)) {
      const block = text.slice(match.index, text.indexOf("execute", match.index))
      if (!/description: commandText\(ctx, /.test(block)) loose.push(file)
    }
    for (const match of text.matchAll(/commandText\(ctx, "([a-z-]+)"\)/g)) used.add(match[1]!)
    for (const match of text.matchAll(/\brun\("((?:learn|apex)-[a-z-]+)"/g)) used.add(match[1]!)
  }
  check("every command takes its description from the catalogue", loose.length === 0, loose)
  check("the catalogue has those commands and no other", JSON.stringify([...used].sort()) === JSON.stringify(Object.keys(EN).sort()), { used: [...used].filter((name) => !(name in EN)), extra: Object.keys(EN).filter((name) => !used.has(name)) })
}

console.log("## no loose sentence")
{
  /** Words in a literal once its `${…}` are out. */
  const sentence = (literal: string): boolean => /[A-Za-zÀ-ÿ]{3,}\W* \W*[A-Za-zÀ-ÿ]{2,}/.test(literal.replace(/\$\{[^}]*\}/g, " "))
  const LITERAL = String.raw`(["'\`])((?:\\.|(?!\1).)*)\1`
  const hits: string[] = []
  const look = (file: string, text: string, pattern: RegExp): void => {
    for (const match of text.matchAll(pattern)) if (sentence(match[2] ?? "")) hits.push(`${file}: ${match[2]}`)
  }
  /** Files that build forms or approvals; tool names and schemas (for the model) live in the others. */
  const FORMS = ["core/advisor-forms.ts", "core/call-shortcut-command.ts", "core/cred-ui.ts", "core/embed-consent.ts", "core/project-trust.ts", "core/tour-config-form.ts", "core/ui-forms.ts"]
  for (const [file, source] of code) {
    const text = source.split("\n").filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line)).join("\n")
    look(file, text, new RegExp(String.raw`sayHidden\([^"'\`\n]*` + LITERAL, "g"))
    look(file, text, new RegExp(String.raw`\bperson: ` + LITERAL, "g"))
    look(file, text, new RegExp(String.raw`\blabel: ` + LITERAL + String.raw`(?=[^\n]*\bid: )`, "g"))
    if (FORMS.includes(file)) look(file, text, new RegExp(String.raw`\b(?:title|label|description|placeholder): ` + LITERAL, "g"))
  }
  check("replies, notices, forms and approvals", hits.length === 0, hits)
  const makers = [...code].filter(([, text]) => /: FormDraft\b/.test(text)).map(([file]) => file)
  const unknown = makers.filter((file) => !FORMS.includes(file) && file !== "core/ui-server.ts")
  check("every file that writes a form is in the scan", unknown.length === 0, unknown)

  // A reply starts with its tag. Outside the catalogues only what a model or the log reads may be written so: one line for each file, with who reads it.
  const MODEL: Record<string, string> = {
    "advisor.ts": "the notes between sessions and the message of a permission, which the agent gets too",
    "browser.ts": "log",
    "index.ts": "log",
    "learn.ts": "daily and nightly passes (log), and the approved lesson handed to the session",
    "tour.ts": "the answer of apex_tour_config",
    "ui.ts": "the answer of apex_tour_config",
    "core/advisor-forms.ts": "`model:` of each notice",
    "core/tour-config-form.ts": "`model:` of the notice",
    "core/memory-track.ts": "notes to the agent",
    "core/metrics-proposals.ts": "advice to the orchestrator",
    "core/metrics-stats.ts": "apex_swarm_advice",
    "core/model-promotions.ts": "note to the orchestrator",
    "core/open-work.ts": "note after a compaction",
    "core/plan-check-flow.ts": "note to the agent",
    "core/plan-env.ts": "note to the agent",
    "core/plan-text.ts": "the block repeated to the agent",
    "core/plan-tracking.ts": "notes to the agent",
    "core/plan-tree.ts": "answer of a delegation",
    "core/proposal-apply.ts": "quiet note of the workbench",
    "core/tour-script.ts": "the script of the tour",
    "core/tour-state.ts": "log",
    "core/wiki-recall.ts": "recalled notes",
    "core/memory-move-text.ts": "a catalogue with both languages",
  }
  const tagged = [...code].filter(([, text]) => /^(?!\s*(?:\/\/|\*|\/\*)).*["'`]\[apex ?· ?[a-z]/m.test(text)).map(([file]) => file)
  check("no reply is tagged outside the catalogues", tagged.every((file) => file in MODEL), tagged.filter((file) => !(file in MODEL)))
  // In the files that have both, the person's half must not come back as a literal.
  const back = [...code].filter(([file, text]) => file !== "core/memory-move-text.ts" && /\b(?:const )?(?:text|reply) = ["'`]\[apex · (?!learn approved)/.test(text)).map(([file]) => file)
  check("no command answers with a literal", back.length === 0, back)
}

console.log(failed ? `\n${failed} failed` : "\nall ok")
if (failed) process.exit(1)
