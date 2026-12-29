/**
 * Memory sync and private keys (2.4.42): no part of a private key may reach the repository, whatever its length, its place in the
 * file or its state (cut, without its end, repeated). In doubt the whole file stays and the person is told. Also: what was already in the
 * repository is not deleted from the other machines when the scanner starts to flag it. The keys are generated here, never written in the repo.
 */
import { execFileSync } from "node:child_process"
import { generateKeyPairSync, randomBytes } from "node:crypto"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"

const root = mkdtempSync(join(tmpdir(), "apex-sync-keys-"))
process.env.XDG_STATE_HOME = join(root, "xdg-state")
const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const C = await import(`${APEX}/core/memory-sync-cycle.ts`)
const { createRedactEngine } = await import(`${APEX}/core/redact.ts`)
const { compilePatterns, DEFAULT_BUNDLES } = await import(`${APEX}/core/patterns.ts`)

let failed = 0
const check = (name: string, ok: boolean, detail = "") => {
  if (ok) console.log(`  ✓ ${name}`)
  else {
    failed++
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ""}`)
  }
}
const git = (...a: string[]) => execFileSync("git", a, { cwd: root, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" } })
const engine = createRedactEngine({ patterns: compilePatterns([...DEFAULT_BUNDLES], []), allowlist: [], prefix: "[SECRET:", suffix: "]", key: randomBytes(32), mode: "strict" })
const scan = C.makeSecretScanner((text: string) => engine.redactText(text))

const rsa = (type: "pkcs1" | "pkcs8" = "pkcs1", bits = 2048): string => (generateKeyPairSync("rsa", { modulusLength: bits }).privateKey.export({ type, format: "pem" }) as string).trim()
const body = (pem: string): string[] => pem.split("\n").slice(1, -1)
/** Any line of the key's body in the text. */
const leaks = (text: string, pem: string): boolean => body(pem).some((l) => l.length > 12 && text.includes(l))

let n = 0
function world() {
  const base = join(root, `w${++n}`)
  mkdirSync(base, { recursive: true })
  const bare = join(base, "r.git")
  git("init", "--bare", "--quiet", "--initial-branch=main", bare)
  const alerts: string[] = []
  const mk = (name: string) => {
    const wiki = join(base, `${name}-wiki`)
    mkdirSync(join(wiki, "entities"), { recursive: true })
    mkdirSync(join(wiki, "log"), { recursive: true })
    return { name, wiki, docs: join(base, `${name}-docs`), state: join(base, `${name}-state`), config: { repo: `file://${bare}`, branch: "main", dir: "wiki", machine: name, intervalMinutes: 15 } }
  }
  const run = (m: ReturnType<typeof mk>, s = scan, docs = false) => C.runCycle(m.config, { wikiDir: m.wiki, stateDir: m.state, ...(docs ? { docsDir: m.docs } : {}) }, { log: () => {}, scan: s, alert: (t: string) => alerts.push(t), gitTimeoutMs: 30_000 }, { trigger: "command", force: false })
  /** Every version of every file ever pushed. */
  const everything = (): string => {
    try {
      return git(`--git-dir=${bare}`, "log", "-p", "--no-color", "main").replace(/^[+-]/gm, "")
    } catch {
      return ""
    }
  }
  const show = (rel: string): string | undefined => {
    try {
      return git(`--git-dir=${bare}`, "show", `main:wiki/${rel}`)
    } catch {
      return undefined
    }
  }
  return { mk, run, alerts, everything, show }
}

try {
  console.log("\n## A key in an entity page: the whole page stays (M3)")
  const pem = rsa()
  const cases: [string, string][] = [
    ["after an assignment", `# Srv\n\n## facts\n- fine\nX_PRIVATE_KEY="${pem}"\n`],
    ["plain", `# Srv\n\n## facts\n- fine\n${pem}\n`],
    ["pkcs8 in bullets", ""],
    ["without its END line (cut)", `# Srv\n\n## facts\n- fine\n${pem.split("\n").slice(0, 12).join("\n")}\n`],
    ["without its BEGIN line", `# Srv\n\n## facts\n- fine\n${pem.split("\n").slice(4).join("\n")}\n`],
    ["without either mark", `# Srv\n\n## facts\n- fine\n${pem.split("\n").slice(3, 9).join("\n")}\n`],
    ["the bare body on one line", `# Srv\n\n## facts\n- key ${body(pem).join("")}\n`],
    ["with an assignment and no END", `# Srv\n\n## facts\nX_PRIVATE_KEY="${pem.split("\n").slice(0, 12).join("\n")}\n`],
    ["on one line with escaped breaks", `# Srv\n\n## facts\n- key "${pem.replace(/\n/g, "\\n")}"\n`],
    ["Windows line ends", `# Srv\r\n\r\n## facts\r\n- fine\r\n${pem.replace(/\n/g, "\r\n")}\r\n`],
  ]
  for (const [name, given] of cases) {
    const key = name === "pkcs8 in bullets" ? rsa("pkcs8") : pem
    const text = given || `# Srv\n\n## facts\n${key.split("\n").map((l) => `- ${l}`).join("\n")}\n`
    const w = world()
    const a = w.mk("a")
    writeFileSync(join(a.wiki, "entities", "Srv.md"), text)
    writeFileSync(join(a.wiki, "entities", "Other.md"), "# Other\n\n## facts\n- travels\n")
    const r = await w.run(a)
    check(`${name}: nothing of the key in the repository, the page is held whole, the rest syncs`, r.status === "ok" && !leaks(w.everything(), key) && w.show("entities/Srv.md") === undefined && w.show("entities/Other.md") !== undefined, `${JSON.stringify(r)} ${w.show("entities/Srv.md")?.slice(0, 200)}`)
    check(`${name}: one notice, with the file and no value`, w.alerts.length === 1 && w.alerts[0]!.includes("entities/Srv.md") && !leaks(w.alerts[0]!, key), w.alerts.join("|"))
    check(`${name}: the local page is untouched`, readFileSync(join(a.wiki, "entities", "Srv.md"), "utf8") === text)
    await w.run(a)
    check(`${name}: no second notice`, w.alerts.length === 1)
  }

  console.log("\n## Two keys: the merge drops repeated lines, the second key must not lose its markers")
  {
    const other = rsa()
    const w = world()
    const a = w.mk("a")
    const b = w.mk("b")
    writeFileSync(join(b.wiki, "entities", "Srv.md"), "# Srv\n\n## facts\n- from b\n")
    await w.run(b)
    writeFileSync(join(a.wiki, "entities", "Srv.md"), `# Srv\n\n## facts\n- from a\n${pem}\n${other}\n`)
    await w.run(a)
    await w.run(a)
    check("neither key leaves", !leaks(w.everything(), pem) && !leaks(w.everything(), other))
    check("what the other machine had stays in the repository", w.show("entities/Srv.md")?.includes("from b") === true)
  }

  console.log("\n## A key in a log month")
  {
    const entry = (i: number, text: string) => `## 2026-12-0${i} 08:00 · entry ${i}\n${text}\nSource: agent · prop_${i}\n`
    const w = world()
    const a = w.mk("a")
    writeFileSync(join(a.wiki, "log", "2026-12.md"), `# Log 2026-12\n\n${entry(1, "fine")}\n${entry(2, pem)}\n${entry(3, "also fine")}`)
    await w.run(a)
    const got = w.show("log/2026-12.md") ?? ""
    check("a whole key inside one entry: that entry stays, the others go", !leaks(w.everything(), pem) && !got.includes("entry 2") && got.includes("entry 1") && got.includes("entry 3"), got.slice(0, 200))
    const w2 = world()
    const c = w2.mk("c")
    const l = pem.split("\n")
    writeFileSync(join(c.wiki, "log", "2026-12.md"), `# Log 2026-12\n\n${entry(1, "fine")}\n${entry(2, l.slice(0, 8).join("\n"))}\n${entry(3, l.slice(8, 16).join("\n"))}\n${entry(4, l.slice(16).join("\n"))}`)
    await w2.run(c)
    check("a key split over entries: the month is held whole, with a notice", !leaks(w2.everything(), pem) && w2.show("log/2026-12.md") === undefined && w2.alerts.length === 1, w2.alerts.join("|"))
  }

  console.log("\n## A key anywhere in a long file (M4)")
  {
    const line = "- some harmless words about the weather in the north\n"
    for (const pad of [1000, 4000, 4700, 4900, 9500, 14300]) {
      const filler = `# Long\n\n## facts\n${line.repeat(Math.ceil(pad / line.length))}`
      check(`found after ${pad} characters`, scan(`${filler}${pem}\n`) !== undefined)
    }
    const big = rsa("pkcs8", 4096)
    check("a 4096-bit key too", scan(`${line.repeat(80)}${big}\n`) !== undefined)
    const w = world()
    const a = w.mk("a")
    mkdirSync(a.docs, { recursive: true })
    writeFileSync(join(a.docs, "server.md"), `# Server\n\n${line.repeat(80)}${pem}\n`)
    writeFileSync(join(a.wiki, "entities", "Long.md"), `# Long\n\n## facts\n${line.repeat(80)}${pem}\n`)
    writeFileSync(join(a.wiki, "log", "2026-12.md"), `# Log 2026-12\n\n## 2026-12-01 08:00 · long\n${line.repeat(80)}${pem}\n\n## 2026-12-02 08:00 · short\nfine\n`)
    await w.run(a, scan, true)
    check("a document, a page and a log entry: none of it leaves", !leaks(w.everything(), pem) && w.show("docs/server.md") === undefined && w.show("entities/Long.md") === undefined)
    check("a held document is told to the person too", w.alerts.some((t) => t.includes("docs/server.md")), w.alerts.join("|"))
    const started = Date.now()
    scan(`# Log 2026-12\n\n${`## 2026-12-01 08:00 · e\n${line.repeat(6)}Source: agent · prop_0123456789\n\n`.repeat(5500)}`)
    check(`a 2 MB month is scanned in a reasonable time (${Date.now() - started} ms)`, Date.now() - started < 8000)
  }

  console.log("\n## What is not a key still syncs")
  {
    const pub = (generateKeyPairSync("rsa", { modulusLength: 2048 }).publicKey.export({ type: "spki", format: "pem" }) as string).trim()
    check("a public key", scan(`# K\n\n## facts\n${pub}\n`) === undefined, scan(`# K\n${pub}`))
    check("a public key on one line", scan(`# K\n- ${body(pub).join("")}\n`) === undefined)
    check("a list of sha256 sums", scan(`# K\n${Array.from({ length: 5 }, () => randomBytes(32).toString("hex")).join("\n")}\n`) === undefined)
    check("prose about private keys", scan("# K\n\n## facts\n- a private key starts with BEGIN RSA PRIVATE KEY between dashes\n- rotate the private key monthly\n") === undefined)
  }

  console.log("\n## A line whose secret needs the line before it")
  {
    const pair = (text: string): string => text.replace(/token:\n\S{8,}/g, "[SECRET:pair:abcdefghij]").replace(/HUNTER2\S*/g, "[SECRET:pw:abcdefghij]")
    const cut = C.stripSecretItems("entities/U.md", "# U\n\n## facts\n- pw HUNTER2 and the token:\nzzzzyyyyxxxx\n- fine\n", C.makeSecretScanner(pair))
    check("cannot be pinned to a line: the page is held", cut === undefined, JSON.stringify(cut))
  }

  console.log("\n## Something already synced that starts to be flagged (M5)")
  {
    const w = world()
    const a = w.mk("a")
    const b = w.mk("b")
    const entries = Array.from({ length: 9 }, (_, i) => `## 2026-12-0${i + 1} 08:00 · entry ${i + 1}\ntext CODE-${i + 1}\n`)
    writeFileSync(join(a.wiki, "log", "2026-12.md"), `# Log 2026-12\n\n${entries.join("\n")}`)
    writeFileSync(join(a.wiki, "entities", "P.md"), "# P\n\n## facts\n- one\n- old CODE-4 line ⟨src:agent⟩\n- two\n- three\n- four\n")
    await w.run(a)
    await w.run(b)
    const strict = C.makeSecretScanner((t: string) => t.replace(/CODE-4/g, "[SECRET:x:abcdefghij]"))
    writeFileSync(join(a.wiki, "log", "2026-12.md"), `# Log 2026-12\n\n${entries.join("\n")}\n## 2026-12-10 08:00 · new\nadded later\n`)
    writeFileSync(join(a.wiki, "entities", "P.md"), "# P\n\n## facts\n- one\n- old CODE-4 line ⟨src:agent⟩\n- two\n- three\n- four\n- five\n")
    const r = await w.run(a, strict)
    await w.run(b, strict)
    const log = readFileSync(join(b.wiki, "log", "2026-12.md"), "utf8")
    const page = readFileSync(join(b.wiki, "entities", "P.md"), "utf8")
    check("the other machine keeps the entry and the line", log.includes("CODE-4") && page.includes("CODE-4"))
    check("and gets what is new", log.includes("added later") && page.includes("- five"))
    check("the summary counts what really happened", r.status === "ok" && r.added === 2 && r.removed === 0, JSON.stringify(r))
    check("the person is told it is in the repository already", w.alerts.some((t) => t.includes("log/2026-12.md") && t.includes("already in the repository")), w.alerts.join("|"))
    check("with no value in the notice", !w.alerts.some((t) => t.includes("CODE-4")))
    // The person removes it: it goes from everywhere, as any deletion.
    writeFileSync(join(a.wiki, "log", "2026-12.md"), readFileSync(join(a.wiki, "log", "2026-12.md"), "utf8").replace(/## 2026-12-04[^#]*/, ""))
    await w.run(a, strict)
    await w.run(b, strict)
    check("deleted by hand: deleted on both", !readFileSync(join(b.wiki, "log", "2026-12.md"), "utf8").includes("CODE-4"))
    // A flagged entry that was never synced stays here, and the summary does not count it.
    writeFileSync(join(a.wiki, "log", "2026-12.md"), `${readFileSync(join(a.wiki, "log", "2026-12.md"), "utf8")}\n## 2026-12-11 08:00 · held\nnew CODE-4 again\n`)
    const r2 = await w.run(a, strict)
    check("a new flagged entry is not pushed nor counted", !(w.show("log/2026-12.md") ?? "").includes("held") && r2.added === 0 && r2.removed === 0, JSON.stringify(r2))
  }
} finally {
  rmSync(root, { recursive: true, force: true })
}
if (failed) process.exit(1)
console.log("\nall passed")
