/**
 * Project-only learned skills (2.4.15): a skill that belongs to one project is written to
 * <global dir>/project/<id>/skills/<id>/SKILL.md (OpenCode's overlay folder), never to the global store; apex loads
 * that folder itself when project_overlay is off. Existing skills are never moved.
 * Run: bun test/learn-project-skills.test.ts
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const L = await import(`${APEX}/learn.ts`)
const S = await import(`${APEX}/core/learn-store.ts`)
const P = await import(`${APEX}/core/project-config.ts`)

let passed = 0
let failed = 0
const check = (name: string, ok: boolean, detail = "") => {
  if (ok) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ""}`)
  }
}

const root = mkdtempSync(join(tmpdir(), "apex-learn-proj-"))
const store = join(root, "store")
const globalDir = join(root, "cfg", "opencode")
const ID = "abcdef0123456789abcdef0123456789abcdef01"
const NOW = Date.UTC(2026, 11, 23, 12, 0, 0)
const skillsDir = (id: string) => P.personalSkillsDir(globalDir, id)

try {
  console.log("## Where the folder is")
  check("the skills folder sits in OpenCode's overlay folder", skillsDir(ID) === join(globalDir, "project", ID, "skills"))
  check("no folder for no project or an unusable id", skillsDir("global") === undefined && skillsDir("scratch-1234") === undefined && skillsDir("../x") === undefined && skillsDir(undefined as never) === undefined)

  console.log("## Store: write, load, undo")
  const target = skillsDir(ID)!
  const written = S.writeLearnedSkill(store, { proposalID: "prop_1", id: "learned-review-migrations", description: "Review migrations", body: "Steps." }, NOW, target)
  check("written to the project's folder", written.path === join(target, "learned-review-migrations", "SKILL.md") && existsSync(written.path))
  check("NOT in the global store", !existsSync(join(store, "skills")))
  check("the ledger records where it went", S.readLedger(store).some((e: { op: string; path?: string }) => e.op === "skill-write" && e.path === written.path))
  const loaded = S.loadSkillsFromRoot(target)
  check("loadSkillsFromRoot reads it in the format OpenCode's loader reads (name, description, body)", loaded.length === 1 && loaded[0].id === "learned-review-migrations" && loaded[0].description === "Review migrations" && loaded[0].content.includes("Steps."))
  const text = readFileSync(written.path, "utf8")
  check("the file is a plain SKILL.md with name and description frontmatter", /^---\nname: learned-review-migrations\ndescription: Review migrations\n/.test(text))
  const again = S.writeLearnedSkill(store, { proposalID: "prop_2", id: "learned-review-migrations", description: "Review migrations", body: "Steps v2." }, NOW + 1, target)
  check("an update keeps the previous copy", again.created === false && again.backup !== undefined && existsSync(again.backup))
  const undo1 = S.rollbackSkill(store, "learned-review-migrations", NOW + 2)
  check("undo of an update restores the previous version in the project folder", undo1.ok && readFileSync(written.path, "utf8").includes("Steps.") && !readFileSync(written.path, "utf8").includes("v2"))
  const undo2 = S.rollbackSkill(store, "learned-review-migrations", NOW + 3)
  check("undo of the creation deletes the skill folder of the project", undo2.ok && !existsSync(join(target, "learned-review-migrations")))
  check("a global skill still writes to the store and undoes there", (() => {
    const w = S.writeLearnedSkill(store, { proposalID: "prop_3", id: "learned-global-one", description: "Global", body: "G." }, NOW + 4)
    const ok = w.path === join(store, "skills", "learned-global-one", "SKILL.md") && existsSync(w.path)
    const u = S.rollbackSkill(store, "learned-global-one", NOW + 5)
    return ok && u.ok && !existsSync(w.path)
  })())

  console.log("## Controller: scope project through the librarian pass")
  const deps = (over: Record<string, unknown> = {}) => {
    const log = { libPrompts: [] as string[], reloads: 0 }
    const d = {
      settings: { enabled: true, afterIdleMinutes: 10, minUserTurns: 6, minToolCalls: 12 },
      dir: store,
      now: () => NOW,
      schedule: () => 1,
      unschedule: () => {},
      timers: new Map(),
      requests: new Map(),
      watched: async () => true,
      resolveRoot: async (sid: string) => sid.replace("sess_", "root_"),
      activity: async () => ({ text: "[user] usa siempre la plantilla de migraciones\n[agent] ok", fresh: true, signalText: "", counts: { userTurns: 6, toolCalls: 0 }, cursor: "m1", pending: 0 }),
      saveCursor: () => {},
      busy: () => false,
      promptLibrarian: async (text: string) => {
        log.libPrompts.push(text)
        return "lib_1"
      },
      isAdvisor: () => false,
      isLibrarian: (sid: string) => sid === "lib_1",
      notify: async () => {},
      reloadSkills: async () => void log.reloads++,
      redact: (t: string) => t,
      redactActive: true,
      parcel: { read: () => ({ forms: [] }), add: () => {}, settleLearn: () => undefined, openLearnForms: () => [] },
      form: { create: async () => "frm_1", remote: async () => null },
      directory: "/proj",
      server: () => "http://s:4096",
      wiki: { dir: join(root, "wiki"), apply: false },
      projectId: ID,
      projectSkillsDir: skillsDir,
      ...over,
    }
    return { d, log }
  }
  const skillItem = (title: string, extra: Record<string, unknown> = {}) => ({
    type: "skill",
    title,
    body: "Use the migration template.",
    evidence: "«usa siempre la plantilla de migraciones»",
    action: "create",
    ...extra,
  })
  const pass = async (over: Record<string, unknown> = {}) => {
    const f = deps(over)
    const c = L.createLearnController(f.d)
    await c.fire("root_a")
    const id = /requestID=(learn_[0-9a-f-]+)/.exec(f.log.libPrompts[0] ?? "")?.[1] ?? ""
    return { ...f, c, id }
  }
  const stored = (title: string) => S.readProposals(store).find((p: { id: string; title: string }) => p.title === title && !p.id.startsWith("prop_prior_"))
  // 2.5.4 gate: a skill create needs 3 occurrences in 2+ sessions. Two earlier sightings in other sessions let it through.
  let seedN = 0
  const seenTwice = (title: string) =>
    S.addProposals(store, [{ id: `prop_prior_${++seedN}`, rootID: "root_x", type: "lesson", title, body: "B.", evidence: "«e»", confidence: "medium", flags: [], status: "discarded", createdAt: NOW - 2, updatedAt: NOW - 2, seen: [{ rootID: "root_y", at: NOW - 1 }] }])
  seenTwice("Project migration template")
  seenTwice("Global one")

  {
    const p = await pass()
    const out = await p.c.learn("lib_1", { requestID: p.id, items: [skillItem("Project migration template", { scope: "project" })] })
    const item = stored("Project migration template")
    check("a project-scope skill is queued with its scope and project", item?.scope === "project" && item?.projectId === ID, out)
    check("it is staged like any skill (needs the person's approval)", item.status === "staged")
    const approved = await p.c.approve("root_a", [item.id])
    const file = join(skillsDir(ID)!, "learned-project-migration-template", "SKILL.md")
    check("approved: written to the project's skills folder", existsSync(file), approved)
    check("approved: not in the global store", !existsSync(join(store, "skills", "learned-project-migration-template")))
    check("approved: skills are reloaded", p.log.reloads === 1)
    check("approved: the reply says it went to the project's skills", /project's own skills/.test(approved), approved)
  }
  {
    const p = await pass()
    await p.c.learn("lib_1", { requestID: p.id, items: [skillItem("Global one")] })
    const item = stored("Global one")
    check("without scope the skill is global (unchanged)", item?.scope === undefined && item?.projectId === undefined)
    await p.c.approve("root_a", [item.id])
    check("... and goes to the store", existsSync(join(store, "skills", "learned-global-one", "SKILL.md")))
  }
  {
    const p = await pass({ projectId: undefined })
    const out = await p.c.learn("lib_1", { requestID: p.id, items: [skillItem("No project here", { scope: "project" })] })
    const item = stored("No project here")
    check("scope project with no project of its own: stays global, with a note", item?.scope === undefined && /scope project ignored/.test(out), out)
  }
  {
    const p = await pass()
    await p.c.learn("lib_1", { requestID: p.id, items: [{ type: "lesson", title: "A lesson not a skill", body: "Rule.", evidence: "«usa siempre la plantilla de migraciones»", action: "create", target: "log", scope: "project" }] })
    check("scope only applies to skills", stored("A lesson not a skill")?.scope === undefined)
  }
  {
    // A queued project proposal whose folder cannot be resolved is never written to the global store.
    const p = await pass({ projectSkillsDir: () => undefined })
    S.addProposals(store, [{ id: "prop_lost", rootID: "root_a", type: "skill", title: "Lost folder", body: "B.", evidence: "«e»", confidence: "medium", flags: [], status: "queued", createdAt: NOW, updatedAt: NOW, scope: "project", projectId: ID }])
    p.c.stage("lib_1", { proposalID: "prop_lost", action: "create" })
    const out = await p.c.approve("root_a", ["prop_lost"])
    check("project folder unavailable: the skill is not written anywhere", !existsSync(join(store, "skills", "learned-lost-folder")) && /not written/.test(out), out)
  }

  console.log("## Existing global skills are not moved")
  const before = readdirSync(join(store, "skills")).sort()
  const x = await pass()
  void x
  check("the global store is untouched by loading or passes", JSON.stringify(readdirSync(join(store, "skills")).sort()) === JSON.stringify(before))
} finally {
  rmSync(root, { recursive: true, force: true })
}

console.log(`\n${passed} ok, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
