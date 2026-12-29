#!/usr/bin/env node
// Typechecks apex's server code against other versions of @opencode/plugin (what OpenCode serves to plugins at
// runtime), without touching this checkout's node_modules or package.json.
//
//   node scripts/typecheck-host-matrix.mjs [version ...]        default: 2.7.0 latest
//
// For each version it installs @opencode/plugin and @opencode/plugin-browser (and their pinned @opencode/* and effect
// dependencies) into a temp folder with `npm install --no-save`, copies the tracked sources next to it, links every
// other dependency from this checkout (one copy of `effect`: the fresh one), and runs `tsc --noEmit` on the root
// tsconfig and on client/tsconfig.json. The temp folder is removed at the end (set APEX_MATRIX_KEEP=1 to keep it).
// Exit code: 1 when any version fails. CI marks `latest` as allowed to fail (continue-on-error).
import { execFileSync, spawnSync } from "node:child_process"
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

const root = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const versions = process.argv.slice(2).length > 0 ? process.argv.slice(2) : ["2.7.0", "latest"]
const tsc = join(root, "node_modules", "typescript", "bin", "tsc")
if (!existsSync(tsc)) {
  console.error("typescript is not installed here: run `bun install` first")
  process.exit(2)
}

/** Tracked and new (not ignored) source files, so a local run sees uncommitted work. */
function sources() {
  const out = execFileSync("git", ["ls-files", "-co", "--exclude-standard", "--", "*.ts", "*.tsx", "core/*.json", "test/fixtures/**/*.json", "tsconfig.json", "client/tsconfig.json", "package.json"], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  })
  return out.split("\n").filter((file) => file.length > 0 && existsSync(join(root, file)))
}

function isLink(path) {
  try {
    return lstatSync(path).isSymbolicLink()
  } catch {
    return false
  }
}

/** `node_modules` of the copy: fresh packages first, then everything else from this checkout. */
function linkModules(work, app) {
  const fresh = join(work, "node_modules")
  const target = join(app, "node_modules")
  mkdirSync(target, { recursive: true })
  const link = (from, to) => symlinkSync(from, to, "dir")
  const skip = (entry) => entry === ".bin" || entry === ".package-lock.json"
  for (const entry of readdirSync(fresh)) if (!skip(entry)) link(join(fresh, entry), join(target, entry))
  const own = join(root, "node_modules")
  for (const entry of readdirSync(own)) {
    if (skip(entry)) continue
    const mine = join(own, entry)
    const place = join(target, entry)
    if (!isLink(place)) {
      link(mine, place)
      continue
    }
    // A scope present on both sides (@opencode): the fresh packages win, the rest come from here.
    if (entry.startsWith("@")) {
      const merged = join(work, "merged", entry)
      mkdirSync(merged, { recursive: true })
      for (const name of readdirSync(join(fresh, entry))) link(join(fresh, entry, name), join(merged, name))
      for (const name of readdirSync(mine)) if (!existsSync(join(merged, name))) link(join(mine, name), join(merged, name))
      // `place` is a link to a folder: Node 24 refuses rmSync on it without `recursive` (ERR_FS_EISDIR), so unlink it.
      unlinkSync(place)
      link(merged, place)
    }
  }
}

function run(version) {
  const work = mkdtempSync(join(tmpdir(), `apex-matrix-${version.replace(/[^\w.-]/g, "_")}-`))
  try {
    writeFileSync(
      join(work, "package.json"),
      JSON.stringify({ name: "apex-matrix", private: true, dependencies: { "@opencode/plugin": version, "@opencode/plugin-browser": version } }),
    )
    execFileSync("npm", ["install", "--no-save", "--ignore-scripts", "--no-audit", "--no-fund", "--no-package-lock"], { cwd: work, stdio: ["ignore", "pipe", "pipe"] })
    const installed = JSON.parse(readFileSync(join(work, "node_modules", "@opencode", "plugin", "package.json"), "utf8")).version
    const app = join(work, "app")
    for (const file of sources()) {
      const to = join(app, file)
      mkdirSync(dirname(to), { recursive: true })
      cpSync(join(root, file), to)
    }
    linkModules(work, app)
    // The server code (root tsconfig) and the TUI part (client/tsconfig.json, `npm run typecheck:client`).
    let ok = true
    let output = ""
    for (const project of [app, join(app, "client")]) {
      const result = spawnSync("node", [tsc, "--noEmit", "-p", project], { cwd: app, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
      if (result.status !== 0) {
        ok = false
        output += `${project === app ? "[server]" : "[client]"}\n${result.stdout ?? ""}${result.stderr ?? ""}\n`
      }
    }
    return { version, installed, ok, output: output.trim() }
  } finally {
    if (process.env.APEX_MATRIX_KEEP !== "1") rmSync(work, { recursive: true, force: true })
    else console.log(`kept ${work}`)
  }
}

let failed = 0
for (const version of versions) {
  let result
  try {
    result = run(version)
  } catch (error) {
    result = { version, installed: "?", ok: false, output: String(error?.stderr ?? error?.message ?? error) }
  }
  if (result.ok) console.log(`✓ typecheck against @opencode/plugin ${result.installed} (requested ${version})`)
  else {
    failed++
    console.error(`✗ typecheck against @opencode/plugin ${result.installed} (requested ${version})`)
    console.error(result.output.split("\n").slice(0, 60).join("\n"))
  }
}
process.exit(failed > 0 ? 1 : 0)
