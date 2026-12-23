/**
 * core/shell-live.ts: the commands of a session tree and their output, read from a byte offset.
 * Real files in a temp shell directory; the redactor and the session facts are fakes of the plugin's side.
 * Run: bun test/shell-live.test.ts
 */
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const L = await import(`${APEX}/core/shell-live.ts`)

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

const base = mkdtempSync(join(tmpdir(), "apex-shell-live-"))
const root = join(base, "data", "opencode", "shell")
const project = join(root, "prj_a")
mkdirSync(project, { recursive: true })
const enc = (text: string) => Buffer.from(text, "utf8")
let counter = 0
const newFile = (content: string | Buffer = ""): string => {
  const file = join(project, `sh_${String(++counter).padStart(12, "0")}ABC.out`)
  writeFileSync(file, content)
  return file
}

console.log("escapes and carriage returns")
{
  check("colours go", L.stripEscapes("\x1b[31mred\x1b[0m ok") === "red ok")
  check("cursor moves and erase go", L.stripEscapes("a\x1b[2K\x1b[1Gb\x1b[?25l") === "ab")
  check("OSC title with BEL and with ST", L.stripEscapes("\x1b]0;title\x07x\x1b]8;;http://a\x1b\\y") === "xy")
  check("a lone ESC and a cut sequence leave nothing", L.stripEscapes("a\x1b") === "a" && L.stripEscapes("a\x1b[31") === "a")
  check("8-bit CSI and C1 controls go", L.stripEscapes("a\u009b31mb\u0085c") === "abc")
  check("other control characters go, tab and newline stay", L.stripEscapes("a\x00b\x07c\x7fd\te\nf") === "abcd\te\nf")
  check("backspace erases the character before it", L.stripEscapes("ab\bc") === "ac" && L.stripEscapes("\bx") === "x")
  check("a progress bar keeps its last state", L.renderLines("10%\r50%\r100%\ndone\n") === "100%\ndone\n")
  check("CRLF is a plain newline", L.renderLines("a\r\nb\r\r\nc\n") === "a\nb\nc\n")
  check("a frame that clears the line (ESC[2K then CR) keeps the last text", L.renderLines("work\r\x1b[2Kdone\n") === "done\n")
  const noise = Buffer.alloc(4000)
  for (let i = 0; i < noise.length; i++) noise[i] = i % 7 === 0 ? 0x1b : (i * 131) % 256
  const rendered = L.renderWindow(noise, true).text
  check("random bytes: no escape or control character survives", !/[\x00-\x08\x0b-\x1f\x7f\u0080-\u009f]/.test(rendered))
}

console.log("a window of bytes")
{
  const a = L.renderWindow(enc("one\ntwo\nthr"), false)
  check("only complete lines leave; the rest is held", a.text === "one\ntwo\n" && a.partial === "" && a.consumed === 8, a)
  const b = L.renderWindow(enc("one\ntwo\nthr"), true)
  check("at the end the last line is released", b.text === "one\ntwo\nthr" && b.consumed === 11, b)
  const c = L.renderWindow(enc("a\n10%\r50%\r9"), false)
  check("a progress frame shows as the partial line; the unfinished frame is held", c.text === "a\n" && c.partial === "50%" && c.consumed === 10, c)
  const d = L.renderWindow(enc("abc\r"), false)
  check("a trailing carriage return waits (it may be the start of CRLF)", d.text === "" && d.partial === "" && d.consumed === 0, d)
  const bytes = enc("é\n日本")
  const e = L.renderWindow(bytes.subarray(0, bytes.length - 1), false)
  check("UTF-8 cut in the middle: nothing half-decoded", e.text === "é\n" && !e.text.includes("\ufffd"), e)
  const f = L.renderWindow(enc("start\n-----BEGIN RSA PRIVATE KEY-----\nMIIabc\n"), false)
  check("an open key block is held whole", f.text === "start\n" && f.consumed === 6, f)
  const g = L.renderWindow(enc("start\n-----BEGIN RSA PRIVATE KEY-----\nMIIabc\n-----END RSA PRIVATE KEY-----\nafter\n"), false)
  check("a closed key block goes", g.text.includes("-----END") && g.consumed === g.text.length, g)
  const slow = L.renderWindow(enc("-----BEGIN PRIVATE KEY-----\nMIIabc\nMIIdef\n"), false)
  check("a key block still being written is held when it starts the window too", slow.text === "" && slow.partial === "" && slow.consumed === 0, slow)
  const endless = L.renderWindow(enc(`-----BEGIN X-----\n${"abcdefg\n".repeat(L.HOLD_MAX / 4)}`), false)
  check("a block that never closes does not stop the reader", endless.consumed > 0, endless.consumed)
  const token = `token=${"s3cr3t".repeat(10)}`
  let whole = 0
  for (let pad = 200; pad < 320; pad++) {
    const cut = L.renderWindow(enc(`${"x,".repeat(L.HOLD_MAX)}${token},${"y,".repeat(pad)}`), false)
    if (!cut.text.includes("token=") || cut.text.includes(token)) whole++
  }
  check("the cut of a very long line never falls inside a token", whole === 120, whole)
  const h = L.renderWindow(enc(`${"x".repeat(L.HOLD_MAX + 100)}`), false)
  check("a huge unfinished line is released in pieces, keeping a tail", h.text.length === L.HOLD_MAX + 100 - L.HOLD_KEEP && h.consumed === h.text.length, [h.text.length, h.consumed])
  check("an empty window", L.renderWindow(enc(""), false).consumed === 0 && L.renderWindow(enc(""), true).text === "")
}

console.log("reading the file")
{
  const file = newFile("alpha\nbeta\n")
  const first = await L.readOutput({ file, root, ended: false })
  check("first read, whole small file", first.ok && first.reply.text === "alpha\nbeta\n" && first.reply.next === 11 && first.reply.size === 11 && first.reply.from === 0 && !first.reply.done, first)
  appendFileSync(file, "gam")
  const second = await L.readOutput({ file, root, offset: 11, ended: false })
  check("continuing: the unfinished line is held, next stays at its start", second.ok && second.reply.text === "" && second.reply.next === 11 && second.reply.size === 14, second)
  appendFileSync(file, "ma\n")
  const third = await L.readOutput({ file, root, offset: 11, ended: false })
  check("then it arrives whole", third.ok && third.reply.text === "gamma\n" && third.reply.next === 17, third)
  const idle = await L.readOutput({ file, root, offset: 17, ended: false })
  check("nothing new: empty reply, same offset, not done", idle.ok && idle.reply.text === "" && idle.reply.next === 17 && !idle.reply.done)
  const ended = await L.readOutput({ file, root, offset: 17, ended: true })
  check("ended and caught up: done", ended.ok && ended.reply.done)
  appendFileSync(file, "no newline at the end")
  const last = await L.readOutput({ file, root, offset: 17, ended: true })
  check("ended: the last unfinished line is released, then done", last.ok && last.reply.text === "no newline at the end" && last.reply.done, last)
  const gone = await L.readOutput({ file: join(project, "sh_00000000ffffX.out"), root, ended: false })
  check("a file that does not exist is `gone`", !gone.ok && gone.reason === "gone", gone)
}

console.log("a big file starts near its end")
{
  const lines: string[] = []
  for (let i = 0; i < 60_000; i++) lines.push(`line ${String(i).padStart(6, "0")} with some padding to make it longer`)
  const text = `${lines.join("\n")}\n`
  const file = newFile(text)
  const size = Buffer.byteLength(text)
  const start = performance.now()
  const read = await L.readOutput({ file, root, ended: true })
  const took = performance.now() - start
  check(`${(size / 1e6).toFixed(1)} MB file: the first read is near the end`, read.ok && read.reply.from > size - L.TAIL_BYTES - 200 && read.reply.skipped === read.reply.from && read.reply.from > 0, read.ok && read.reply)
  check("it starts at a line, not in the middle of one", read.ok && /^line \d{6} with/.test(read.reply.text) && read.reply.text.endsWith("longer\n"))
  check("it reaches the end and says so", read.ok && read.reply.next === size && read.reply.done)
  check("and it is quick", took < 250, took)
  const behind = await L.readOutput({ file, root, offset: 100, ended: true })
  check("a reader far behind jumps to the tail and is told how much it missed", behind.ok && behind.reply.from > size - L.TAIL_BYTES - 200 && behind.reply.skipped > 1_000_000, behind.ok && behind.reply.skipped)
  const mid = await L.readOutput({ file, root, offset: size - 200_000, ended: true })
  check("a reader a little behind reads on page by page", mid.ok && mid.reply.from === size - 200_000 && mid.reply.skipped === 0 && !mid.reply.done && mid.reply.next > mid.reply.from && mid.reply.next - mid.reply.from <= L.READ_CAP, mid.ok && mid.reply)
}

console.log("reads in pieces add up to the whole")
{
  // Growing a file in odd pieces (split inside characters, escapes and CRLF) and reading between pieces gives the same
  // text as rendering the whole file at once.
  const whole =
    "héllo wörld\n\x1b[32mgreen\x1b[0m line\r\n10%\r20%\r30%\rdone 日本語\nlast progress 1\rlast progress 2\n" +
    "-----BEGIN PRIVATE KEY-----\nAAAA\nBBBB\n-----END PRIVATE KEY-----\nend with no newline"
  const bytes = enc(whole)
  let seed = 7
  const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff
  for (let round = 0; round < 40; round++) {
    const file = newFile("")
    let at = 0
    let offset = 0
    let out = ""
    while (at < bytes.length) {
      const step = 1 + Math.floor(rnd() * 9)
      appendFileSync(file, bytes.subarray(at, Math.min(bytes.length, at + step)))
      at += step
      const read = await L.readOutput({ file, root, offset, ended: false })
      if (!read.ok) break
      out += read.reply.text
      offset = read.reply.next
    }
    for (let i = 0; i < 4; i++) {
      const read = await L.readOutput({ file, root, offset, ended: true })
      if (!read.ok) break
      out += read.reply.text
      offset = read.reply.next
      if (read.reply.done) break
    }
    if (out !== L.renderLines(whole)) {
      check(`round ${round}: same text as the whole file`, false, { out, want: L.renderLines(whole) })
      break
    }
    if (round === 39) check("40 random growths: same text as the whole file, nothing lost or doubled", true)
  }
}

console.log("what a file may be")
{
  check("an output file of the shell directory", (await L.checkOutputFile(newFile("x"), root)).ok)
  const outside = join(base, "outside.out")
  writeFileSync(outside, "secret")
  check("a path outside the shell directory", !(await L.checkOutputFile(outside, root)).ok)
  check("a name that is not an output name", !(await L.checkOutputFile((() => { const f = join(project, "notes.txt"); writeFileSync(f, "x"); return f })(), root)).ok)
  check("a path with ..", !(await L.checkOutputFile(join(project, "..", "..", "sh_000000000001.out"), root)).ok)
  const link = join(project, "sh_00000000aaaaLINK.out")
  symlinkSync(outside, link)
  const viaLink = await L.checkOutputFile(link, root)
  check("a link to a file outside", !viaLink.ok, viaLink)
  const innerLink = join(project, "sh_00000000bbbbLINK.out")
  symlinkSync(newFile("inside"), innerLink)
  check("a link even inside the directory", !(await L.checkOutputFile(innerLink, root)).ok)
  const otherDir = join(base, "elsewhere")
  mkdirSync(otherDir)
  const planted = join(otherDir, "sh_00000000cccc.out")
  writeFileSync(planted, "x")
  symlinkSync(otherDir, join(root, "prj_link"))
  check("a project folder that is a link out", !(await L.checkOutputFile(join(root, "prj_link", "sh_00000000cccc.out"), root)).ok)
  check("a directory in place of the file", !(await L.checkOutputFile((() => { const d = join(project, "sh_00000000dddd.out"); mkdirSync(d); return d })(), root)).ok)
  check("not a string or with NUL", !(await L.checkOutputFile("", root)).ok && !(await L.checkOutputFile("/x\0y.out", root)).ok)
  check("the default directory follows XDG_DATA_HOME", L.shellDirectory({ XDG_DATA_HOME: "/d" }, "/h") === "/d/opencode/shell" && L.shellDirectory({}, "/h") === "/h/.local/share/opencode/shell")
  const readOutside = await L.readOutput({ file: outside, root, ended: false })
  check("readOutput refuses it too", !readOutside.ok)
}

console.log("the registry and the events")
{
  const clock = { now: 1_000_000 }
  const registry = new L.ShellRegistry(() => clock.now)
  const info = (id: string, extra: object = {}) => ({ id, status: "running", command: `cmd ${id}`, file: join(project, `${id}.out`), metadata: { sessionID: "ses_a" }, time: { started: clock.now }, ...extra })
  const started = L.applyEvent(registry, { type: "shell.created", data: { info: info("sh_000000000001") } })
  check("created: a running record tied to its session", started?.change === "started" && started.rec.sessionID === "ses_a" && started.rec.status === "running")
  clock.now += 3000
  const exited = L.applyEvent(registry, { type: "shell.exited", data: { id: "sh_000000000001", exit: 3, status: "exited" } })
  check("exited: code, status and time", exited?.change === "ended" && exited.rec.exit === 3 && exited.rec.ended === clock.now)
  registry.upsert(info("sh_000000000001"))
  check("a late `running` list never revives an ended command", registry.get("sh_000000000001")?.status === "exited")
  check("an exit for a command never seen is ignored", L.applyEvent(registry, { type: "shell.exited", data: { id: "sh_0000000000ff", exit: 0, status: "exited" } }) === undefined)
  check("a command with no session is kept but not tied", L.recOf({ id: "sh_000000000002", file: "/x.out", command: "x" })?.sessionID === undefined)
  check("an info without id or file is no record", L.recOf({ id: "nope" }) === undefined && L.recOf({ id: "sh_1", file: 4 }) === undefined)
  registry.upsert(info("sh_000000000003"))
  const del = L.applyEvent(registry, { type: "shell.deleted", data: { id: "sh_000000000003" } })
  check("deleted while running: ended as stopped", del?.rec.status === "killed" && del.rec.ended !== undefined)
  clock.now += L.ENDED_KEEP_MS + 1
  registry.upsert(info("sh_000000000004"))
  check("ended commands leave the list after 15 minutes, running stay", registry.all().map((r: any) => r.id).join() === "sh_000000000004")
  const big = new L.ShellRegistry(() => clock.now)
  for (let i = 0; i < L.REGISTRY_CAP + 30; i++) {
    const id = `sh_${String(i).padStart(12, "0")}`
    big.upsert(info(id, { time: { started: clock.now + i } }))
    if (i < L.REGISTRY_CAP + 20) big.exited(id, "exited", 0)
  }
  check("the registry is capped; running ones are never dropped", (big as any).recs.size <= L.REGISTRY_CAP + 10 && big.all().filter((r: any) => r.status === "running").length === 10, (big as any).recs.size)
}

console.log("the methods")
{
  const tree: Record<string, { rootID: string; agent?: string; projectID?: string }> = {
    ses_root: { rootID: "ses_root", agent: "build", projectID: "prj_a" },
    ses_child: { rootID: "ses_root", agent: "explore", projectID: "prj_a" },
    ses_other: { rootID: "ses_other", agent: "build", projectID: "prj_a" },
    ses_foreign: { rootID: "ses_root", agent: "build", projectID: "prj_b" },
  }
  const mask = (text: string) => text.replaceAll("SECRETVALUE123", "[SECRET:1]")
  let redact: (text: string) => string | undefined = mask
  const registry = new L.ShellRegistry()
  const mine = newFile("hello\n")
  const childFile = newFile("from the child\n")
  const otherFile = newFile("other tree\n")
  const put = (id: string, file: string, sessionID: string | undefined, command: string) =>
    registry.upsert({ id, status: "running", command, file, metadata: sessionID ? { sessionID } : {}, time: { started: Date.now() } })
  put("sh_a00000000001", mine, "ses_root", "echo hello; sleep 9 # token SECRETVALUE123")
  put("sh_a00000000002", childFile, "ses_child", "make")
  put("sh_a00000000003", otherFile, "ses_other", "other tree")
  put("sh_a00000000004", mine, undefined, "unowned")
  put("sh_a00000000005", mine, "ses_foreign", "other project")
  let runningCalls = 0
  const handlers = L.shellLiveHandlers({
    registry,
    root,
    session: async (id: string) => tree[id],
    running: async () => {
      runningCalls++
      return []
    },
    redact: (text: string) => redact(text),
  })
  const list = await handlers["shell.list"]({ sessionID: "ses_root" })
  const ids = (list.commands as any[]).map((c) => c.id).sort()
  check("the list holds the tree's commands, this session's and its subagents'", ids.join() === "sh_a00000000001,sh_a00000000002", ids)
  check("each row says whose it is", (list.commands as any[]).find((c) => c.id === "sh_a00000000002").own === false && (list.commands as any[]).find((c) => c.id === "sh_a00000000002").agent === "explore")
  check("the command text is redacted", !JSON.stringify(list).includes("SECRETVALUE123") && JSON.stringify(list).includes("[SECRET:1]"))
  check("bytes come from the file", (list.commands as any[]).find((c) => c.id === "sh_a00000000001").bytes === 6)
  const fromChild = await handlers["shell.list"]({ sessionID: "ses_child" })
  check("asking from a subagent shows the same tree", (fromChild.commands as any[]).length === 2 && fromChild.rootID === "ses_root")
  check("running list asked once for two quick calls", runningCalls === 1, runningCalls)
  check("no session: invalid; unknown session", (await handlers["shell.list"]({})).code === "invalid" && (await handlers["shell.list"]({ sessionID: "ses_nope" })).code === "unknown-session")

  const read = await handlers["shell.read"]({ sessionID: "ses_root", id: "sh_a00000000002" })
  check("a subagent's command can be read from the parent", read.text === "from the child\n" && read.status === "running", read)
  check("another tree's command: unknown", (await handlers["shell.read"]({ sessionID: "ses_root", id: "sh_a00000000003" })).code === "unknown-command")
  check("a command with no session: unknown", (await handlers["shell.read"]({ sessionID: "ses_root", id: "sh_a00000000004" })).code === "unknown-command")
  check("a command of another project: unknown", (await handlers["shell.read"]({ sessionID: "ses_root", id: "sh_a00000000005" })).code === "unknown-command")
  check("an id that is not a command, or a path", (await handlers["shell.read"]({ sessionID: "ses_root", id: "../../etc/passwd" })).code === "unknown-command" && (await handlers["shell.read"]({ sessionID: "ses_root", id: join(project, "x.out") })).code === "unknown-command")
  check("missing fields", (await handlers["shell.read"]({ sessionID: "ses_root" })).code === "invalid")
  check("a path in the input is ignored", (await handlers["shell.read"]({ sessionID: "ses_root", id: "sh_a00000000002", file: "/etc/passwd", path: "/etc/passwd" })).text === "from the child\n")

  // A secret split between two reads.
  const splitFile = newFile("")
  put("sh_a00000000006", splitFile, "ses_root", "echo")
  appendFileSync(splitFile, "line one\ntoken=SECRET")
  const part1 = await handlers["shell.read"]({ sessionID: "ses_root", id: "sh_a00000000006" })
  check("the half of a secret is not shown", part1.text === "line one\n" && !JSON.stringify(part1).includes("SECRET"), part1)
  appendFileSync(splitFile, "VALUE123 end\nnext\n")
  const part2 = await handlers["shell.read"]({ sessionID: "ses_root", id: "sh_a00000000006", offset: part1.next })
  check("the whole line comes masked", part2.text === "token=[SECRET:1] end\nnext\n" && !JSON.stringify(part2).includes("SECRETVALUE123"), part2)
  // A progress frame that ends on a secret.
  appendFileSync(splitFile, "pct 5\rpct SECRETVALUE123\rpct 7")
  const bar = await handlers["shell.read"]({ sessionID: "ses_root", id: "sh_a00000000006", offset: part2.next })
  check("the progress line is redacted too", bar.partial === "pct [SECRET:1]" && !JSON.stringify(bar).includes("SECRETVALUE123"), bar)

  // Ended command.
  registry.exited("sh_a00000000006", "exited", 0)
  const fin = await handlers["shell.read"]({ sessionID: "ses_root", id: "sh_a00000000006", offset: bar.next })
  check("after the exit the rest is released and the command is done, with its exit code", fin.text === "pct 7" && fin.done === true && fin.exit === 0 && fin.status === "exited", fin)

  redact = () => undefined
  const none = await handlers["shell.read"]({ sessionID: "ses_root", id: "sh_a00000000002" })
  check("no redactor: no output leaves", none.code === "no-redactor" && none.text === undefined, none)
  check("no redactor: no command text either", (await handlers["shell.list"]({ sessionID: "ses_root" })).code === "no-redactor")
}

rmSync(base, { recursive: true, force: true })
console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed > 0 ? 1 : 0)
