/**
 * core/open-work.ts: the note of the session's own subagents and background jobs after a compaction.
 * Run: bun test/open-work.test.ts
 */

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const W = await import(`${APEX}/core/open-work.ts`)

let passed = 0
let failed = 0
const check = (name: string, ok: boolean, detail?: unknown) => {
  if (ok) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.log(`  ✗ ${name}${detail === undefined ? "" : ` — ${JSON.stringify(detail)}`}`)
  }
}

const subagent = { kind: "subagent", status: "running", id: "job_1", sessionID: "ses_root", childSessionID: "ses_child", agent: "explore", description: "read the\n logs" }
const shell = { kind: "shell", status: "running", id: "job_2", sessionID: "ses_root", shellID: "sh_1", command: "npm run dev -- --port 3000" }

console.log("the note")
{
  check("nothing open: no note", W.openWorkNote([]) === undefined)
  check("completed or unknown jobs are not listed", W.openWorkNote([{ ...subagent, status: "completed" }, { kind: "mystery", status: "running" }]) === undefined)
  const note = W.openWorkNote([subagent, shell, { kind: "video", status: "running", id: "job_3", path: "/tmp/a.mp4" }, { kind: "codemode", status: "running", id: "job_4", title: "scan" }, { kind: "image", id: "job_5", path: "/tmp/i.png" }])
  check("one block that names each kind", /subagent explore \(session ses_child\): read the logs/.test(note) && /shell command \(job job_2\): npm run dev/.test(note) && /video generation/.test(note) && /code mode script \(job job_4\): scan/.test(note) && /image generation/.test(note), note)
  check("it says the context was compacted and not to duplicate", note.startsWith("[apex · open work] The context was just compacted.") && note.includes("do not start duplicates"))
  const many = W.openWorkNote(Array.from({ length: 25 }, (_, i) => ({ ...shell, id: `job_${i}` })))
  check("at most 20 items, then a count", many.split("\n").filter((l: string) => l.startsWith("- ")).length === 20 && many.includes("… and 5 more"))
  const long = W.openWorkNote([{ ...shell, command: "x".repeat(500) }])
  check("a long command is clipped", long.length < 600 && long.includes("…"))
}

console.log("reading the jobs")
{
  const paths: string[] = []
  const ok = await W.collectOpenWork(async (path: string) => (paths.push(path), { ok: true, json: { data: [subagent] } }), "ses_root")
  check("asks for the session's own running jobs", paths[0] === "/api/experimental/job?sessionID=ses_root&status=running", paths)
  check("builds the note from the data envelope", ok?.includes("ses_child") === true)
  check("a bare array works too", (await W.collectOpenWork(async () => ({ ok: true, json: [shell] }), "s"))?.includes("npm run dev") === true)
  check("unreadable: no note", (await W.collectOpenWork(async () => ({ ok: false }), "s")) === undefined)
  check("a failing request never throws", (await W.collectOpenWork(async () => { throw new Error("down") }, "s")) === undefined)
}

console.log("per-session state")
{
  W.flagForNote("ses_a")
  check("flag is taken once", W.takeFlag("ses_a") === true && W.takeFlag("ses_a") === false)
  W.setOpenWork("ses_a", "note")
  check("note is kept until cleared", W.openWorkFor("ses_a") === "note")
  W.clearOpenWork("ses_a")
  check("cleared", W.openWorkFor("ses_a") === undefined)
  W.setOpenWork("ses_a", "note")
  W.setOpenWork("ses_a", undefined)
  check("setting undefined removes it", W.openWorkFor("ses_a") === undefined)
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed > 0 ? 1 : 0)
