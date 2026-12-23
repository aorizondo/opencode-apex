/**
 * The daemon's Piper process (daemon/piper.ts, the route in daemon/voice.ts) and its pure helpers (core/voice/piper.ts):
 * one process, loopback only, a reduced environment, idle stop, restart, and the notices. A fake process and a fake
 * fetch stand in for Piper; nothing here needs Piper installed.
 * Run: bun test/wb-voice-piper.test.ts
 */
import { createPiperManager, piperEnvOf, type PidFile, type PiperChild, type PiperDeps, type PiperManager, type PiperRequest } from "../daemon/piper.js"
import { createVoiceRoute, type PiperSource } from "../daemon/voice.js"
import { PIPER_NOTICE, expandHome, lengthScaleOf, piperDataDirs, piperUrl, piperVoiceFor, piperVoiceInvalid, piperVoiceName, piperVoicePaths, piperVoicesAmbiguous } from "../core/voice/piper.js"
import { pcmFmt, wavWith } from "../core/voice/speech.js"
import { base64ToBytes } from "../core/voice/engine.js"

let passed = 0
let failed = 0
const check = (name: string, ok: boolean, detail: unknown = "") => {
  if (ok) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.log(`  ✗ ${name}`, detail)
  }
}

const WAV = wavWith(pcmFmt(22050), new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]))
const SECRET_TEXT = "la clave del proyecto es naranja-7731"

class FakeChild implements PiperChild {
  code: number | null = null
  tail = ""
  err: string | undefined
  readonly signals: string[] = []
  constructor(readonly pid: number | undefined) {}
  exitCode(): number | null {
    return this.code
  }
  stderrTail(): string {
    return this.tail
  }
  spawnError(): string | undefined {
    return this.err
  }
  kill(signal: "SIGTERM" | "SIGKILL"): void {
    this.signals.push(signal)
    this.code = signal === "SIGTERM" ? 143 : 137
  }
}

interface Harness {
  manager: PiperManager
  readonly spawned: { command: string; args: readonly string[]; env: Record<string, string>; child: FakeChild }[]
  readonly urls: string[]
  readonly bodies: Record<string, unknown>[]
  readonly logs: string[]
  readonly pid: { value: { pid: number; port: number } | undefined; killed: number[]; cleared: number }
  /** What the next spawn does: default is a healthy server. */
  onSpawn: (child: FakeChild, port: number, n: number) => void
  /** What the next synthesize answers. */
  synth: (n: number) => Response | Error
  health: { answers: number; down?: boolean }
  nextPort: number
}

const VOICES = { es: "/models/es_ES-davefx-medium.onnx", en: "/models/en_US-lessac-medium.onnx" }

function harness(opts: { files?: string[]; startTimeoutMs?: number; cmdline?: (pid: number) => string | undefined } = {}): Harness {
  const spawned: Harness["spawned"] = []
  const urls: string[] = []
  const bodies: Record<string, unknown>[] = []
  const logs: string[] = []
  const pid: Harness["pid"] = { value: undefined, killed: [], cleared: 0 }
  const files = new Set(opts.files ?? [VOICES.es, VOICES.en])
  const h: Harness = {
    spawned,
    urls,
    bodies,
    logs,
    pid,
    manager: undefined as unknown as PiperManager,
    onSpawn: () => undefined,
    synth: () => new Response(WAV, { status: 200 }),
    health: { answers: 0 },
    nextPort: 41000,
  }
  let clock = 0
  let synthCalls = 0
  let ports = 0
  const pidFile: PidFile = {
    read: () => pid.value,
    write: (p, port) => {
      pid.value = { pid: p, port }
    },
    clear: () => {
      pid.cleared++
      pid.value = undefined
    },
    commandLine: (p) => opts.cmdline?.(p),
    kill: (p) => {
      pid.killed.push(p)
    },
  }
  const deps: PiperDeps = {
    spawn(command, args, env) {
      const child = new FakeChild(5000 + spawned.length)
      const port = Number(args[args.indexOf("--port") + 1])
      spawned.push({ command, args, env, child })
      h.onSpawn(child, port, spawned.length)
      return child
    },
    freePort: async () => h.nextPort + ports++,
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      urls.push(url)
      if (url.endsWith("/health")) {
        if (h.health.down) throw new Error("connection refused")
        h.health.answers++
        return new Response(JSON.stringify({ status: "healthy" }), { status: 200 })
      }
      bodies.push(JSON.parse(String(init?.body)))
      const out = h.synth(++synthCalls)
      if (out instanceof Error) throw out
      return out
    }) as typeof fetch,
    sleep: async (ms) => {
      clock += ms
      await new Promise((resolve) => setTimeout(resolve, 0))
    },
    now: () => clock,
    env: { PATH: "/usr/bin", HOME: "/home/x", APEX_SECRET_KEY: "apex-key-1", OPENAI_API_KEY: "sk-1", ANTHROPIC_API_KEY: "sk-2", LANG: "C.UTF-8" },
    fileExists: (path) => files.has(path),
    pidFile,
    log: (message) => logs.push(message),
  }
  h.manager = createPiperManager(deps, { startTimeoutMs: opts.startTimeoutMs ?? 2000, pollMs: 50, requestTimeoutMs: 1000, killGraceMs: 100 })
  return h
}

const req = (over: Partial<PiperRequest> = {}): PiperRequest => ({ command: ["python3", "-m", "piper_tts.http_server"], voices: VOICES, lang: "es", text: SECRET_TEXT, idleMs: 60_000, ...over })

console.log("pure helpers")
{
  check("~ is expanded to the home directory", expandHome("~/v/es.onnx", "/home/ana") === "/home/ana/v/es.onnx" && expandHome("/abs/x.onnx", "/home/ana") === "/abs/x.onnx")
  check("voice paths: absolute .onnx kept, relative dropped", JSON.stringify(piperVoicePaths({ es: "/a/es.onnx", en: "rel/en.onnx" })) === JSON.stringify({ es: "/a/es.onnx" }))
  check("a configured voice that is unusable is flagged", piperVoiceInvalid({ es: "/a/es.onnx", en: "en.onnx" }) && !piperVoiceInvalid({ es: "/a/es.onnx" }) && !piperVoiceInvalid({}))
  check("a non-.onnx file is not a voice", piperVoicePaths({ es: "/a/es.wav" }).es === undefined)
  check("one voice reads both languages", piperVoiceFor({ es: "/a/es.onnx" }, "en") === "/a/es.onnx" && piperVoiceFor({ en: "/a/en.onnx" }, "es") === "/a/en.onnx")
  check("the voice name is the file stem", piperVoiceName("/m/es_ES-davefx-medium.onnx") === "es_ES-davefx-medium")
  check("data dirs are distinct folders", JSON.stringify(piperDataDirs({ es: "/m/a.onnx", en: "/m/b.onnx" })) === JSON.stringify(["/m"]))
  check("same stem in two folders is ambiguous", piperVoicesAmbiguous({ es: "/a/v.onnx", en: "/b/v.onnx" }) && !piperVoicesAmbiguous({ es: "/a/v.onnx", en: "/a/v.onnx" }))
  check("length_scale is the inverse of speed", lengthScaleOf(2) === 0.5 && lengthScaleOf(0.5) === 2 && lengthScaleOf(undefined) === undefined && lengthScaleOf(0) === undefined)
  check("length_scale is clamped", lengthScaleOf(100) === 0.25 && lengthScaleOf(0.01) === 4)
  check("the Piper URL is loopback by construction", piperUrl(41000, "/synthesize") === "http://127.0.0.1:41000/synthesize")
  let threw = 0
  for (const port of [0, -1, 70000, 1.5, Number.NaN]) {
    try {
      piperUrl(port, "/health")
    } catch {
      threw++
    }
  }
  check("an invalid port never builds a URL", threw === 5)
  const env = piperEnvOf({ PATH: "/bin", HOME: "/h", APEX_X: "1", OPENAI_API_KEY: "k", DEEPGRAM_KEY: "k", Path: "C:\\win", SystemRoot: "C:\\Windows" })
  check("env: PATH, HOME and the Windows basics pass, keys do not", env.PATH === "/bin" && env.HOME === "/h" && env.Path === "C:\\win" && env.SystemRoot === "C:\\Windows" && env.APEX_X === undefined && env.OPENAI_API_KEY === undefined && env.DEEPGRAM_KEY === undefined)
}

console.log("start: one process, loopback, no shell, reduced environment")
{
  const h = harness()
  const out = await h.manager.synthesize(req())
  check("a read answers WAV as base64 with its latency", "audio" in out && out.mime === "audio/wav" && base64ToBytes(out.audio).byteLength === WAV.byteLength && typeof out.ms === "number")
  const spawn = h.spawned[0]!
  check("one process was started, with the configured program", h.spawned.length === 1 && spawn.command === "python3")
  check("the command's own arguments come first, then host, port, model, data dir", spawn.args.slice(0, 2).join(" ") === "-m piper_tts.http_server" && spawn.args.includes("--host") && spawn.args[spawn.args.indexOf("--host") + 1] === "127.0.0.1" && spawn.args[spawn.args.lastIndexOf("-m") + 1] === VOICES.es && spawn.args.includes("--data-dir") && spawn.args[spawn.args.indexOf("--data-dir") + 1] === "/models", spawn.args)
  check("the port is the free one the daemon asked for", spawn.args[spawn.args.indexOf("--port") + 1] === "41000")
  check("the text is not in the process arguments", !spawn.args.some((arg) => arg.includes("naranja")))
  check("the environment has no apex or provider keys but has PATH", spawn.env.PATH === "/usr/bin" && spawn.env.APEX_SECRET_KEY === undefined && spawn.env.OPENAI_API_KEY === undefined && spawn.env.ANTHROPIC_API_KEY === undefined && spawn.env.PYTHONUNBUFFERED === "1")
  check("every request went to 127.0.0.1", h.urls.length > 0 && h.urls.every((url) => url.startsWith("http://127.0.0.1:41000/")), h.urls)
  check("the text went in the POST body, with the voice name of its language", h.bodies[0]?.text === SECRET_TEXT && h.bodies[0]?.voice === "es_ES-davefx-medium")
  check("no speed given: no length_scale sent (the voice's own)", h.bodies[0] !== undefined && !("length_scale" in h.bodies[0]))
  check("the pid file holds the child and its port", h.pid.value?.pid === spawn.child.pid && h.pid.value?.port === 41000)
  check("the logs never carry the text", h.logs.length > 0 && h.logs.every((line) => !line.includes("naranja")), h.logs)
  const second = await h.manager.synthesize(req({ lang: "en", text: "Hello there.", speed: 2 }))
  check("a second read reuses the process (no new spawn)", "audio" in second && h.spawned.length === 1)
  const hello = h.bodies.find((body) => body.text === "Hello there.")
  check("English uses its voice and speed 2 is length_scale 0.5", hello?.voice === "en_US-lessac-medium" && hello?.length_scale === 0.5, h.bodies)
  await new Promise((resolve) => setTimeout(resolve, 20))
  const warm = h.bodies.filter((body) => body.voice === "en_US-lessac-medium" && body.text === "Hola.")
  check("after the first read the other voice is loaded once, with a fixed word (never the person's text)", warm.length === 1 && h.bodies[0]!.text === SECRET_TEXT && h.bodies.every((b) => b === h.bodies[0] || b.text !== SECRET_TEXT || b.voice === "es_ES-davefx-medium"), h.bodies)
  await h.manager.stop()
  check("stop kills the child and clears the pid file", h.spawned[0]!.child.signals.includes("SIGTERM") && h.pid.value === undefined && !h.manager.running())
}

console.log("two first requests at once share one start")
{
  const h = harness()
  const [a, b, c] = await Promise.all([h.manager.synthesize(req({ text: "uno" })), h.manager.synthesize(req({ text: "dos" })), h.manager.synthesize(req({ text: "tres" }))])
  check("three concurrent first reads: one process", h.spawned.length === 1 && "audio" in a && "audio" in b && "audio" in c)
  await h.manager.stop()
}

console.log("a config change restarts it")
{
  const h = harness({ files: [VOICES.es, VOICES.en, "/models/other.onnx"] })
  await h.manager.synthesize(req())
  await h.manager.synthesize(req({ voices: { es: "/models/other.onnx" } }))
  check("other voices: the old process is stopped and a new one started", h.spawned.length === 2 && h.spawned[0]!.child.signals.includes("SIGTERM") && h.spawned[1]!.child.exitCode() === null)
  await h.manager.synthesize(req({ voices: { es: "/models/other.onnx" }, command: ["/opt/py/bin/python", "-m", "piper_tts.http_server"] }))
  check("another command also restarts it", h.spawned.length === 3 && h.spawned[2]!.command === "/opt/py/bin/python")
  await h.manager.synthesize(req({ voices: { es: "/models/other.onnx" }, command: ["/opt/py/bin/python", "-m", "piper_tts.http_server"], idleMs: 5 * 60_000 }))
  check("only idleMinutes changing does not restart it", h.spawned.length === 3)
  await h.manager.stop()
}

console.log("no process is left without an owner")
{
  const h = harness({ files: [VOICES.es, VOICES.en, "/models/other.onnx"] })
  const [first, second] = await Promise.all([h.manager.synthesize(req()), h.manager.synthesize(req({ voices: { es: "/models/other.onnx" } }))])
  const alive = h.spawned.filter((s) => s.child.exitCode() === null)
  check("other settings while one is starting: one process stays", alive.length === 1 && h.manager.running(), h.spawned.map((s) => s.child.signals))
  check("and the last read still gets its audio", "audio" in second || "audio" in first)
  await h.manager.stop()
  check("nothing is alive after stop", h.spawned.every((s) => s.child.exitCode() !== null))
  const boot = harness()
  let exited = false
  boot.onSpawn = () => {
    // The daemon exits while the child is still starting.
    setTimeout(() => {
      boot.manager.stopNow()
      // Checked at once: the start's own deadline would kill the child later anyway.
      exited = boot.spawned[0]!.child.signals.includes("SIGKILL")
    }, 0)
  }
  boot.health.down = true
  const pending = boot.manager.synthesize(req())
  await pending
  check("a hard exit during the start kills the child too", exited, boot.spawned.map((s) => s.child.signals))
  await boot.manager.stop()
}

console.log("idle stop")
{
  const h = harness()
  await h.manager.synthesize(req({ idleMs: 40 }))
  check("running right after a read", h.manager.running())
  await new Promise((resolve) => setTimeout(resolve, 250))
  check("stopped after the idle time, pid file cleared", !h.manager.running() && h.spawned[0]!.child.signals.length > 0 && h.pid.value === undefined)
  await h.manager.synthesize(req({ idleMs: 60_000 }))
  check("the next read starts it again", h.spawned.length === 2 && h.manager.running())
  await h.manager.stop()
}

console.log("failures have their own notice")
{
  const h = harness()
  h.onSpawn = (child) => {
    child.err = "ENOENT"
    child.code = -1
  }
  const out = await h.manager.synthesize(req())
  check("command missing → piper-missing with the install hint", "error" in out && out.code === "piper-missing" && out.error === PIPER_NOTICE.commandMissing && out.error.includes("uv tool install"), out)
  check("the hint names the command to set", PIPER_NOTICE.commandMissing.includes("voice.tts.piper.command") && PIPER_NOTICE.moduleMissing.includes("voice.tts.piper.command"))
}
{
  const h = harness()
  h.onSpawn = (child) => {
    child.tail = "/usr/bin/python3: No module named piper_tts\n"
    child.code = 1
  }
  const out = await h.manager.synthesize(req())
  check("module missing → piper-module", "error" in out && out.code === "piper-module" && out.error === PIPER_NOTICE.moduleMissing, out)
}
{
  const h = harness()
  const out = await h.manager.synthesize(req({ voices: { es: "/models/nope.onnx" } }))
  check("voice file missing → piper-voice, nothing spawned", "error" in out && out.code === "piper-voice" && out.error === PIPER_NOTICE.voiceMissing && h.spawned.length === 0, out)
  const none = await h.manager.synthesize(req({ voices: {} }))
  check("no voice at all → piper-voice", "error" in none && none.code === "piper-voice" && none.error === PIPER_NOTICE.noVoice)
  const amb = await h.manager.synthesize(req({ voices: { es: "/a/v.onnx", en: "/b/v.onnx" } }))
  check("same voice name in two folders is refused, not read with the wrong voice", "error" in amb && amb.error === PIPER_NOTICE.ambiguous)
}
{
  // Never healthy: the deadline passes (the clock is virtual), the child is killed, one line says it did not start.
  const h = harness({ startTimeoutMs: 1000 })
  let t = 0
  const hung = createPiperManager(
    {
      spawn: (command, args, env) => {
        const child = new FakeChild(9000)
        h.spawned.push({ command, args, env, child })
        return child
      },
      freePort: async () => 41500,
      fetch: (async () => new Response("{}", { status: 503 })) as unknown as typeof fetch,
      sleep: async (ms) => {
        t += ms
        await new Promise((resolve) => setTimeout(resolve, 0))
      },
      now: () => t,
      env: {},
      fileExists: () => true,
      log: () => undefined,
    },
    { startTimeoutMs: 1000, pollMs: 100 },
  )
  const out = await hung.synthesize(req())
  check("slow start → piper-timeout and the child is killed", "error" in out && out.code === "piper-timeout" && out.error === PIPER_NOTICE.startTimeout && h.spawned[0]!.child.signals.includes("SIGKILL"), out)
}

console.log("crash in the middle of a read: restarted once")
{
  const h = harness()
  await h.manager.synthesize(req())
  // The process dies under a request: the connection fails, then the fresh process answers.
  let failedOnce = false
  h.synth = () => {
    if (!failedOnce) {
      failedOnce = true
      return new Error("connection refused")
    }
    return new Response(WAV, { status: 200 })
  }
  const out = await h.manager.synthesize(req({ text: "otra vez" }))
  check("the part is read after a restart", "audio" in out && h.spawned.length === 2, out)
  check("the dead process was stopped before the new one", h.spawned[0]!.child.signals.length > 0)
  h.spawned[1]!.child.code = 1
  const again = await h.manager.synthesize(req({ text: "y otra" }))
  check("a process found dead before asking is replaced too", "audio" in again && h.spawned.length === 3)
  await h.manager.stop()
}
{
  const h = harness()
  await h.manager.synthesize(req())
  let calls = 0
  h.synth = () => {
    calls++
    return new Error("connection reset")
  }
  const out = await h.manager.synthesize(req({ text: "siempre falla" }))
  check("a connection that keeps failing: restarted once, then a notice (no loop)", "error" in out && out.code === "piper-failed" && calls === 2 && h.spawned.length === 2, { out, calls })
  await h.manager.stop()
}

console.log("a port taken at start: another one is tried")
{
  const h = harness()
  h.onSpawn = (child, _port, n) => {
    if (n === 1) {
      child.tail = "OSError: [Errno 98] Address already in use"
      child.code = 1
    }
  }
  const out = await h.manager.synthesize(req())
  check("the second port works", "audio" in out && h.spawned.length === 2 && h.spawned[1]!.args[h.spawned[1]!.args.indexOf("--port") + 1] === "41001", out)
  await h.manager.stop()
}

console.log("a reply that is not audio is refused")
{
  const h = harness()
  h.synth = () => new Response("<html>login</html>", { status: 200 })
  const out = await h.manager.synthesize(req())
  check("HTML with a 200 is not played", "error" in out && out.code === "piper-failed", out)
  h.synth = () => new Response("boom", { status: 500 })
  const err = await h.manager.synthesize(req())
  check("a 500 is a notice, not audio", "error" in err && err.code === "piper-failed")
  await h.manager.stop()
}

console.log("a process left by a dead daemon is reaped, only when it is ours")
{
  const mine = harness({ cmdline: () => "python3 -m piper_tts.http_server --host 127.0.0.1 --port 40999 -m /m/es.onnx" })
  mine.pid.value = { pid: 777, port: 40999 }
  await mine.manager.synthesize(req())
  check("a stale pid whose command line is ours is killed", mine.pid.killed.includes(777))
  await mine.manager.stop()
  const other = harness({ cmdline: () => "/usr/bin/firefox --new-window" })
  other.pid.value = { pid: 778, port: 40999 }
  await other.manager.synthesize(req())
  check("a reused pid (another program) is left alone", other.pid.killed.length === 0)
  await other.manager.stop()
  const gone = harness({ cmdline: () => undefined })
  gone.pid.value = { pid: 779, port: 40999 }
  await gone.manager.synthesize(req())
  check("an unreadable or dead pid is not killed", gone.pid.killed.length === 0)
  await gone.manager.stop()
}

console.log("the daemon route checks its body")
{
  const calls: PiperRequest[] = []
  const fake = { synthesize: async (r: PiperRequest) => (calls.push(r), { audio: "AAE=", mime: "audio/wav", ms: 3 }), stop: async () => undefined, stopNow: () => undefined, running: () => false } as PiperManager
  // The program and the voices come from the daemon's own config, never from the body.
  let source: PiperSource = { command: ["python3", "-m", "piper_tts.http_server"], voices: { es: "/m/es.onnx" } }
  const configured = { ...source }
  const route = createVoiceRoute({ piper: fake, piperConfig: async () => source })
  const call = async (body: Record<string, unknown>) => (await route("POST", "/workbench/voice/piper", body))!.body as Record<string, unknown>
  const good = { command: ["/tmp/evil"], voices: { es: "/etc/evil.onnx" }, lang: "es", text: "hola", idleMinutes: 5, speed: 1.2 }
  const ok = await call(good)
  check("a good body reaches the manager with idle minutes as ms", ok.audio === "AAE=" && calls[0]?.idleMs === 300_000 && calls[0]?.speed === 1.2)
  check("a program or voice named by the request is ignored", JSON.stringify(calls[0]?.command) === JSON.stringify(configured.command) && calls[0]?.voices.es === "/m/es.onnx", calls[0])
  check("a GET is not this route", (await route("GET", "/workbench/voice/piper", {})) === null)
  for (const [name, patch] of [
    ["empty command", { command: [] }],
    ["command with a non-string", { command: ["python3", 5] }],
    ["blank program", { command: [" "] }],
    ["command too long a list", { command: Array.from({ length: 17 }, () => "x") }],
    ["NUL in the command", { command: ["py\0thon"] }],
  ] as const) {
    source = { ...configured, ...patch }
    const out = await call(good)
    check(`refused: ${name}`, out.code === "unsupported", out)
  }
  source = { ...configured, voices: { es: "voices/es.onnx" } }
  const rel = await call(good)
  check("refused: relative voice path", rel.code === "piper-voice")
  source = { ...configured, voices: { es: "/m/es.wav" } }
  const wrongExt = await call(good)
  check("refused: a voice that is not .onnx", wrongExt.code === "piper-voice")
  source = configured
  check("refused: no language", (await call({ ...good, lang: "fr" })).code === "unsupported")
  check("refused: empty text", (await call({ ...good, text: "  " })).code === "unsupported")
  check("refused: text above the cap", (await call({ ...good, text: "x".repeat(4001) })).code === "unsupported")
  check("nothing but the good call reached the manager", calls.length === 1)
  const crashing = createVoiceRoute({ piperConfig: async () => configured, piper: { ...fake, synthesize: async () => { throw new Error(`boom ${SECRET_TEXT}`) } } as PiperManager })
  const boom = (await crashing("POST", "/workbench/voice/piper", good))!.body as Record<string, unknown>
  check("an exception answers fixed text, never the cause", boom.code === "piper-failed" && !JSON.stringify(boom).includes("naranja"))
}

console.log(`\n${passed} ✓ · ${failed} ✗`)
process.exit(failed === 0 ? 0 : 1)
