/**
 * The permission record (core/permission-record.ts), fed by a fake bus: one line per published request with how it ended
 * and how long it took, the reason a hook noted (queued per key, replaced within one evaluation, cleared when the request is
 * decided), `gone` inferred when the call or the turn ends (not for a background job), a correcting line when a reply comes
 * after `gone`, the real writer (append, 0600, trim, failures), no content in the file or in `apex_stats`, bounded maps.
 * Run: bun test/permission-record.test.ts
 */

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const rec = await import(`${APEX}/core/permission-record.ts`)
const { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync, existsSync } = await import("node:fs")
const { tmpdir } = await import("node:os")
const { join } = await import("node:path")

let passed = 0
let failed = 0
const check = (name: string, ok: boolean, detail: unknown = "") => {
  if (ok) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.log(`  ✗ ${name}${detail === "" ? "" : ` ${JSON.stringify(detail).slice(0, 400)}`}`)
  }
}

const dir = mkdtempSync(join(tmpdir(), "apex-permission-record-"))
let fileNo = 0
const freshFile = () => join(dir, `record-${++fileNo}.jsonl`)
const lines = (file: string): Record<string, unknown>[] =>
  existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)) : []
const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms))

/** A fake bus: events go to the record in order, as the grants subscription sends them. */
function bus(file: string, kindOf: (id: string) => Promise<string> = async () => "root", extra: Record<string, unknown> = {}) {
  const options = { file, kindOf, ...extra }
  return {
    options,
    asked: (id: string, more: Record<string, unknown> = {}, created = 1_000) =>
      rec.recordPermissionEvent({ type: "permission.asked", created, data: { id, sessionID: "ses_a", action: "browse_click", resources: ["https://x"], source: { type: "tool", messageID: "msg_1", id: `call_${id}` }, ...more } }, options),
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

console.log("a kindOf that never settles")
{
  rec.resetRecord()
  const file = freshFile()
  const b = bus(file, () => new Promise(() => {}), { kindWaitMs: 40 })
  const started = Date.now()
  b.asked("per_hang")
  b.replied("per_hang", "once")
  await rec.recordWritten()
  const got = lines(file)
  check("the line is written as unknown after the wait, not held for ever", got.length === 1 && got[0]?.kind === "unknown" && Date.now() - started < 2_000)
  check("the default wait is a few seconds", rec.KIND_WAIT_MS === 3_000)
}

console.log("asked, then gone (inferred)")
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

console.log("gone, then a reply: a correcting line, counted once")
{
  rec.resetRecord()
  const file = freshFile()
  const b = bus(file)
  b.asked("per_late", {}, 1_000)
  b.send("session.execution.succeeded", { sessionID: "ses_a" }, 1_200)
  b.replied("per_late", "once", 90_000)
  await rec.recordWritten()
  const got = lines(file)
  check("two lines: the inferred gone, then the real end", got.length === 2 && got[0]?.end === "gone" && got[1]?.end === "once")
  check("the correcting line: its ms from the original ask, marked as replacing gone", got[1]?.ms === 89_000 && got[1]?.replaces === "gone" && got[1]?.goneMs === 200)
  const summary = rec.summarizeRecord(rec.parseRecord(readFileSync(file, "utf8")))
  check("the summary counts that request once, under its real end", summary.requests === 1 && summary.ends.once === 1 && summary.ends.gone === 0 && summary.corrected === 1)
  check("the fast gone is taken back out of the fast count", summary.fast === 0 && summary.fastActions.length === 0)
  b.replied("per_late", "once", 91_000)
  await rec.recordWritten()
  check("a second late reply writes nothing", lines(file).length === 2 && rec.recordSizes().gone === 0)
}

console.log("a Code Mode script in the background")
{
  rec.resetRecord()
  const file = freshFile()
  const b = bus(file)
  b.send("session.tool.success", { sessionID: "ses_a", id: "call_exec", metadata: { jobID: "job_1" } }, 1_100)
  b.asked("per_bg", { source: { type: "tool", messageID: "msg_1", id: "call_exec" } }, 1_200)
  b.send("session.tool.success", { sessionID: "ses_a", id: "call_exec", metadata: { jobID: "job_1" } }, 1_300)
  check("a success with metadata.jobID does not close the call's request", rec.recordSizes().open === 1)
  b.send("session.execution.succeeded", { sessionID: "ses_a" }, 1_400)
  check("the end of the turn does not close it either", rec.recordSizes().open === 1)
  b.replied("per_bg", "always", 60_000)
  await rec.recordWritten()
  const got = lines(file)
  check("the person's later reply is the one line", got.length === 1 && got[0]?.end === "always" && got[0]?.ms === 58_800)
  b.asked("per_bg2", { source: { type: "tool", messageID: "msg_1", id: "call_exec" } }, 70_000)
  b.send("session.deleted", { sessionID: "ses_a" }, 70_500)
  check("a deleted session closes it all the same", rec.recordSizes().open === 0)
}

console.log("the reason noted in a hook")
{
  rec.resetRecord()
  const file = freshFile()
  const b = bus(file)
  const source = { type: "tool", messageID: "msg_1", id: "call_per_r" }
  const evaluation = { sessionID: "ses_a", source, action: "browse_click", resources: ["https://x"], effect: "ask" }
  rec.notePermissionReason(evaluation, "safe-default")
  rec.notePermissionReason(evaluation, "filtered-action")
  rec.notePermissionReason({ sessionID: "ses_a", source: { id: "call_unrelated" }, action: "browse_click", resources: ["https://x"] }, "muted")
  check("one evaluation leaves one note", rec.recordSizes().notes === 2)
  b.asked("per_r")
  b.replied("per_r", "once")
  b.asked("per_n", { source: { type: "tool", messageID: "msg_1", id: "call_per_n" } })
  b.replied("per_n", "once")
  await rec.recordWritten()
  const got = lines(file)
  check("the last reason of the evaluation lands on the entry", got[0]?.reason === "filtered-action")
  check("a request with no note is none", got[1]?.reason === "none")
  check("a note is taken once", rec.recordSizes().notes === 1)
  let threw = false
  try {
    rec.notePermissionReason({} as never, "timeout")
    rec.notePermissionReason({ sessionID: "s", action: "a", resources: [1, null] as never, source: null }, "timeout")
    rec.notePermissionReason(null as never, "timeout")
    rec.clearPermissionReason(null as never)
    rec.clearPermissionReason({} as never)
  } catch {
    threw = true
  }
  check("noting and clearing never throw on odd input", !threw)
  const frozen = Object.freeze({ sessionID: "ses_f", action: "shell", resources: Object.freeze(["ls"]), effect: "ask" as const })
  const before = JSON.stringify(frozen)
  rec.notePermissionReason(frozen, "safe-default")
  rec.clearPermissionReason(frozen)
  check("noting and clearing do not touch the event (a frozen one works, effect unchanged)", JSON.stringify(frozen) === before && frozen.effect === "ask")
}

console.log("two requests with the same key keep their own reasons")
{
  rec.resetRecord()
  const file = freshFile()
  const b = bus(file)
  // Two calls of one Code Mode program: the same parent source id, the same action and resources.
  const shared = { type: "tool", messageID: "msg_1", id: "call_parent" }
  const first = { sessionID: "ses_a", source: shared, action: "browse_click", resources: ["https://x"], effect: "ask" }
  const second = { sessionID: "ses_a", source: shared, action: "browse_click", resources: ["https://x"], effect: "ask" }
  rec.notePermissionReason(first, "safe-default")
  rec.notePermissionReason(second, "safe-default")
  rec.notePermissionReason(second, "timeout")
  b.asked("per_s1", { source: shared })
  b.asked("per_s2", { source: shared })
  b.replied("per_s1", "once")
  b.replied("per_s2", "reject")
  await rec.recordWritten()
  const got = lines(file)
  check("each request has its own evaluation's reason", got[0]?.reason === "safe-default" && got[1]?.reason === "timeout", got)
  // An evaluation that ends up allowed is never published: its note goes, the other one stays.
  const allowed = { sessionID: "ses_a", source: shared, action: "browse_click", resources: ["https://x"], effect: "ask" }
  const asked = { sessionID: "ses_a", source: shared, action: "browse_click", resources: ["https://x"], effect: "ask" }
  rec.notePermissionReason(allowed, "safe-default")
  rec.notePermissionReason(asked, "filtered-action")
  rec.clearPermissionReason(allowed)
  b.asked("per_s3", { source: shared })
  b.replied("per_s3", "once")
  await rec.recordWritten()
  check("a cleared note does not wait for a later request", lines(file)[2]?.reason === "filtered-action" && rec.recordSizes().notes === 0)
}

console.log("the real writer")
{
  rec.resetRecord()
  const nested = join(dir, "missing", "deeper", "record.jsonl")
  await rec.appendRecordLine(nested, '{"n":1}')
  check("a missing folder is created", lines(nested).length === 1)
  check("the file is created with mode 0600", (statSync(nested).mode & 0o777) === 0o600)
  const together = join(dir, "together.jsonl")
  const lineOf = (who: string, i: number) => JSON.stringify({ who, i, pad: "x".repeat(200) })
  await Promise.all([
    Promise.all(Array.from({ length: 150 }, (_, i) => rec.appendRecordLine(together, lineOf("a", i)))),
    Promise.all(Array.from({ length: 150 }, (_, i) => rec.appendRecordLine(together, lineOf("b", i)))),
  ])
  let torn = 0
  const raw = readFileSync(together, "utf8").split("\n").filter(Boolean)
  for (const line of raw) {
    try {
      JSON.parse(line)
    } catch {
      torn++
    }
  }
  check("two writers at once: no lost or torn line", raw.length === 300 && torn === 0, { lines: raw.length, torn })
  const big = join(dir, "big.jsonl")
  writeFileSync(big, Array.from({ length: rec.MAX_LINES + rec.TRIM_MARGIN }, (_, i) => JSON.stringify({ n: i })).join("\n") + "\n")
  await rec.appendRecordLine(big, JSON.stringify({ n: "last" }))
  const trimmed = lines(big)
  check("over the cap by the margin: trimmed to the newest 2,000", trimmed.length === rec.MAX_LINES && trimmed[trimmed.length - 1]?.n === "last" && trimmed[0]?.n === rec.TRIM_MARGIN + 1)
  check("the trimmed file keeps mode 0600 and leaves no tmp file", (statSync(big).mode & 0o777) === 0o600 && !readdirSync(dir).some((name) => name.endsWith(".tmp")))
  const small = join(dir, "small.jsonl")
  writeFileSync(small, Array.from({ length: rec.MAX_LINES + 5 }, (_, i) => JSON.stringify({ n: i })).join("\n") + "\n")
  await rec.appendRecordLine(small, JSON.stringify({ n: "x" }))
  check("within the margin: only appended", lines(small).length === rec.MAX_LINES + 6)
  const locked = join(dir, "locked")
  mkdirSync(locked)
  chmodSync(locked, 0o500)
  let rejected = false
  try {
    await rec.appendRecordLine(join(locked, "record.jsonl"), "{}")
  } catch {
    rejected = true
  }
  const root = typeof process.getuid === "function" && process.getuid() === 0
  check("a read-only folder: the writer itself fails", rejected || root)
  const b = bus(join(locked, "record.jsonl"))
  let threw = false
  try {
    b.asked("per_ro")
    b.replied("per_ro", "once")
    await rec.recordWritten()
  } catch {
    threw = true
  }
  check("a read-only folder: the record swallows it", !threw)
  chmodSync(locked, 0o700)
}

console.log("no content in the file or in apex_stats")
{
  rec.resetRecord()
  const file = freshFile()
  const b = bus(file)
  const CANARY = "CANARY-7f3e-permission-record"
  b.asked("per_c", { sessionID: `ses_${CANARY}`, resources: [`/home/u/${CANARY}`, `rm -rf ${CANARY}`], message: `${CANARY} message`, metadata: { note: CANARY }, save: [CANARY], source: { type: "tool", messageID: CANARY, id: `call_${CANARY}` } })
  b.asked("per_c2", { action: `rm -rf /${CANARY}` })
  rec.recordPermissionEvent({ type: "permission.replied", created: 1_100, data: { sessionID: `ses_${CANARY}`, requestID: "per_c", reply: "once" } }, b.options)
  b.replied("per_c2", "once", 1_200)
  await rec.recordWritten()
  const text = readFileSync(file, "utf8")
  const summary = rec.summarizeRecord(rec.parseRecord(text))
  const rendered = rec.renderRecord(summary)
  check("the canary (resources, message, session id, call id, action) is not in the file", lines(file).length === 2 && !text.includes(CANARY))
  check("an action that is not a plain name is written as (other)", lines(file)[1]?.action === rec.OTHER_ACTION)
  check("the canary is not in apex_stats", !JSON.stringify(summary).includes(CANARY) && !rendered.join("\n").includes(CANARY))
  check("on read, an action that is not a plain name is (other)", rec.parseRecord(`{"action":"${CANARY} x","end":"once","ms":1}\n`)[0]?.action === rec.OTHER_ACTION)
}

console.log("apex_stats summary")
{
  const make = (action: string, end: string, ms: number, reason = "none") => ({ action, end, reason, ms })
  const summary = rec.summarizeRecord([make("browse_click", "once", 200), make("browse_click", "once", 300), make("shell", "once", 9_000), make("edit", "gone", 100), make("shell", "reject", 20_000)])
  check("by how they ended", summary.ends.once === 3 && summary.ends.gone === 1 && summary.ends.reject === 1 && summary.requests === 5)
  check("fast ones and the top actions among them", summary.fast === 3 && summary.fastOnce === 2 && summary.fastActions[0]?.action === "browse_click" && summary.fastActions[0]?.count === 2)
  const rendered = rec.renderRecord(summary)
  check("two short lines", rendered.length === 2 && rendered[0]!.includes("once=3") && rendered[0]!.includes("gone (inferred)=1") && rendered[1]!.includes("browse_click=2"))
  check("nothing while empty", rec.renderRecord(rec.summarizeRecord([])).length === 0)
  check("a missing file reads as empty", (await rec.readRecordSummary(join(dir, "missing.jsonl"))).requests === 0)
  const odd = rec.parseRecord(['{"action":"a","end":"__proto__","reason":"constructor","ms":5}', '{"action":"b","end":"maybe","reason":"toString","ms":9000}', '{"action":"c","ms":"x"}', "not json"].join("\n"))
  const oddSummary = rec.summarizeRecord(odd)
  check("unknown end and reason codes count as other", odd.length === 2 && oddSummary.ends.other === 2 && oddSummary.reasons.other === 2 && Object.keys(oddSummary.ends).length === 5)
  check("and are never used as keys from the file", !Object.prototype.hasOwnProperty.call(oddSummary.ends, "__proto__") && !Object.prototype.hasOwnProperty.call(oddSummary.reasons, "constructor"))
}

console.log("a writer that throws")
{
  rec.resetRecord()
  const file = freshFile()
  let calls = 0
  const b = bus(file, async () => "root", {
    writer: async () => {
      calls++
      throw new Error("disk full")
    },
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
  const b = bus(file, async () => "root", { writer: async () => {} })
  for (let i = 0; i < rec.OPEN_MAX + 200; i++) b.asked(`per_many_${i}`, { source: undefined })
  check("open requests stay under the cap", rec.recordSizes().open <= rec.OPEN_MAX)
  for (let i = 0; i < rec.REASONS_MAX + 200; i++) rec.notePermissionReason({ sessionID: "ses_n", action: `t${i}`, resources: [] }, "safe-default")
  check("noted keys stay under the cap", rec.recordSizes().reasons <= rec.REASONS_MAX)
  for (let i = 0; i < rec.NOTES_PER_KEY + 20; i++) rec.notePermissionReason({ sessionID: "ses_q", action: "same", resources: [] }, "safe-default")
  check("notes per key stay under their cap", rec.recordSizes().notes <= rec.REASONS_MAX - 1 + rec.NOTES_PER_KEY)
  for (let i = 0; i < rec.GONE_MAX + 100; i++) {
    b.asked(`per_gone_${i}`, { sessionID: "ses_g", source: { type: "tool", messageID: "m", id: `call_g${i}` } })
    b.send("session.tool.failed", { sessionID: "ses_g", id: `call_g${i}` })
  }
  check("tombstones stay under the cap", rec.recordSizes().gone <= rec.GONE_MAX)
  for (let i = 0; i < rec.BACKGROUND_MAX + 100; i++) b.send("session.tool.success", { sessionID: "ses_bg", id: `call_bg${i}`, metadata: { jobID: `job_${i}` } })
  check("background calls stay under the cap", rec.recordSizes().background <= rec.BACKGROUND_MAX)
  const later = Date.now() + rec.OPEN_TTL_MS + 1
  rec.recordPermissionEvent({ type: "session.tool.success", created: later, data: { sessionID: "ses_x", id: "c" } }, b.options, later)
  const sizes = rec.recordSizes()
  check("past the time limit: open requests, tombstones and background calls are dropped", sizes.open === 0 && sizes.gone === 0 && sizes.background === 0, sizes)
  await rec.recordWritten()
}

rmSync(dir, { recursive: true, force: true })
console.log(`\n${passed} ok, ${failed} failures`)
if (failed) process.exit(1)