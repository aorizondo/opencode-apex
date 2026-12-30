/**
 * 2.4.42 host flags: editing and writing the global config (core/host-flags.ts). Temporary directories only.
 * Run: bun test/host-flags-write.test.ts
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const { createHostFlags, planFlagEdit } = await import(`${APEX}/core/host-flags.ts`)
const { renderResult, renderView } = await import(`${APEX}/host-flags.ts`)

const everyModule = { plan: true, compaction: true, memory: true, credInject: true, swarm: true, machines: true }
if (process.argv[2] === "racer") {
  // One of the two OpenCode processes of the race below: both apply at the same instant.
  const [globalDir, stateFile, at] = process.argv.slice(3) as [string, string, string]
  const racer = createHostFlags({ globalDir, stateFile, env: () => undefined, hostVersion: () => "2.6.6", modules: () => everyModule })
  while (Date.now() < Number(at)) {}
  console.log((await racer.apply({ automatic: true })).code)
  process.exit(0)
}

let failed = 0
const check = (name: string, ok: boolean, detail: unknown = "") => {
  if (!ok) failed++
  console.log(`  ${ok ? "✓" : "✗"} ${name}${ok || detail === "" ? "" : ` ${JSON.stringify(detail)}`}`)
}
const base = mkdtempSync(join(tmpdir(), "apex-hostflags-"))
let n = 0
const allOn = everyModule
function setup(opts: { files?: Record<string, string>; version?: string; env?: string; modules?: any; busy?: boolean } = {}) {
  const root = join(base, `c${++n}`)
  const globalDir = join(root, "cfg", "opencode")
  mkdirSync(globalDir, { recursive: true })
  for (const [name, text] of Object.entries(opts.files ?? {})) writeFileSync(join(globalDir, name), text)
  const stateFile = join(root, "state", "apex-host-flags.json")
  const mods = { ...allOn, ...(opts.modules ?? {}) }
  const service = createHostFlags({ globalDir, stateFile, env: () => opts.env, hostVersion: () => opts.version ?? "2.6.6", modules: () => mods, busy: () => opts.busy === true })
  return { root, globalDir, stateFile, service, file: join(globalDir, "opencode.json"), read: (f = "opencode.json") => readFileSync(join(globalDir, f), "utf-8") }
}
const json = (s: string) => JSON.parse(s.replace(/\/\/.*$/gm, "").replace(/,(\s*[}\]])/g, "$1"))

// --- planFlagEdit
{
  const src = `{\n  // my config\n  "model": "x", // keep\n  "experimental": {\n    // mine\n    "media_blob": false,\n  },\n}\n`
  const out = planFlagEdit(src, [{ name: "sqlite_fts", value: true }])
  check("edit keeps comments and the person's flag", out.includes("// my config") && out.includes("// keep") && out.includes("// mine") && out.includes('"media_blob": false'))
  check("edit adds the flag", json(out).experimental.sqlite_fts === true)
  const none = planFlagEdit(`{ "model": "x" }\n`, [{ name: "sqlite_fts", value: true }])
  check("no experimental block: created", json(none).experimental.sqlite_fts === true && json(none).model === "x")
  const empty = planFlagEdit(`{\n  "experimental": {}\n}`, [{ name: "machines", value: true }])
  check("empty block: filled", json(empty).experimental.machines === true)
  const fromNothing = planFlagEdit("", [{ name: "machines", value: true }])
  check("empty file: becomes an object", json(fromNothing).experimental.machines === true)
  const removed = planFlagEdit(out, [{ name: "sqlite_fts", value: undefined }])
  check("remove restores the original text shape", json(removed).experimental.sqlite_fts === undefined && removed.includes("// mine"))
  check("remove last key of a block apex made: block dropped", !("experimental" in json(planFlagEdit(none, [{ name: "sqlite_fts", value: undefined }], { dropEmptyBlock: true }))))
  let code = ""
  try { planFlagEdit(`{ "experimental": { "a": `, [{ name: "x", value: true }]) } catch (e: any) { code = e.code }
  check("broken JSON refused", code === "unparsable")
  code = ""
  try { planFlagEdit(`{ "experimental": 5 }`, [{ name: "x", value: true }]) } catch (e: any) { code = e.code }
  check("experimental that is not an object refused", code === "invalid")
  const crlf = planFlagEdit(`{\r\n\t"model": "x"\r\n}\r\n`, [{ name: "machines", value: true }])
  check("CRLF and tabs kept", crlf.includes("\r\n\t\"experimental\"") && !/[^\r]\n/.test(crlf))
}

// --- service: apply, idempotency, undo
{
  const t = setup({ files: { "opencode.jsonc": `{\n  // top\n  "model": "m"\n}\n` } })
  const r1 = await t.service.apply()
  check("apply writes", r1.written && r1.code === "written" && r1.changes.length > 5, r1)
  const text = t.read("opencode.jsonc")
  check("the .jsonc file was the target, comments kept", text.includes("// top") && json(text).experimental.media_blob === true && json(text).experimental.home_memory === false)
  check("opt-in-only false not written", json(text).experimental.todo === undefined && json(text).experimental.idle_compaction === undefined)
  check("backup exists with the old text", existsSync(`${t.globalDir}/opencode.jsonc.apex.bak`) && readFileSync(`${t.globalDir}/opencode.jsonc.apex.bak`, "utf-8").includes('"model": "m"') && !readFileSync(`${t.globalDir}/opencode.jsonc.apex.bak`, "utf-8").includes("experimental"))
  const r2 = await t.service.apply()
  check("second apply: nothing, no write", !r2.written && r2.code === "nothing")
  check("file unchanged by the second apply", t.read("opencode.jsonc") === text)
  // the person edits after
  writeFileSync(join(t.globalDir, "opencode.jsonc"), text.replace('"media_blob": true', '"media_blob": false').replace("// top", "// top edited"))
  const u = await t.service.undo()
  const after = t.read("opencode.jsonc")
  check("undo removes what apex wrote, keeps the flag the person flipped", u.written && JSON.stringify(json(after).experimental) === '{"media_blob":false}' && json(after).model === "m", after)
  check("undo keeps the person's later edits (comment)", after.includes("// top edited"))
  const st = await t.service.readState()
  check("state emptied after undo", Object.keys(st.flags).length === 0)
}
{
  // undo with the person's change of one flag and extra flags of their own
  const t = setup({ files: { "opencode.json": `{ "experimental": { "all_flags": false } }` } })
  await t.service.apply()
  let doc = JSON.parse(t.read())
  check("person's other keys kept on apply", doc.experimental.all_flags === false && doc.experimental.machines === true)
  doc.experimental.machines = false // the person flips one of ours
  doc.experimental.extra_mine = true
  writeFileSync(t.file, JSON.stringify(doc, null, 2))
  const u = await t.service.undo()
  doc = JSON.parse(t.read())
  check("undo: flipped flag stays (now theirs), the rest removed, extra kept", u.left.includes("machines") && doc.experimental.machines === false && doc.experimental.media_blob === undefined && doc.experimental.extra_mine === true && doc.experimental.all_flags === false, doc)
  const again = await t.service.apply()
  check("after undo, the flag the person flipped is still not overwritten", JSON.parse(t.read()).experimental.machines === false && again.written)
}
{
  // a flag the person wrote is never overwritten; env and host rules in the real write
  const t = setup({ files: { "opencode.json": `{ "experimental": { "media_blob": false, "home_memory": true } }` }, env: "machines" })
  await t.service.apply()
  const doc = JSON.parse(t.read())
  check("person's values untouched", doc.experimental.media_blob === false && doc.experimental.home_memory === true)
  check("env flag not written", doc.experimental.machines === undefined)
  check("others written", doc.experimental.sqlite_fts === true)
}
{
  const t = setup({ files: { "opencode.json": "{}" }, version: undefined as any })
  const t2 = createHostFlags({ globalDir: t.globalDir, stateFile: t.stateFile, env: () => undefined, hostVersion: () => undefined, modules: () => allOn })
  const r = await t2.apply()
  check("unknown host version: nothing written, file intact", !r.written && t.read() === "{}")
}
{
  // module off: swarm flags untouched; module turned on later is picked up; turned off again is removed
  const t = setup({ files: { "opencode.json": "{}" }, modules: { swarm: false } })
  await t.service.apply()
  check("swarm off: codemode_agents absent", JSON.parse(t.read()).experimental.codemode_agents === undefined)
}
{
  // broken JSON: not touched, no state
  const broken = `{ "experimental": { "a": true `
  const t = setup({ files: { "opencode.json": broken } })
  const r = await t.service.apply()
  check("broken file: refused, byte-identical, no backup", !r.written && r.code === "refused" && t.read() === broken && !existsSync(`${t.file}.apex.bak`))
  const v = await t.service.view()
  check("view of a broken file reports it", !!v.problem && v.lines.length === 0)
}
{
  // automatic write waits while a session works
  const t = setup({ files: { "opencode.json": "{}" }, busy: true })
  const r = await t.service.apply({ automatic: true })
  check("busy: automatic apply waits, nothing written", r.code === "busy" && t.read() === "{}")
  const manual = await t.service.apply()
  check("busy: a manual apply by the person still works", manual.written)
}
{
  // conflict: the file changes between plan and commit (simulated by editing inside the lock window is not possible, so use the hash path directly)
  const { commitEdit, sha256 } = await import(`${APEX}/core/settings-jsonc.ts`)
  const t = setup({ files: { "opencode.json": "{}" } })
  let code = ""
  try { await commitEdit(t.file, sha256("{ }"), "{}") } catch (e: any) { code = e.code }
  check("commitEdit refuses a changed file", code === "conflict")
}
{
  // two processes at once: both plan the same batch; one write wins, the other finds nothing to do, flags end up once
  const t = setup({ files: { "opencode.json": `{\n  "model": "m"\n}\n` } })
  const other = createHostFlags({ globalDir: t.globalDir, stateFile: t.stateFile, env: () => undefined, hostVersion: () => "2.6.6", modules: () => allOn })
  const [a, b] = await Promise.all([t.service.apply(), other.apply()])
  const doc = JSON.parse(t.read())
  check("two at once: exactly one wrote", Number(a.written) + Number(b.written) === 1, [a.code, b.code])
  check("two at once: flags present and the file valid", doc.experimental.media_blob === true && doc.model === "m")
  const u = await t.service.undo()
  check("two at once: undo returns the file to its start", u.written && JSON.parse(t.read()).experimental === undefined)
}
{
  // F1: the same with two real processes, ten times. Whoever loses the race must not erase what the winner remembers.
  const rounds = await Promise.all(
    Array.from({ length: 10 }, async (_, i) => {
      const t = setup({ files: { "opencode.json": "{}" } })
      const at = String(Date.now() + 1500 + i * 150)
      const race = () => Bun.spawn([process.execPath, import.meta.path, "racer", t.globalDir, t.stateFile, at], { stdout: "pipe", stderr: "inherit" })
      const codes = await Promise.all([race(), race()].map(async (p) => (await new Response(p.stdout).text()).trim()))
      const written = Object.keys(JSON.parse(t.read()).experimental ?? {}).length
      const undone = (await t.service.undo()).changes.length
      return { codes: codes.sort().join(), written, undone }
    }),
  )
  check("two processes at once: undo still gives everything back, every time", rounds.every((r) => r.written > 5 && r.undone === r.written), rounds)
  check("two processes at once: one writes, the other finds nothing to do", rounds.every((r) => r.codes === "nothing,written"), rounds.map((r) => r.codes))
}
{
  // F1: the "already told" mark of suggest mode shares the state file: it must not bring back a state that changed meanwhile.
  const t = setup({ files: { "opencode.json": "{}" } })
  await Promise.all([t.service.apply(), t.service.announced("h1")])
  check("announced at the same time as apply: what apex wrote is still remembered", Object.keys((await t.service.readState()).flags).length > 5)
}
{
  // F2: undo in manage mode is a decision, not a pause of ten minutes.
  const t = setup({ files: { "opencode.json": `{ "model": "m" }` } })
  const first = await t.service.apply({ automatic: true })
  await t.service.undo()
  const again = await t.service.apply({ automatic: true })
  check("undo, then an automatic apply: nothing is written again", first.written && !again.written && again.code === "nothing" && JSON.parse(t.read()).experimental === undefined, again)
  const v = await t.service.view()
  check("the table says so", v.lines.some((l: any) => l.name === "media_blob" && l.status === "undone") && renderView(v, "manage").includes("you undid"))
  const mine = await t.service.apply()
  check("the person's own apply sets them again (machines too: 2.5.1, the person asks for every flag)", mine.written && mine.changes.length === first.changes.length + 1 && mine.changes.some((c: any) => c.name === "machines"), mine)
  const st = await t.service.readState()
  check("and from then on they are apex's as before", (st.undone ?? []).length === 0 && (await t.service.apply({ automatic: true })).code === "nothing" && Object.keys(st.flags).length === first.changes.length + 1)
}
{
  // F4: OpenCode reads the block of the last file that has one, alone. What the other says does not count.
  const t = setup({ files: { "opencode.json": `{ "experimental": { "media_blob": true, "machines": false } }`, "opencode.jsonc": `{ "experimental": { "sqlite_fts": false } }` } })
  const line = async (name: string) => (await t.service.view()).lines.find((l: any) => l.name === name) as any
  check("a flag only in the first file's block is not on", (await line("media_blob")).status === "will-set" && (await line("media_blob")).current === undefined, await line("media_blob"))
  check("one in the last file's block is the person's", (await line("sqlite_fts")).status === "yours-differs")
  await t.service.apply()
  check("apply writes the last file and leaves the other alone", json(t.read("opencode.jsonc")).experimental.media_blob === true && JSON.parse(t.read()).experimental.machines === false)
}
{
  // symlinked file: the real file is edited, the link stays
  const t = setup()
  const real = join(t.root, "real.json")
  writeFileSync(real, "{}")
  symlinkSync(real, t.file)
  await t.service.apply()
  check("symlink kept, real file edited", readFileSync(real, "utf-8").includes("media_blob") && existsSync(t.file))
  chmodSync(real, 0o640)
}
{
  // two files: the one with the block is the target
  const t = setup({ files: { "opencode.json": `{ "experimental": { "all_flags": false } }`, "opencode.jsonc": `{ "model": "m" }` } })
  await t.service.apply()
  check("block lives in the file that had one", JSON.parse(t.read()).experimental.machines === true && !t.read("opencode.jsonc").includes("experimental"))
}
{
  // obsolete keys: reported, not removed
  const t = setup({ files: { "opencode.json": `{ "experimental": { "idle_compaction": true, "session_tools": true } }` }, version: "2.6.7" })
  const v = await t.service.view()
  check("view lists obsolete keys", v.obsolete.includes("idle_compaction") && v.obsolete.includes("session_tools"))
  await t.service.apply()
  const doc = JSON.parse(t.read())
  check("apply does not delete obsolete keys", doc.experimental.idle_compaction === true && doc.experimental.session_tools === true)
  check("render mentions them", renderView(await t.service.view(), "suggest").includes("Obsolete"))
}
{
  check("renderResult: nothing", renderResult({ written: false, code: "nothing", changes: [] }, "apply").includes("nothing"))
  check("renderResult: written names file, copy and undo", /copy of the file/i.test(renderResult({ written: true, code: "written", changes: [{ name: "a", value: true }], file: "/f", backup: "/f.apex.bak" }, "apply")) && renderResult({ written: true, code: "written", changes: [{ name: "a", value: true }], file: "/f", backup: "/f.apex.bak" }, "apply").includes("/apex-flags undo"))
}

rmSync(base, { recursive: true, force: true })
console.log(failed === 0 ? "\nall host-flags write checks passed" : `\n${failed} FAILED`)
process.exit(failed === 0 ? 0 : 1)
