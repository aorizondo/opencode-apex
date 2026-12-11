/**
 * JSONC edits of the apex entry (core/settings-jsonc.ts): comments, trailing commas and other plugins survive;
 * unparsable files are refused; lock and hash conflicts; symlinks; mode; the 0600 backup.
 * Temp dirs only. Run: bun test/settings-jsonc.test.ts
 */
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parse } from "jsonc-parser"
import { commitEdit, planEdit, SettingsWriteError, sha256 } from "../core/settings-jsonc.js"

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
const expectCode = (fn: () => unknown, code: string): boolean => {
  try {
    fn()
    return false
  } catch (error) {
    return error instanceof SettingsWriteError && error.code === code
  }
}

const root = mkdtempSync(join(tmpdir(), "apex-s6-jsonc-"))
const anyValid = () => undefined
const job = (changes: { path: string[]; value: unknown }[], extra: Partial<{ createIfMissing: boolean; validate: (o: Record<string, unknown>) => void }> = {}) => ({
  changes,
  pluginPackage: "opencode-apex",
  createIfMissing: extra.createIfMissing ?? false,
  validate: extra.validate ?? anyValid,
})

const COMMENTED = `// project config
{
  "plugins": [
    "other-plugin", // keep me
    { "package": "opencode-apex", "options": { "plan": { "minSteps": 3 } /* inline */ } },
  ],
  "model": "x", // trailing
}
`

console.log("planEdit keeps comments, trailing commas and other plugins")
{
  const after = planEdit(COMMENTED, job([{ path: ["plan", "minSteps"], value: 4 }, { path: ["tour", "model"], value: "m" }]))
  check("comment at the top kept", after.includes("// project config"))
  check("comment on another plugin kept", after.includes("// keep me") && after.includes('"other-plugin"'))
  check("inline comment in the apex options kept", after.includes("/* inline */"))
  check("trailing comment kept", after.includes("// trailing"))
  const config = parse(after, [], { allowTrailingComma: true }) as any
  check("minSteps edited", config.plugins[1].options.plan.minSteps === 4)
  check("new key added in the same entry", config.plugins[1].options.tour.model === "m")
  check("other config keys untouched", config.model === "x")
  check("other plugin entry untouched", config.plugins[0] === "other-plugin")
}

console.log("forms: legacy array entry, bare string entry, removal")
{
  const legacy = `{ "plugin": [["opencode-apex", { "plan": { "minSteps": 2 } }]] }`
  const edited = planEdit(legacy, job([{ path: ["plan", "minSteps"], value: 6 }]))
  check("array form edited in place", (parse(edited) as any).plugin[0][1].plan.minSteps === 6)
  const bare = `{ "plugins": ["opencode-apex"] }`
  const bareEdited = planEdit(bare, job([{ path: ["plan", "minSteps"], value: 6 }]))
  const bareConfig = parse(bareEdited) as any
  check("bare string becomes an object entry with the same package", bareConfig.plugins[0].package === "opencode-apex" && bareConfig.plugins[0].options.plan.minSteps === 6)
  const removed = planEdit(COMMENTED, job([{ path: ["plan", "minSteps"], value: undefined }]))
  check("undefined removes the key", (parse(removed, [], { allowTrailingComma: true }) as any).plugins[1].options.plan.minSteps === undefined)
}

console.log("refusals: unparsable, no entry, invalid value")
{
  check("unparsable file refused", expectCode(() => planEdit(`{ "plugins": [ }`, job([{ path: ["plan", "minSteps"], value: 1 }])), "unparsable"))
  check("no apex entry refused when not creating", expectCode(() => planEdit(`{ "plugins": [] }`, job([{ path: ["plan", "minSteps"], value: 1 }])), "no-entry"))
  check(
    "creating an entry when allowed",
    (parse(planEdit(`{}`, job([{ path: ["plan", "minSteps"], value: 1 }], { createIfMissing: true })), [], { allowTrailingComma: true }) as any).plugins[0].package === "opencode-apex",
  )
  check(
    "invalid result refused by validate",
    expectCode(
      () =>
        planEdit(COMMENTED, job([{ path: ["plan", "minSteps"], value: 1 }], { validate: () => { throw new Error("bad") } })),
      "invalid",
    ),
  )
  check("a non-object file root is refused", expectCode(() => planEdit(`[1, 2]`, job([{ path: ["plan", "minSteps"], value: 1 }])), "unparsable"))
}

console.log("CRLF files keep their line endings")
{
  const crlf = `{\r\n  "plugins": [\r\n    { "package": "opencode-apex", "options": {} }\r\n  ]\r\n}\r\n`
  const after = planEdit(crlf, job([{ path: ["plan", "minSteps"], value: 2 }]))
  check("CRLF preserved", after.includes("\r\n") && !after.replace(/\r\n/g, "").includes("\n"))
}

console.log("commitEdit: hash conflict, lock, symlink, mode, backup")
{
  const dir = join(root, "files")
  mkdirSync(dir, { recursive: true })
  const file = join(dir, "opencode.json")
  writeFileSync(file, COMMENTED)
  chmodSync(file, 0o640)
  const before = readFileSync(file, "utf-8")
  const after = planEdit(before, job([{ path: ["plan", "minSteps"], value: 8 }]))

  // Hash conflict: the file changed after the plan was made.
  writeFileSync(file, COMMENTED + "\n// changed by someone else\n")
  let conflict = false
  try {
    await commitEdit(file, sha256(before), after)
  } catch (error) {
    conflict = error instanceof SettingsWriteError && error.code === "conflict"
  }
  check("hash conflict reported, nothing written", conflict && readFileSync(file, "utf-8").includes("changed by someone else"))
  check("no backup made for a refused write", !existsSync(`${file}.apex.bak`))

  // Lock held by someone else: refused, the lock is not removed.
  const current = readFileSync(file, "utf-8")
  const planned = planEdit(current, job([{ path: ["plan", "minSteps"], value: 8 }]))
  writeFileSync(`${file}.apex.lock`, "other")
  let locked = false
  try {
    await commitEdit(file, sha256(current), planned)
  } catch (error) {
    locked = error instanceof SettingsWriteError && error.code === "locked"
  }
  check("lock held elsewhere: locked error", locked)
  check("the foreign lock file is left alone", existsSync(`${file}.apex.lock`))
  rmSync(`${file}.apex.lock`, { force: true })

  // A lock left by a crashed write (older than 30 s, the credential store's rule) is recovered, not a permanent `locked`.
  writeFileSync(`${file}.apex.lock`, "crashed")
  const old = new Date(Date.now() - 60_000)
  utimesSync(`${file}.apex.lock`, old, old)
  let recovered = true
  try {
    await commitEdit(file, sha256(current), planned)
  } catch {
    recovered = false
  }
  check("stale lock (60 s old) is recovered and the write goes through", recovered && readFileSync(file, "utf-8") === planned)
  check("the recovered lock is removed afterwards", !existsSync(`${file}.apex.lock`))
  // A lock path that is a directory (a repo can ship one): rm fails (EISDIR), the write must end `locked`, not spin.
  const dirLock = `${file}.apex.lock`
  mkdirSync(dirLock)
  const timed = async (): Promise<{ code?: string; ms: number }> => {
    const started = Date.now()
    try {
      await commitEdit(file, sha256(current), planned)
      return { ms: Date.now() - started }
    } catch (error) {
      return { code: error instanceof SettingsWriteError ? error.code : String(error), ms: Date.now() - started }
    }
  }
  const fresh = await timed()
  check("a fresh lock that is a directory: locked, quickly", fresh.code === "locked" && fresh.ms < 5000, fresh)
  utimesSync(dirLock, old, old)
  const stale = await Promise.race([timed(), new Promise<{ code: string; ms: number }>((resolve) => setTimeout(() => resolve({ code: "HANG", ms: 10000 }), 10000))])
  check("a stale lock that is a directory (rm fails): locked, no hang", stale.code === "locked", stale)
  check("the directory is left alone", existsSync(dirLock))
  rmSync(dirLock, { recursive: true, force: true })
  check("the refused attempts changed nothing (the file still holds the earlier recovered write)", readFileSync(file, "utf-8") === planned)
  // Put the file back for the normal write below.
  writeFileSync(file, current)
  chmodSync(file, 0o640)

  // Normal write: mode kept, backup 0600 with the old text, no lock or temp file left behind.
  await commitEdit(file, sha256(current), planned)
  check("written text reads back", readFileSync(file, "utf-8") === planned)
  check("file mode kept (0640)", (statSync(file).mode & 0o777) === 0o640)
  check("one backup with the old text", readFileSync(`${file}.apex.bak`, "utf-8") === current)
  check("backup is 0600", (statSync(`${file}.apex.bak`).mode & 0o777) === 0o600)
  check("no lock left behind", !existsSync(`${file}.apex.lock`))
  check("no temp file left behind", !readdirSync(dir).some((name) => name.endsWith(".tmp")))
}

console.log("commitEdit: symlinks write the real path")
{
  const dir = join(root, "linked")
  mkdirSync(join(dir, "real"), { recursive: true })
  const real = join(dir, "real", "opencode.json")
  const link = join(dir, "opencode.json")
  writeFileSync(real, COMMENTED)
  symlinkSync(real, link)
  const current = readFileSync(real, "utf-8")
  const planned = planEdit(current, job([{ path: ["plan", "minSteps"], value: 9 }]))
  await commitEdit(link, sha256(current), planned)
  check("the symlink is still a symlink", lstatSync(link).isSymbolicLink())
  check("the symlink target points where it did", readlinkSync(link) === real)
  check("the real file has the new text", readFileSync(real, "utf-8") === planned)
}

console.log("commitEdit: a new file is created 0600")
{
  const dir = join(root, "new")
  mkdirSync(dir, { recursive: true })
  const file = join(dir, "opencode.jsonc")
  const planned = planEdit("", job([{ path: ["plan", "minSteps"], value: 1 }], { createIfMissing: true }))
  await commitEdit(file, sha256(""), planned)
  check("new file written", readFileSync(file, "utf-8") === planned)
  check("new file mode 0600", (statSync(file).mode & 0o777) === 0o600)
  check("no backup for a new file", !existsSync(`${file}.apex.bak`))
}

rmSync(root, { recursive: true, force: true })
console.log(`\n${passed} ✓ · ${failed} ✗`)
if (failed > 0) process.exit(1)
