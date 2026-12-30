/**
 * The permission record (core/permission-record.ts), fed by a fake bus: one line per published request with how it ended
 * and how long it took, the reason a hook noted, `gone` when the tool stops waiting, the 2,000-line cap, no content in the
 * file or in `apex_stats`, a writer that throws, and bounded process maps.
 * Run: bun test/permission-record.test.ts
 */

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const rec = await import(`${APEX}/core/permission-record.ts`)
const { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } = await import("node:fs")
const { tmpdir } = await import("node:os")
const { join } = await import("node:path")

let passed = 0
let failed = 0
const check = (name: string, ok: boolean) => {
  if (ok) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.log(`  ✗ ${name}`)
  }
}

const dir = mkdtempSync(join(tmpdir(), "apex-permission-record-"))
let fileNo = 0
const freshFile = () => join(dir, `record-${++fileNo}.jsonl`)
const lines = (file: string): Record<string, unknown>[] =>
  existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)) : []

/** A fake bus: events go to the record in order, as the grants subscription sends them. */
function bus(file: string, kindOf: (id: string) => Promise<string> = async () => "root", writer?: unknown) {
  const options = { file, kindOf, ...(writer ? { writer } : {}) }
  return {
    asked: (id: string, extra: Record<string, unknown> = {}, created = 1_000) =>
      rec.recordPermissionEvent({ type: "permission.asked", created, data: { id, sessionID: "ses_a", action: "browse_click", resources: ["https://x"], source: { type: "tool", messageID: "msg_1", id: `call_${id}` }, ...extra } }, options),
    replied: (id: string, reply: string, created = 1_350) =>
      rec.recordPermissionEvent({ type: "permission.replied", created, data: { sessionID: "ses_a", requestID: id, reply } }, options),
    send: (type: string, data: Record<string, unknown>, created = 2_000) => rec.recordPermissionEvent({ type, created, data }, options),
  }
}

console.log("asked, then replied")
{
  rec.resetRecord()
  const file = freshFile()
  const b = bus(file)
  b.asked("per_1")
  b.replied("per_1", "once")
  await rec.recordWritten()
  const got = lines(file)
  check("one line", got.length === 1)
  check("the reply kind and the milliseconds", got[0]?.end === "once" && got[0]?.ms === 350)
  check("names and numbers: action, kind, required, reason", got[0]?.action === "browse_click" && got[0]?.kind === "root" && got[0]?.required === false && got[0]?.reason === "none")
  check("nothing stays open", rec.recordSizes().open === 0)
  b.replied("per_1", "once")
  await rec.recordWritten()
  check("a second reply for the same request adds nothing", lines(file).length === 1)
}

console.log("required and the session kind")
{
  rec.resetRecord()
  const file = freshFile()
  const b = bus(file, async () => "child")
  b.asked("per_req", { metadata: { required: true } })
  b.replied("per_req", "reject", 5_000)
  const c = bus(file, async () => {
    throw new Error("no session")
  })
  c.asked("per_unk", {}, 6_000)
  c.replied("per_unk", "always", 6_010)
  await rec.recordWritten()
  const got = lines(file)
  check("required and child are kept", got[0]?.required === true && got[0]?.kind === "child" && got[0]?.end === "reject" && got[0]?.ms === 4_000)
  check("a session that cannot be read is unknown", got[1]?.kind === "unknown" && got[1]?.end === "always")
}

console.log("asked, then gone")
{
  rec.resetRecord()
  const file = freshFile()
  const b = bus(file)
  b.asked("per_g1")
  b.asked("per_g2", { source: { type: "tool", messageID: "msg_1", id: "call_other" } })
  b.send("session.tool.failed", { sessionID: "ses_a", id: "call_per_g1" }, 1_800)
  await rec.recordWritten()
  let got = lines(file)
  check("the call's end closes its request as gone", got.length === 1 && got[0]?.end === "gone" && got[0]?.ms === 800)
  check("another call's request stays open", rec.recordSizes().open === 1)
  b.send("session.tool.success", { sessionID: "ses_b", id: "call_other" })
  check("the same call id in another session does not close it", rec.recordSizes().open === 1)
  b.send("session.execution.interrupted", { sessionID: "ses_a", reason: "user" }, 3_000)
  await rec.recordWritten()
  got = lines(file)
  check("the end of the session's turn closes the rest as gone", got.length === 2 && got[1]?.end === "gone" && got[1]?.ms === 2_000 && rec.recordSizes().open === 0)
  b.asked("per_standalone", { source: undefined })
  b.send("session.execution.succeeded", { sessionID: "ses_a" })
  check("a request with no tool source waits for a reply", rec.recordSizes().open === 1)
  b.replied("per_standalone", "once")
  await rec.recordWritten()
  check("and its reply closes it", lines(file).length === 3 && rec.recordSizes().open === 0)
}

console.log("the reason noted in a hook")
{
  rec.resetRecord()
  const file = freshFile()
  const b = bus(file)
  const source = { type: "tool", messageID: "msg_1", id: "call_per_r" }
  rec.notePermissionReason({ sessionID: "ses_a", source, action: "browse_click", resources: ["https://x"] }, "safe-default")
  rec.notePermissionReason({ sessionID: "ses_a", source, action: "browse_click", resources: ["https://x"] }, "filtered-action")
  rec.notePermissionReason({ sessionID: "ses_a", source: { id: "call_unrelated" }, action: "browse_click", resources: ["https://x"] }, "muted")
  b.asked("per_r")
  b.replied("per_r", "once")
  b.asked("per_n", { source: { type: "tool", messageID: "msg_1", id: "call_per_n" } })
  b.replied("per_n", "once")
  await rec.recordWritten()
  const got = lines(file)
  check("the last reason noted lands on the entry", got[0]?.reason === "filtered-action")
  check("a request with no note is none", got[1]?.reason === "none")
  check("a note is taken once", rec.recordSizes().reasons === 1)
  let threw = false
  try {
    rec.notePermissionReason({} as never, "timeout")
    rec.notePermissionReason({ sessionID: "s", action: "a", resources: [1, null] as never, source: null }, "timeout")
  } catch {
    threw = true
  }
  check("noting never throws on odd input", !threw)
}

console.log("the 2,000-line cap")
{
  const file = freshFile()
  writeFileSync(file, Array.from({ length: 1_990 }, (_, i) => JSON.stringify({ n: i })).join("\n") + "\n")
  await rec.writeRecordLines(file, Array.from({ length: 25 }, (_, i) => JSON.stringify({ n: 10_000 + i })))
  const got = lines(file)
  check("at most 2,000 lines", got.length === rec.MAX_LINES)
  check("the oldest are dropped, the newest kept", got[0]?.n === 15 && got[got.length - 1]?.n === 10_024)
}

console.log("no content in the file or in apex_stats")
{
  rec.resetRecord()
  const file = freshFile()
  const b = bus(file)
  const CANARY = "CANARY-7f3e-permission-record"
  b.asked("per_c", { resources: [`/home/u/${CANARY}`, `rm -rf ${CANARY}`], message: `${CANARY} message`, metadata: { note: CANARY }, save: [CANARY] })
  b.replied("per_c", "once", 1_100)
  await rec.recordWritten()
  const text = readFileSync(file, "utf8")
  const summary = rec.summarizeRecord(rec.parseRecord(text))
  const rendered = rec.renderRecord(summary)
  check("the canary is not in the file", text.length > 0 && !text.includes(CANARY))
  check("the canary is not in apex_stats", !JSON.stringify(summary).includes(CANARY) && !rendered.join("\n").includes(CANARY))
  check("an action that is not a plain name is not summarised", rec.parseRecord(`{"action":"${CANARY} x","end":"once","ms":1}\n`).length === 0)
}

console.log("apex_stats summary")
{
  const at = 1
  const make = (action: string, end: string, ms: number) => ({ at, action, kind: "root", required: false, reason: "none", end, ms })
  const summary = rec.summarizeRecord([make("browse_click", "once", 200), make("browse_click", "once", 300), make("shell", "once", 9_000), make("edit", "gone", 100), make("shell", "reject", 20_000)])
  check("by how they ended", summary.ends.once === 3 && summary.ends.gone === 1 && summary.ends.reject === 1 && summary.requests === 5)
  check("fast ones and the top actions among them", summary.fast === 3 && summary.fastOnce === 2 && summary.fastActions[0]?.action === "browse_click" && summary.fastActions[0]?.count === 2)
  const rendered = rec.renderRecord(summary)
  check("two short lines", rendered.length === 2 && rendered[0]!.includes("once=3") && rendered[1]!.includes("browse_click=2"))
  check("nothing while empty", rec.renderRecord(rec.summarizeRecord([])).length === 0)
  check("a missing file reads as empty", (await rec.readRecordSummary(join(dir, "missing.jsonl"))).requests === 0)
}

console.log("a writer that throws")
{
  rec.resetRecord()
  const file = freshFile()
  let calls = 0
  const b = bus(file, async () => "root", async () => {
    calls++
    throw new Error("disk full")
  })
  let threw = false
  try {
    b.asked("per_w")
    b.replied("per_w", "once")
    await rec.recordWritten()
  } catch {
    threw = true
  }
  check("does not propagate", !threw && calls === 1)
  const ok = bus(file)
  ok.asked("per_w2")
  ok.replied("per_w2", "once")
  await rec.recordWritten()
  check("the next write still goes through", lines(file).length === 1)
}

console.log("bounded maps")
{
  rec.resetRecord()
  const file = freshFile()
  const b = bus(file)
  for (let i = 0; i < rec.OPEN_MAX + 200; i++) b.asked(`per_many_${i}`, { source: undefined })
  check("open requests stay under the cap", rec.recordSizes().open <= rec.OPEN_MAX)
  for (let i = 0; i < rec.REASONS_MAX + 200; i++) rec.notePermissionReason({ sessionID: "ses_n", action: `t${i}`, resources: [] }, "safe-default")
  check("noted reasons stay under the cap", rec.recordSizes().reasons <= rec.REASONS_MAX)
  const later = Date.now() + rec.OPEN_TTL_MS + 1
  rec.recordPermissionEvent({ type: "session.tool.success", created: later, data: { sessionID: "ses_x", id: "c" } }, { file, kindOf: async () => "root" }, later)
  check("requests open past the time limit are dropped", rec.recordSizes().open === 0)
  await rec.recordWritten()
  check("and leave no line", lines(file).length === 0)
}

rmSync(dir, { recursive: true, force: true })
console.log(`\n${passed} ok, ${failed} failures`)
if (failed) process.exit(1)