/**
 * core/env-mirror.ts: the two-way mirror between .kdbx entries with an `apex:env` field and OpenCode's `env_secret` table
 * (`cred.env.mirror`). Real SQLite (the DDL OpenCode's migration creates) and a real .kdbx; invented values only.
 * Run: bun test/env-mirror.test.ts
 */
import { Database } from "bun:sqlite"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { CredFile } from "../core/cred-store.js"
import { createMirror, emptyState, fingerprintOf, newSecretID, openMirrorDb, planMirror, type MirrorState } from "../core/env-mirror.js"
import { apexConfigSchema } from "../core/config.js"

let passed = 0
let failed = 0
const check = (name: string, ok: boolean, detail?: unknown) => {
  if (ok) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.log(`  ✗ ${name}${detail === undefined ? "" : ` — ${JSON.stringify(detail).slice(0, 500)}`}`)
  }
}

console.log("ids")
{
  const a = newSecretID(1_800_000_000_000)
  const b = newSecretID(1_800_000_000_000)
  const c = newSecretID(1_800_000_000_001)
  check("sec_ + 12 hex + 14 base-62, like OpenCode's ascending id", /^sec_[0-9a-f]{12}[0-9A-Za-z]{14}$/.test(a), a)
  check("ascending within a millisecond and across milliseconds", a < b && b < c, [a, b, c])
  check("the time part is the low 48 bits of timestamp*4096+counter, as OpenCode computes it", BigInt("0x" + a.slice(4, 16)) === ((1_800_000_000_000n * 0x1000n + 1n) & 0xffffffffffffn))
}

console.log("the plan (pure)")
{
  const key = Buffer.alloc(32, 1)
  const fp = (v: string) => fingerprintOf(key, v)
  const k = (name: string, value: string, modified = 1000) => ({ name, title: `t-${name}`, uuid: `u-${name}`, value, modified })
  const d = (name: string, value: string, timeUpdated = 1000) => ({ id: `sec_${name}`, name, value, timeUpdated })
  const run = (kdbx: any[], db: any[], base: MirrorState = emptyState()) => planMirror({ kdbx: new Map(kdbx.map((x) => [x.name, x])), db: new Map(db.map((x) => [x.name, x])), base, fp })
  check("an entry with no row: insert", run([k("A", "v1")], []).db[0]?.kind === "insert")
  check("a row with no entry: create (import)", run([], [d("A", "v1")]).kdbx[0]?.kind === "create")
  check("equal: nothing", (() => { const p = run([k("A", "v1")], [d("A", "v1")]); return p.db.length + p.kdbx.length === 0 && p.state.rows.A?.fp === fp("v1") })())
  const agreed: MirrorState = { v: 1, rows: { A: { fp: fp("v1"), rowId: "sec_A", uuid: "u-A" } } }
  check("only the entry changed: update the row, no copy", (() => { const p = run([k("A", "v2")], [d("A", "v1")], agreed); return p.db[0]?.kind === "update" && p.kdbx.length === 0 })())
  check("only the row changed: set the entry's value, no copy", (() => { const p = run([k("A", "v1")], [d("A", "v2")], agreed); return p.kdbx[0]?.kind === "set-value" && p.db.length === 0 })())
  check("both changed: the newest wins and the loser is kept as a new entry", (() => {
    const p = run([k("A", "v2", 5000)], [d("A", "v3", 3000)], agreed)
    return p.db[0]?.kind === "update" && p.kdbx.some((a: any) => a.kind === "conflict-copy" && a.value === "v3")
  })())
  check("both changed, the row newer: the entry takes the row's value, its own is kept", (() => {
    const p = run([k("A", "v2", 3000)], [d("A", "v3", 5000)], agreed)
    return p.kdbx.some((a: any) => a.kind === "set-value" && a.value === "v3") && p.kdbx.some((a: any) => a.kind === "conflict-copy" && a.value === "v2")
  })())
  check("no agreement yet and different values: also newest wins plus a copy", run([k("A", "v2", 5000)], [d("A", "v3", 3000)]).kdbx.some((a: any) => a.kind === "conflict-copy"))
  const gone = run([k("A", "v1")], [], agreed)
  check("a row deleted in OpenCode: the entry stays, nothing is re-created, a tombstone is kept", gone.db.length === 0 && gone.kdbx.length === 0 && gone.state.rows.A?.tomb === "db")
  check("the tombstone holds while the entry is unchanged", run([k("A", "v1")], [], gone.state).db.length === 0)
  check("the entry's value changing lifts the tombstone: the row is created again", run([k("A", "v9")], [], gone.state).db[0]?.kind === "insert")
  const left = run([], [d("A", "v1")], agreed)
  check("an entry that left the .kdbx: the row is never deleted nor imported back, a tombstone is kept", left.db.length === 0 && left.kdbx.length === 0 && left.state.rows.A?.tomb === "kdbx")
  check("the row's value changing then imports it again", run([], [d("A", "v7")], left.state).kdbx[0]?.kind === "create")
  check("neither side: forgotten", Object.keys(run([], [], agreed).state.rows).length === 0)
}

console.log("with SQLite and a .kdbx")
const dir = mkdtempSync(join(tmpdir(), "apex-env-mirror-"))
try {
  const dbPath = join(dir, "opencode.db")
  const seed = new Database(dbPath)
  seed.run("PRAGMA journal_mode = WAL")
  // The DDL of OpenCode's migration 20261209143635_add_env_secret.
  seed.run("CREATE TABLE `env_secret` (`id` text PRIMARY KEY, `name` text NOT NULL, `scope` text NOT NULL, `scope_key` text NOT NULL, `project_id` text, `value` text NOT NULL, `time_created` integer NOT NULL, `time_updated` integer NOT NULL)")
  seed.run("CREATE UNIQUE INDEX `env_secret_scope_key_name_idx` ON `env_secret` (`scope_key`,`name`)")
  seed.query("INSERT INTO env_secret VALUES ('sec_project_row', 'PROJ_ONLY', 'project', 'project:prj_1', 'prj_1', 'project-secret-value', 1, 1)").run()
  seed.query("INSERT INTO env_secret VALUES ('sec_global_row', 'FROM_OPENCODE', 'global', 'global', NULL, 'oc-invented-value-1', 1000, 1000)").run()
  seed.close()

  const file = new CredFile({ path: join(dir, "c.kdbx"), password: "mirror-master", createIfMissing: true, group: "apex", watch: false })
  const rec = (name: string, env: string | undefined, password: string) => ({ name, username: "", password, url: "", notes: "", fields: env ? { "apex:env": env } : {}, protectedFields: [] as string[], kind: "http-bearer" })
  await file.write((kdbx: any) => {
    kdbx.set(rec("one", "MIRROR_ONE", "kdbx-invented-value-1"))
    kdbx.set(rec("two", "MIRROR_TWO", "x2"))
    kdbx.set(rec("path", "PATH", "never-mirrored-value"))
    kdbx.set(rec("plain", undefined, "no-env-name-value"))
  })

  let state: MirrorState | undefined
  const logs: string[] = []
  const key = Buffer.alloc(32, 2)
  const make = (dbFile = dbPath) =>
    createMirror({
      file: { read: (run) => file.read(run), write: (run) => file.write(run) },
      group: "apex",
      key,
      openDb: () => openMirrorDb(dbFile),
      loadState: async () => state,
      saveState: async (s) => void (state = s),
      unlocked: () => true,
      log: (t) => void logs.push(t),
    })
  const mirror = make()
  const rows = () => {
    const db = new Database(dbPath, { readonly: true })
    const out = db.query("SELECT * FROM env_secret ORDER BY name").all() as any[]
    db.close()
    return out
  }
  const entries = () => file.read((kdbx: any) => kdbx.entries())

  const first = await mirror.sync()
  const r1 = rows()
  const one = r1.find((r) => r.name === "MIRROR_ONE")
  check("an entry with a variable name becomes a global row in OpenCode's format", !!one && one.scope === "global" && one.scope_key === "global" && one.project_id === null && one.value === "kdbx-invented-value-1" && /^sec_[0-9a-f]{12}[0-9A-Za-z]{14}$/.test(one.id) && one.time_created === one.time_updated, one)
  check("a value of any length is mirrored (2 characters)", r1.find((r) => r.name === "MIRROR_TWO")?.value === "x2")
  check("a dangerous name is not mirrored, an entry without a name neither", !r1.some((r) => r.name === "PATH") && r1.length === 4, r1.map((r) => r.name))
  check("the project row was not touched, imported or read as global", (() => { const p = r1.find((r) => r.name === "PROJ_ONLY"); return p?.id === "sec_project_row" && p.value === "project-secret-value" && p.scope === "project" })())
  const e1 = await entries()
  const imported = e1.find((e: any) => e.fields["apex:env"] === "FROM_OPENCODE")
  check("a row only OpenCode had is imported as a new entry with its variable name", !!imported && imported.password === "oc-invented-value-1" && imported.name === "FROM_OPENCODE" && !e1.some((e: any) => e.name === "PROJ_ONLY"), e1.map((e: any) => e.name))
  check("the state holds fingerprints, never values", !JSON.stringify(state).includes("kdbx-invented") && !JSON.stringify(state).includes("oc-invented"))
  check("a sync that changed something says so", first?.changed === true)
  const quiet = await mirror.sync()
  check("a second sync changes nothing", quiet?.changed === false && rows().length === 4)

  // The entry changes in KeePass.
  await file.write((kdbx: any) => kdbx.set({ ...kdbx.get("one"), password: "kdbx-invented-value-2" }))
  await mirror.sync()
  check("a changed entry updates its row", rows().find((r) => r.name === "MIRROR_ONE")!.value === "kdbx-invented-value-2")
  check("and the row's id did not change", rows().find((r) => r.name === "MIRROR_ONE")!.id === one.id)

  // The row changes in OpenCode.
  const db = new Database(dbPath)
  db.query("UPDATE env_secret SET value = 'oc-invented-value-3', time_updated = ? WHERE name = 'FROM_OPENCODE'").run(Date.now() + 10)
  db.close()
  await mirror.sync()
  const after = (await entries()).find((e: any) => e.fields["apex:env"] === "FROM_OPENCODE")
  check("a changed row updates its entry", after?.password === "oc-invented-value-3")

  // Both change: the newest wins and nothing is lost.
  await file.write((kdbx: any) => kdbx.set({ ...kdbx.get("two"), password: "kdbx-newer-value" }))
  const db2 = new Database(dbPath)
  db2.query("UPDATE env_secret SET value = 'oc-older-value', time_updated = ? WHERE name = 'MIRROR_TWO'").run(Date.now() - 60_000)
  db2.close()
  await mirror.sync()
  const e2 = await entries()
  check("a conflict: the newest (the entry) wins in the row", rows().find((r) => r.name === "MIRROR_TWO")!.value === "kdbx-newer-value")
  check("and the losing value is kept as a new entry that no longer syncs", e2.some((e: any) => e.password === "oc-older-value" && e.name.includes("conflict") && !e.fields["apex:env"]), e2.map((e: any) => e.name))

  // Deletions never propagate.
  const db3 = new Database(dbPath)
  db3.query("DELETE FROM env_secret WHERE name = 'MIRROR_ONE'").run()
  db3.close()
  await mirror.sync()
  check("a row deleted in OpenCode: the entry stays and the row is not re-created", (await entries()).some((e: any) => e.name === "one") && !rows().some((r) => r.name === "MIRROR_ONE"))
  logs.length = 0
  await file.write((kdbx: any) => kdbx.set({ ...kdbx.get("one"), fields: {} }))
  await file.write((kdbx: any) => kdbx.set({ ...kdbx.get("two"), fields: {} }))
  await mirror.sync()
  check("an entry that lost its variable name: its row is kept", rows().some((r) => r.name === "MIRROR_TWO"))
  check("and so is a project row, still untouched", rows().find((r) => r.name === "PROJ_ONLY")?.id === "sec_project_row")

  // OpenCode changes the row while the sync is running; then the sync is made again.
  {
    await file.write((kdbx: any) => kdbx.set(rec("race", "RACE_VAR", "race-first-value")))
    await mirror.sync()
    const before = (await entries()).length
    await file.write((kdbx: any) => kdbx.set({ ...kdbx.get("race"), password: "race-kdbx-value" }))
    const racing = createMirror({
      file: { read: (run) => file.read(run), write: (run) => file.write(run) },
      group: "apex",
      key,
      openDb: async () => {
        const real = (await openMirrorDb(dbPath))!
        return {
          ...real,
          write: (actions, at) => {
            const other = new Database(dbPath)
            other.query("UPDATE env_secret SET value = 'race-opencode-value', time_updated = ? WHERE name = 'RACE_VAR'").run(Date.now() - 60_000)
            other.close()
            return real.write(actions, at)
          },
        }
      },
      loadState: async () => state,
      saveState: async (s) => void (state = s),
      unlocked: () => true,
      log: (t) => void logs.push(t),
    })
    const failedSync = await racing.sync()
    check("a row OpenCode changed during the sync is not overwritten", failedSync === undefined && rows().find((r) => r.name === "RACE_VAR")!.value === "race-opencode-value")
    await racing.sync()
    await mirror.sync()
    await mirror.sync()
    const copies = (await entries()).filter((e: any) => e.password === "race-opencode-value")
    check("made again: the newest value is in the row and the other one is kept exactly once", rows().find((r) => r.name === "RACE_VAR")!.value === "race-kdbx-value" && copies.length === 1 && (await entries()).length === before + 1, copies.map((c: any) => c.name))
  }

  // Turning it off and removing.
  await file.write((kdbx: any) => kdbx.set({ ...kdbx.get("one"), fields: { "apex:env": "MIRROR_ONE" }, password: "kdbx-invented-value-9" }))
  await mirror.sync()
  const db4 = new Database(dbPath)
  db4.query("UPDATE env_secret SET value = 'edited-in-opencode', time_updated = ? WHERE name = 'FROM_OPENCODE'").run(Date.now() + 5000)
  db4.close()
  const report = await mirror.removeMirrored()
  const left = rows().map((r) => r.name)
  check("removing deletes the rows apex mirrored that still hold the agreed value", report.removed.includes("MIRROR_ONE") && !left.includes("MIRROR_ONE"), report)
  check("a row changed in OpenCode since the last sync is kept and reported", report.kept.some((k) => k.name === "FROM_OPENCODE") && left.includes("FROM_OPENCODE"), report)
  check("rows apex did not mirror stay (the project row)", left.includes("PROJ_ONLY"))
  check("no .kdbx entry was deleted", (await entries()).length >= 5)

  // A table that is not there.
  const bare = join(dir, "bare.db")
  const b = new Database(bare)
  b.run("CREATE TABLE other (x)")
  b.close()
  const lonely = make(bare)
  const nothing = await lonely.sync()
  check("a database without the table: nothing is done", nothing === undefined)
  const odd = join(dir, "odd.db")
  const o = new Database(odd)
  o.run("CREATE TABLE env_secret (id text, name text, value text)")
  o.close()
  check("a table that lost columns: nothing is done", (await make(odd).sync()) === undefined)
  check("no table was created by the attempt", (() => { const x = new Database(bare, { readonly: true }); const n = x.query("SELECT count(*) AS n FROM sqlite_master WHERE name = 'env_secret'").get() as any; x.close(); return n.n === 0 })())
  check("a missing database file: nothing is done", (await make(join(dir, "absent.db")).sync()) === undefined)
  check("a locked store does nothing", (await createMirror({ file: { read: (r) => file.read(r), write: (r) => file.write(r) }, key, openDb: () => openMirrorDb(dbPath), loadState: async () => undefined, saveState: async () => undefined, unlocked: () => false }).sync()) === undefined)
} finally {
  rmSync(dir, { recursive: true, force: true })
}

console.log("settings")
{
  const d = apexConfigSchema.parse({})
  check("the mirror is off by default and global only", d.cred.env.mirror === false)
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed > 0 ? 1 : 0)
