/** Invented memory for the move tests: every kind of file apex keeps, with the marks (sources, superseded) the recall reads. */
import { createHash } from "node:crypto"
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, statSync, utimesSync, writeFileSync } from "node:fs"
import { join } from "node:path"

export interface Side {
  readonly store: "apex" | "opencode"
  readonly wikiDir: string
  readonly skillsDir: string
}

export const put = (file: string, text: string, mtime?: number): void => {
  mkdirSync(join(file, ".."), { recursive: true })
  writeFileSync(file, text)
  if (mtime !== undefined) utimesSync(file, new Date(mtime), new Date(mtime))
}

export const sha = (data: string | Buffer): string => createHash("sha256").update(data).digest("hex")

/** Relative path → sha256 of every regular file under `root` (skipping lock folders and notes), for equality checks. */
export function tree(root: string, only?: (rel: string) => boolean): Record<string, string> {
  const out: Record<string, string> = {}
  const walk = (rel: string): void => {
    let names: string[] = []
    try {
      names = readdirSync(join(root, rel))
    } catch {
      return
    }
    for (const name of names.sort()) {
      if (name === ".wiki.lock" || name === ".moved-to.txt" || /\.apexmove-.*\.tmp$/.test(name)) continue
      const r = rel ? `${rel}/${name}` : name
      const info = lstatSync(join(root, r))
      if (info.isDirectory()) walk(r)
      else if (info.isFile() && (!only || only(r))) out[r] = sha(readFileSync(join(root, r)))
    }
  }
  walk("")
  return out
}

export const mtimes = (root: string, rels: string[]): Record<string, number> => Object.fromEntries(rels.map((r) => [r, Math.floor(statSync(join(root, r)).mtimeMs)]))

const DAY = 86_400_000
export const BASE_TIME = Date.UTC(2026, 10, 20, 12, 0)

/** Writes a full invented memory into `side`. `n` extra entities and log months for the big case. */
export function seed(side: Side, extra = 0): void {
  const w = side.wikiDir
  put(join(w, "entities", "_index.md"), "# Wiki index\nEntities: entities/<Name>.md, one page per entity. Update in place, never duplicate.\nSections: facts / prefers / avoid / links. Relations: [[Entity]]. Max 25 lines per page.\nLog: log/YYYY-MM.md, dated lessons with evidence. Append only.\nRules: no secrets, no credentials, no tokens. Evidence required.\n", BASE_TIME)
  put(join(w, "entities", "User.md"), "# User\n\n## facts\n- likes green tea ⟨src:user⟩\n- works from Lisbon ⟨src:user⟩\n\n## prefers\n- short answers ⟨src:approved⟩\n\n## avoid\n\n## links\n", BASE_TIME + DAY)
  put(join(w, "entities", "Atlas.md"), "# Atlas\n\n## facts\n- deploys with the blue pipeline ⟨src:agent⟩\n- old port was 8080 ⟨sup:port-change⟩ ⟨src:agent⟩\n- port is 9090 ⟨src:agent⟩\n- imported note ⟨src:claude:proj/a.md⟩\n\n## prefers\n\n## avoid\n\n## links\n- related: [[User]]\n", BASE_TIME + 2 * DAY)
  put(join(w, "log", "2026-11.md"), "# Log 2026-11\n\n## 2026-11-03 09:10 · Pin before promote\nPin the skill before promote.\nEvidence: «pin promote»\nSource: user · prop_aaaaaaaaaa\n\n## 2026-11-05 10:00 · Old trap\nThe cache key had a typo.\nSuperseded: 2026-11-18 fix\nSource: agent · prop_bbbbbbbbbb\n", BASE_TIME + 3 * DAY)
  put(join(w, "log", "2026-12.md"), "# Log 2026-12\n\n## 2026-12-01 08:00 · Rotate keys monthly\nSee the runbook.\nSource: approved · prop_cccccccccc\n", BASE_TIME + 4 * DAY)
  put(join(w, "orders.json"), `${JSON.stringify([{ id: "o1", topic: "style", instruction: "answer in Spanish", scope: "global", createdAt: 1 }, { id: "o2", topic: "demo", instruction: "use the demo folder", scope: "project", project: "/tmp/demo", createdAt: 2 }, { id: "o3", topic: "now", instruction: "only this session", scope: "session", rootID: "ses_x", createdAt: 3 }], null, 2)}\n`, BASE_TIME + 5 * DAY)
  put(join(w, ".history", "entities", "User.md.20261101-100000-000"), "# User\n\n## facts\n- likes tea ⟨src:user⟩\n", BASE_TIME)
  put(join(w, ".history", "orders.json.1700000000000"), "[]\n", BASE_TIME)
  put(join(w, ".import", "claude.json"), `${JSON.stringify({ version: 1, files: { "proj/a.md": { hash: "h", mtimeMs: 1, size: 5, name: "a", status: "active", writes: [{ path: "entities/Atlas.md", bullet: "- imported note ⟨src:claude:proj/a.md⟩" }] } } }, null, 2)}\n`, BASE_TIME)
  put(join(w, ".import", "sources.json"), `${JSON.stringify({ version: 1, files: {} })}\n`, BASE_TIME)
  put(join(side.skillsDir, "learned-deploy", "SKILL.md"), "---\nname: learned-deploy\ndescription: Deploy the service\nlearned: true\n---\n1. build\n2. push\n", BASE_TIME)
  put(join(side.skillsDir, "learned-deploy", "notes.txt"), "extra file next to the skill\n", BASE_TIME)
  put(join(side.skillsDir, "learned-backup", "SKILL.md"), "---\nname: learned-backup\ndescription: Backup\nlearned: true\n---\nrun the backup\n", BASE_TIME)
  for (let i = 0; i < extra; i++) {
    put(join(w, "entities", `Topic${String(i).padStart(5, "0")}.md`), `# Topic${i}\n\n## facts\n- fact ${i} about widget${i % 97} ⟨src:agent⟩\n- second fact ${i} with gadget${i % 53}\n\n## prefers\n\n## avoid\n\n## links\n- related: [[User]]\n`, BASE_TIME + (i % 300) * DAY / 10)
    if (i % 20 === 0) put(join(w, ".history", "entities", `Topic${String(i).padStart(5, "0")}.md.20261101-100000-000`), `# Topic${i}\n\n## facts\n- older fact ${i}\n`, BASE_TIME)
  }
  for (let m = 0; m < Math.min(24, Math.floor(extra / 100)); m++) {
    const month = `2025-${String((m % 12) + 1).padStart(2, "0")}`
    if (!existsSync(join(w, "log", `${month}.md`))) put(join(w, "log", `${month}.md`), `# Log ${month}\n\n## ${month}-02 10:00 · Lesson ${m}\nbody ${m}\nSource: agent · prop_${String(m).padStart(10, "0")}\n`, BASE_TIME)
  }
}

export function sides(root: string): { apex: Side; opencode: Side } {
  return {
    apex: { store: "apex", wikiDir: join(root, "state", "opencode", "apex", "wiki"), skillsDir: join(root, "state", "opencode", "apex", "learn", "skills") },
    opencode: { store: "opencode", wikiDir: join(root, "data", "opencode", "files", "memory"), skillsDir: join(root, "config", "opencode", "skills") },
  }
}
