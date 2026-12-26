/**
 * Documentation links: every relative link of the Markdown files points to a file that exists, and every
 * `#anchor` (own page or another page) matches a heading. Images served from raw.githubusercontent.com
 * (the README uses them so they show on npm) must exist in the repository.
 * Run: bun test/docs-links.test.ts
 */

import { existsSync, readFileSync, readdirSync, statSync } from "node:fs"
import { dirname, join, relative, resolve } from "node:path"

const ROOT = new URL("..", import.meta.url).pathname.replace(/\/$/, "")

let passed = 0
let failed = 0
const check = (name: string, ok: boolean, detail = "") => {
  if (ok) passed++
  else {
    failed++
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ""}`)
  }
}

const SKIP_DIRS = new Set(["node_modules", ".git", "research", "dist"])

function markdownFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name)) continue
    const path = join(dir, name)
    const stat = statSync(path)
    if (stat.isDirectory()) markdownFiles(path, out)
    else if (name.endsWith(".md")) out.push(path)
  }
  return out
}

/** Lines of a Markdown file outside fenced code blocks. */
function proseLines(text: string): string[] {
  const out: string[] = []
  let fence: string | null = null
  for (const line of text.split("\n")) {
    const m = /^\s*(```+|~~~+)/.exec(line)
    if (m) {
      if (fence === null) fence = m[1]![0]!
      else if (m[1]![0] === fence) fence = null
      out.push("")
      continue
    }
    out.push(fence === null ? line : "")
  }
  return out
}

/** GitHub's heading slug. */
function slug(heading: string): string {
  return heading
    .trim()
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[`*_~]/g, (c) => (c === "_" ? "_" : ""))
    .toLowerCase()
    .replace(/<[^>]+>/g, "")
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .replace(/\s/g, "-")
}

const anchorCache = new Map<string, Set<string>>()
function anchorsOf(file: string): Set<string> {
  const cached = anchorCache.get(file)
  if (cached) return cached
  const seen = new Map<string, number>()
  const set = new Set<string>()
  for (const line of proseLines(readFileSync(file, "utf8"))) {
    const m = /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line)
    if (!m) continue
    const base = slug(m[2]!)
    const n = seen.get(base) ?? 0
    seen.set(base, n + 1)
    set.add(n === 0 ? base : `${base}-${n}`)
  }
  for (const line of proseLines(readFileSync(file, "utf8"))) {
    for (const m of line.matchAll(/<a\s+(?:name|id)="([^"]+)"/g)) set.add(m[1]!)
  }
  anchorCache.set(file, set)
  return set
}

const files = markdownFiles(ROOT)
check("found the documentation files", files.length > 20, String(files.length))

const RAW = /^https:\/\/raw\.githubusercontent\.com\/aorizondo\/opencode-apex\/main\/(.+)$/

for (const file of files) {
  const rel = relative(ROOT, file)
  const lines = proseLines(readFileSync(file, "utf8"))
  lines.forEach((rawLine, index) => {
    const line = rawLine.replace(/`[^`]*`/g, "")
    for (const m of line.matchAll(/!?\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g)) {
      const target = m[1]!
      const where = `${rel}:${index + 1} → ${target}`
      const raw = RAW.exec(target)
      if (raw) {
        check(`image exists: ${where}`, existsSync(join(ROOT, raw[1]!.split("#")[0]!)), "missing in the repository")
        continue
      }
      if (/^[a-z][a-z0-9+.-]*:/i.test(target)) continue
      const [pathPart, anchor] = target.split("#") as [string, string | undefined]
      const targetFile = pathPart === "" ? file : resolve(dirname(file), decodeURIComponent(pathPart))
      if (!existsSync(targetFile)) {
        check(`link resolves: ${where}`, false, "file not found")
        continue
      }
      // The changelog is history: its links to a section that was renamed later are not worth keeping alive.
      if (anchor !== undefined && anchor !== "" && targetFile.endsWith(".md") && rel !== "CHANGELOG.md") {
        check(`anchor resolves: ${where}`, anchorsOf(targetFile).has(decodeURIComponent(anchor).toLowerCase()), "no such heading")
      }
    }
  })
}

console.log(`\n${passed} pass, ${failed} fail`)
if (failed > 0) process.exit(1)
