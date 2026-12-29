/**
 * Live output view, the pure part shared by Desktop and the TUI (gui/live-output-model.ts).
 * Run: bun test/wb-live-output-model.test.ts
 */
import * as M from "../gui/live-output-model.js"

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

const row = (id: string, extra: object = {}) => ({ id, command: `cmd ${id}`, sessionID: "ses_a", agent: "build", own: true, status: "running", started: 1000, bytes: 10, ...extra })

console.log("the list")
{
  const commands = M.commandsOf({ commands: [row("a"), row("b", { own: false, agent: "explore", status: "exited", exit: 2, ended: 4000 }), { id: 3 }, "x", row("c", { agent: null, bytes: null })] })
  check("rows that lack what the view needs are dropped", commands.map((c) => c.id).join() === "a,b,c")
  check("an unknown status counts as running; a missing agent stays null", M.commandsOf({ commands: [row("a", { status: "weird" })] })[0]?.status === "running" && commands[2]?.agent === null)
  check("not a reply: empty", M.commandsOf(undefined).length === 0 && M.commandsOf({ error: "x" }).length === 0)
  check("the picked command stays while listed", M.pickCommand(commands, "b") === "b")
  check("else the running command of this session", M.pickCommand(commands, "gone") === "a")
  check("else any running one, else the newest", M.pickCommand([{ ...commands[1]!, own: false }, { ...commands[2]!, own: false }], undefined) === "c" && M.pickCommand([commands[1]!], undefined) === "b")
  check("nothing listed: nothing picked", M.pickCommand([], "a") === undefined)
}

console.log("reading")
{
  let buffer = M.emptyBuffer("a")
  buffer = M.applyRead(buffer, { text: "one\ntwo\n", partial: "thr", next: 8, size: 11, skipped: 0, done: false })
  check("text appends, the partial line is shown after it", M.shown(buffer) === "one\ntwo\nthr" && buffer.next === 8 && !buffer.done)
  buffer = M.applyRead(buffer, { text: "three\n", partial: "", next: 14, size: 14, skipped: 0, done: true })
  check("the partial is replaced, not kept", M.shown(buffer) === "one\ntwo\nthree\n" && buffer.done && buffer.next === 14)
  const skipped = M.applyRead(M.emptyBuffer("b"), { text: "tail\n", partial: "", next: 100, size: 100, skipped: 5_000_000, done: false })
  check("skipped bytes are said once, in the text", /^… 5 MB not shown/.test(skipped.text) && skipped.text.endsWith("tail\n") && skipped.trimmed, skipped.text)
  const failed1 = M.applyRead(buffer, { error: "the output file is gone", code: "gone" })
  check("an error keeps the text and says why", failed1.error === "the output file is gone" && failed1.text === buffer.text && !M.shouldRead(M.commandsOf({ commands: [row("a")] })[0], failed1))
  check("no answer is an error, not a throw", M.applyRead(buffer, undefined, "en").error !== undefined)
  check("a good read clears the error", M.applyRead(failed1, { text: "x\n", partial: "", next: 20, size: 20 }).error === undefined)
  let big = M.emptyBuffer("c")
  for (let i = 0; i < 30; i++) big = M.applyRead(big, { text: `${"x".repeat(9999)}\n`, partial: "", next: i, size: 0 })
  check("the view keeps at most MAX_CHARS, cut at a line", big.text.length <= M.MAX_CHARS && big.text.endsWith("\n") && big.trimmed && big.text.length % 10000 === 0, big.text.length)
  check("a draw shows the tail and says the rest is in Copy", M.drawText(big, 30_000, "en").startsWith("… earlier output not shown") && M.shown(big).length === big.text.length)
  check("reading continues while the command runs or has more to give", M.shouldRead(M.commandsOf({ commands: [row("a")] })[0], M.emptyBuffer("a")) && !M.shouldRead(undefined, M.emptyBuffer("a")) && !M.shouldRead(M.commandsOf({ commands: [row("a")] })[0], { ...M.emptyBuffer("a"), done: true }))
}

console.log("labels")
{
  const [running, exited, killed, timeout] = M.commandsOf({ commands: [row("a"), row("b", { status: "exited", exit: 2, ended: 4000, own: false, agent: "explore" }), row("c", { status: "killed", ended: 2000 }), row("d", { status: "timeout", ended: 61_000 })] })
  check("running time comes from the server's clock", M.statusLabel(running!, 13_000, "en") === "Running · 12 s" && M.statusLabel(running!, 13_000, "es") === "En marcha · 12 s")
  check("exit code and duration", M.statusLabel(exited!, 99_000, "en") === "Failed (code 2) · 3 s" && M.statusLabel(exited!, 99_000, "es") === "Falló (código 2) · 3 s" && M.statusLabel({ ...exited!, exit: 0 }, 0, "en") === "Finished · 3 s" && M.problemLabel(exited!, "en") === "Failed (code 2)" && M.problemLabel(running!, "en") === "")
  check("stopped and timed out", M.statusLabel(killed!, 0, "en") === "Stopped · 1 s" && M.statusLabel(timeout!, 0, "en") === "Timed out · 1 min")
  check("a subagent's command names its agent", M.commandLine(exited!, 0, 80, "en").startsWith("explore · Failed (code 2)") && !M.commandLine(running!, 13_000, 80, "en").includes("build") && M.ownerLabel(exited!, "es") === "Subagente explore" && M.ownerLabel(running!, "es") === "Esta sesión")
  check("long lines are cut with an ellipsis", M.commandLine({ ...running!, command: "x".repeat(300) }, 0, 60).length === 60)
  check("sizes", M.bytesLabel(12, "en") === "12 B" && M.bytesLabel(2048, "en") === "2 kB" && M.bytesLabel(1500, "es") === "1,5 kB" && M.bytesLabel(5_000_000, "en") === "5 MB" && M.bytesLabel(null) === "–")
  check("Copy has the command and the output", M.copyText(running, { ...M.emptyBuffer("a"), text: "out\n", partial: "par" }) === "$ cmd a\nout\npar")
}

console.log("auto open")
{
  const ev = { rootID: "ses_root", sessionID: "ses_child", id: "sh_1", change: "started", autoOpen: true }
  check("opens for a command that started in the tree shown, when asked", M.opensView(ev, "ses_root")?.id === "sh_1")
  check("not when the person did not ask", M.opensView({ ...ev, autoOpen: false }, "ses_root") === undefined)
  check("not for an end, nor another tree, nor an unknown tree", M.opensView({ ...ev, change: "ended" }, "ses_root") === undefined && M.opensView(ev, "ses_other") === undefined && M.opensView(ev, undefined) === undefined)
  check("not for garbage", M.opensView(undefined, "x") === undefined && M.opensView({ autoOpen: true, change: "started" }, "x") === undefined)
}

console.log("follow")
{
  const rows = M.commandsOf({ commands: [{ id: "a", command: "a", sessionID: "s", own: true, status: "exited", started: 1000, exit: 0, ended: 2000, bytes: 1 }, { id: "b", command: "b", sessionID: "s", own: true, status: "running", started: 3000, bytes: 1 }] })
  check("the newest is the last one started", M.newestOf(rows) === "b" && M.newestOf([]) === undefined)
  check("following: a store that was never set gives null, not undefined (the panel stopped drawing in 2.4.43)", M.followOn(true, null) === true && M.followOn(false, null) === false && M.followOn(true, {} as never) === true)
check("following: the config value, or the person's choice made under that same value", M.followOn(true, undefined) === true && M.followOn(false, undefined) === false && M.followOn(true, { base: true, follow: false }) === false && M.followOn(true, { base: false, follow: false }) === true)
  check("a hand pick of an older command pauses; the newest resumes", M.pausedByPick(rows, "a") === true && M.pausedByPick(rows, "b") === false)
  const fresh = [...rows, { ...rows[1]!, id: "c", started: 5000, command: "c" }]
  check("following: a command that starts becomes the one shown", M.shownAfterList({ commands: fresh, picked: "a", known: ["a", "b"], follow: true, paused: false }) === "c")
  check("not following: the picked command stays", M.shownAfterList({ commands: fresh, picked: "a", known: ["a", "b"], follow: false, paused: false }) === "a")
  check("hand pick (paused): a new command does not move the view", M.shownAfterList({ commands: fresh, picked: "a", known: ["a", "b"], follow: true, paused: true }) === "a")
  check("scrolled up (paused for now): nothing moves", M.shownAfterList({ commands: fresh, picked: "b", known: ["a", "b"], follow: true, paused: true }) === "b")
  check("opening: the newest is shown while following", M.shownAfterList({ commands: rows, picked: undefined, known: [], follow: true, paused: false }) === "b")
  check("a picked command that ended is kept", M.shownAfterList({ commands: rows, picked: "a", known: ["a", "b"], follow: true, paused: false }) === "a")
}

console.log("auto open rules")
{
  const states = ["closed", "listed", "selected", "visible"] as const
  // Every combination: state x region open x narrow x opened for the session.
  const expect = (state: string, regionOpen: boolean, narrow: boolean, openedFor: boolean): string => {
    if (state === "selected" || state === "visible" || openedFor) return "none"
    if (!regionOpen) return narrow ? "background" : "open"
    return state === "closed" ? "background" : "none"
  }
  let all = true
  for (const state of states) for (const regionOpen of [false, true]) for (const narrow of [false, true]) for (const openedFor of [false, true]) {
    const got = M.autoOpenDue({ state, regionOpen, narrow, openedFor })
    if (got !== expect(state, regionOpen, narrow, openedFor)) all = false
  }
  check("every combination of state, region, narrow and session follows the rule table", all)
  check("region closed, wide window: open (selected, nothing covered)", M.autoOpenDue({ state: "closed", regionOpen: false, narrow: false, openedFor: false }) === "open")
  check("region closed, narrow window: background only", M.autoOpenDue({ state: "closed", regionOpen: false, narrow: true, openedFor: false }) === "background")
  check("region open, our tab closed: background", M.autoOpenDue({ state: "closed", regionOpen: true, narrow: false, openedFor: false }) === "background")
  check("region open with another panel selected: nothing (never select over it)", M.autoOpenDue({ state: "listed", regionOpen: true, narrow: false, openedFor: false }) === "none")
  check("our panel on screen: never called again", M.autoOpenDue({ state: "selected", regionOpen: true, narrow: false, openedFor: false }) === "none" && M.autoOpenDue({ state: "visible", regionOpen: false, narrow: false, openedFor: false }) === "none")
  check("once per session: after an open, a closed or hidden panel is not reopened", M.autoOpenDue({ state: "closed", regionOpen: false, narrow: false, openedFor: true }) === "none" && M.autoOpenDue({ state: "closed", regionOpen: true, narrow: false, openedFor: true }) === "none")
  check("background is the only option that keeps a narrow view", M.AUTO_OPEN_OPTIONS.background === true)
}

console.log("follow button")
{
  const press = (following: boolean, paused: boolean) => M.followPress({ following, paused })
  const off = press(true, false)
  check("following and not paused: a press turns it off, keeps the pick, stores the choice", off.follow === false && off.paused === false && off.jump === false && off.storeChoice === true)
  const resume = press(true, true)
  check("paused: a press resumes (pause cleared, newest shown) and does not touch the stored choice", resume.follow === true && resume.paused === false && resume.jump === true && resume.storeChoice === false)
  const resumeOff = press(false, true)
  check("paused while the choice is off: resumes and stores it on", resumeOff.follow === true && resumeOff.jump === true && resumeOff.storeChoice === true)
  const on = press(false, false)
  check("not following: a press turns it on, shows the newest, stores the choice", on.follow === true && on.jump === true && on.storeChoice === true && on.paused === false)
}

console.log("resume target and first look")
{
  const mk = (id: string, status: "running" | "exited", started: number) => ({ id, command: id, sessionID: "s", agent: null, own: true, status, started, bytes: 0 }) as M.LiveCommand
  const list = [mk("old-run", "running", 1000), mk("new-end", "exited", 9000), mk("mid-run", "running", 5000)]
  check("resume: the newest running one", M.resumeTarget(list) === "mid-run")
  check("resume: else the newest", M.resumeTarget([mk("a", "exited", 1), mk("b", "exited", 2)]) === "b" && M.resumeTarget([]) === undefined)
  check("first look: what is live, not the newest of all", M.shownAfterList({ commands: list, picked: undefined, known: [], follow: true, paused: false }) === "old-run")
  check("first look with nothing running: the newest", M.shownAfterList({ commands: [mk("a", "exited", 1), mk("b", "exited", 2)], picked: undefined, known: [], follow: true, paused: false }) === "b")
  check("a command that starts afterwards follows the newest of the new ones", M.shownAfterList({ commands: [...list, mk("late", "running", 12000)], picked: "old-run", known: ["old-run", "new-end", "mid-run"], follow: true, paused: false }) === "late")
}

console.log("scroll mark and picks")
{
  check("scrolled up in a long output", M.readingAfterScroll(false, { fy: 0.4, maxY: 900 }) === true)
  check("back at the bottom", M.readingAfterScroll(true, { fy: 1, maxY: 900 }) === false)
  check("nothing to scroll clears the mark (the stuck case)", M.readingAfterScroll(true, { fy: 0, maxY: 0 }) === false)
  check("no position given: the mark stays", M.readingAfterScroll(true, {}) === true)
  // The stuck case end to end: scrolled up in a long output, then a short command is picked, then a new command must follow.
  const mk = (id: string, started: number) => ({ id, command: id, sessionID: "s", agent: null, own: true, status: "running", started, bytes: 0 }) as M.LiveCommand
  const before = [mk("long", 1000), mk("short", 2000)]
  let scrolled = M.readingAfterScroll(false, { fy: 0.3, maxY: 500 })
  const pick = M.pickState(before, "short")
  scrolled = pick.scrolledUp
  const after = [...before, mk("next", 3000)]
  check("after a pick the mark is gone and a new command is followed", scrolled === false && M.shownAfterList({ commands: after, picked: "short", known: ["long", "short"], follow: true, paused: pick.paused }) === "next")
  check("picking the newest resumes; an older one pauses", M.pickState(before, "short").paused === false && M.pickState(before, "long").paused === true)
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed > 0 ? 1 : 0)
