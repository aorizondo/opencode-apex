// No visible sentence is written inside gui/ or client/ screens: every one comes from a catalogue (`*-text.ts`) that has English and Spanish.
// The scan looks for string literals that read as words in the places that draw text: ui.text/button/badge, title/label/text/help/
// description/placeholder properties, toasts, and JSX text in the terminal screens. Add a line to ALLOWED only for text that is not
// meant to be translated (a product or protocol name, a file name, a keyboard key), with the reason.
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"

const root = join(import.meta.dir, "..")
let failed = 0
const check = (name: string, ok: boolean, detail?: unknown) => {
  if (ok) console.log(`  ✓ ${name}`)
  else {
    failed++
    console.log(`  ✗ ${name}${detail ? ` ${JSON.stringify(detail)}` : ""}`)
  }
}

/** Literals that are not sentences to translate. */
const ALLOWED = new Set<string>(["apex", "Auto", "ES", "EN", "JSON", "kdbx", "KeePass", "OpenCode", "Gantt", "OPENCODE_CONFIG", "deprecated opencode-apex.jsonc"])

// call-helper-source.ts is generated code (the call helper), not screen text. settings-layout.ts: the English fallback titles of the group ids; the page reads them through groupTitle(id, locale) in settings-text.ts.
const SKIP = /(-text\.ts|i18n\.ts|-types\.ts|plugin\.toml|settings-layout\.ts|call-helper-source\.ts)$/
const VISIBLE_CALL = /\b(?:ui\.(?:text|button|badge)|Toast\.\w+|\.Announce)\(\s*(["'`])((?:\\.|(?!\1).)*)\1/g
const VISIBLE_PROP = /\b(?:title|label|text|help|description|placeholder|tooltip)\s*:\s*(["'`])((?:\\.|(?!\1).)*)\1/g
const JSX_TEXT = /<text\b[^>]*>\s*([A-Z][A-Za-z ,.'’:;!?-]{3,}[a-z.!?])\s*<\/text>/g

const words = (value: string): boolean => /[A-Za-z]{3,}/.test(value.replace(/\$\{[^}]*\}/g, "").replace(/\{[^}]*\}/g, ""))

function scan(dir: string, exts: RegExp): { file: string; text: string }[] {
  const hits: { file: string; text: string }[] = []
  for (const name of readdirSync(join(root, dir))) {
    if (!exts.test(name) || SKIP.test(name)) continue
    const source = readFileSync(join(root, dir, name), "utf8")
    const lines = source.split("\n")
    const code = lines.filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line)).join("\n")
    for (const pattern of [VISIBLE_CALL, VISIBLE_PROP]) {
      for (const match of code.matchAll(pattern)) {
        const text = match[2] ?? ""
        if (ALLOWED.has(text) || !words(text) || text.startsWith("${")) continue
        // A template that is only a variable or an identifier-like token is not a sentence.
        if (/^[a-z][A-Za-z0-9_.:-]*$/.test(text)) continue
        hits.push({ file: `${dir}/${name}`, text })
      }
    }
    if (dir === "client") for (const match of code.matchAll(JSX_TEXT)) hits.push({ file: `${dir}/${name}`, text: match[1] ?? "" })
  }
  return hits
}

console.log("## gui/: no sentence outside a catalogue")
const gui = scan("gui", /\.ts$/)
check("gui/ has no hardcoded visible text", gui.length === 0, gui.slice(0, 12))

console.log("## client/: no sentence outside a catalogue")
const client = scan("client", /\.tsx?$/)
check("client/ has no hardcoded visible text", client.length === 0, client.slice(0, 12))

console.log(failed ? `\n${failed} failed` : "\nall ok")
if (failed) process.exit(1)
