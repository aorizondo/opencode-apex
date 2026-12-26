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

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed > 0 ? 1 : 0)
