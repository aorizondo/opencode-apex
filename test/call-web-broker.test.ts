/**
 * What apex asks OpenCode's experimental voice endpoints and what it makes of the answers (core/voice/web-broker.ts), the address of the call
 * page, and what a call over WebRTC changes in the events and lines of a call (core/voice/call.ts). Pure. Run: bun test/call-web-broker.test.ts
 */
import { apexConfigSchema, isSensitiveConfigPath } from "../core/config"
import { mapLive, openMessages, progressMessages, reduce, initialState, type CallEvent } from "../core/voice/call"
import { brokerFailure, brokerSession, resolveWebTarget, VOICE_MODELS_PATH, VOICE_SESSION_PATH, webAddress, webTarget, type AskServer } from "../core/voice/web-broker"
import { toChannel, MAX_CONTENT } from "../daemon/call-web"

let passed = 0
let failed = 0
const check = (name: string, ok: boolean, detail?: unknown) => {
  if (ok) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.log(`  ✗ ${name}`, detail ?? "")
  }
}
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

console.log("the voice model as OpenCode lists it")
{
  const entry = { provider: "openai", model: "gpt-live-1", name: "Live", engine: "openai-live", transports: ["webrtc", "websocket"], available: true }
  const list = (over: Record<string, unknown> = {}) => ({ data: { models: [{ ...entry, ...over }] } })
  const code = (ref: string, body: unknown) => { const r = resolveWebTarget(ref, body); return r.ok ? "ok" : r.code }
  const found = resolveWebTarget("openai/gpt-live-1", list())
  check("found by provider and id", found.ok && found.target.model === "gpt-live-1" && found.target.name === "Live" && found.target.quiet === true, found)
  check("it has no address and no key", found.ok && found.target.url === "" && found.target.authorization === undefined)
  check("found by its whole name, as the config's own models are listed", code("openai/gpt-live-1", list({ model: "openai/gpt-live-1" })) === "ok")
  check("the same id of another provider is another model", code("other/gpt-live-1", list()) === "no-model")
  check("no model chosen, and one with no provider", code("", list()) === "no-model" && code("gpt-live-1", list()) === "bad-model")
  check("a Realtime model cannot be called from the browser", code("openai/gpt-live-1", list({ engine: "openai-realtime" })) === "no-protocol")
  check("nor one with no webrtc", code("openai/gpt-live-1", list({ transports: ["websocket"] })) === "no-protocol")
  check("no credential", code("openai/gpt-live-1", list({ available: false })) === "unavailable")
  check("a list that is not one says the endpoint is missing", code("openai/gpt-live-1", { ok: true }) === "no-broker")
  const from = async (reply: { status: number; body: unknown } | null) => { const r = await webTarget(async () => reply, "openai/gpt-live-1"); return r.ok ? "ok" : r.code }
  check("404 with no words: the endpoint is missing", (await from({ status: 404, body: undefined })) === "no-broker")
  check("404 with words is OpenCode's own refusal", (await from({ status: 404, body: { message: "Unknown location" } })) === "unavailable")
  check("no answer", (await from(null)) === "connect")
}

console.log("the session")
{
  const asked: unknown[] = []
  const ask: AskServer = async (method, path, body) => (asked.push([method, path, body]), { status: 200, body: { data: { transport: { type: "webrtc", sdp: "v=0 answer" } } } })
  const [start] = openMessages({ protocol: "openai-live", model: "gpt-live-1", instructions: "Be brief", voice: "marin" }) as Array<{ session: Record<string, unknown> }>
  const reply = await brokerSession(ask, { model: "gpt-live-1", session: start!.session, sdp: "v=0 offer" })
  check("the answer comes out", reply.ok && reply.sdp === "v=0 answer")
  check("exactly what the endpoint takes", same(asked, [["POST", VOICE_SESSION_PATH, { model: "gpt-live-1", session: { instructions: "Be brief", delegation: { type: "client" }, audio: { output: { voice: "marin" } } }, transport: { type: "webrtc", sdp: "v=0 offer", dcid: 4 } }]]), asked)
  const code = async (r: { status: number; body: unknown } | null) => { const out = await brokerSession(async () => r, { model: "m", session: {}, sdp: "v=0" }); return out.ok ? "ok" : `${out.failure.code}: ${out.failure.text}` }
  check("busy", (await code({ status: 503, body: { message: "Too many concurrent sessions" } })).startsWith("busy"))
  check("refused, with the server's reason", (await code({ status: 400, body: { message: "instructions too long" } })) === "refused: instructions too long")
  check("unavailable", (await code({ status: 503, body: {} })).startsWith("connect"))
  check("a 200 of another shape is not a session", (await code({ status: 200, body: { sdp: "v=0" } })).startsWith("no-broker"))
  check("no answer", brokerFailure(null).code === "connect")
  check("the paths are OpenCode's", VOICE_MODELS_PATH === "/api/experimental/voice/models" && VOICE_SESSION_PATH === "/api/experimental/voice/session")
}

console.log("the address of the page")
{
  const at = (url?: string, port?: number) => webAddress({ enabled: true, ...(url !== undefined ? { url } : {}), ...(port ? { port } : {}) })
  check("nothing set: loopback, any port", same(at(), { ok: true, host: "127.0.0.1", port: 0, prefix: "/call" }))
  check("a port: every interface", same(at(undefined, 5010), { ok: true, host: "0.0.0.0", port: 5010, prefix: "/call" }))
  check("behind a proxy, with a path", same(at("https://code.example.com/apex-call/", 5010), { ok: true, host: "0.0.0.0", port: 5010, origin: "https://code.example.com", prefix: "/apex-call" }))
  check("its own host", same(at("https://call.example.com", 5010), { ok: true, host: "0.0.0.0", port: 5010, origin: "https://call.example.com", prefix: "" }))
  check("plain http only on this computer", !at("http://code.example.com", 5010).ok && at("http://127.0.0.1:8080/x", 5010).ok && at("http://localhost:8080", 5010).ok)
  check("not an address, a password in it, a query", !at("code", 5010).ok && !at("https://a:b@x.example", 5010).ok && !at("https://x.example/?a=1", 5010).ok)
  check("an address with no port says so", (() => { const r = at("https://x.example"); return !r.ok && /web\.port/.test(r.failure.text) })())
}

console.log("settings")
{
  const web = apexConfigSchema.parse({}).voice.call.web
  check("off by default", web.enabled === false && web.url === undefined && web.port === undefined)
  check("global only", ["voice.call.web.enabled", "voice.call.web.url", "voice.call.web.port"].every(isSensitiveConfigPath))
  check("a system port is refused", !apexConfigSchema.safeParse({ voice: { call: { web: { port: 80 } } } }).success)
}

console.log("events and lines")
{
  const [task] = mapLive({ type: "session.delegation.created", delegation: { id: "d", target: "client", x_task: { text: "  list the files " } } })
  check("the voice server's reading of a request is read", same(task, { kind: "delegation", id: "d", request: "list the files" }), task)
  check("without it, as before", same(mapLive({ type: "session.delegation.created", delegation: { id: "d", target: "client" } }), [{ kind: "delegation", id: "d", request: "" }]))
  check("the voice was interrupted", same(mapLive({ type: "info", code: "output_audio_interrupted" }), [{ kind: "interrupted" }]) && mapLive({ type: "info", code: "x" }).length === 0)
  const run = (events: CallEvent[]) => events.reduce((s, e, i) => reduce(s, e, i), initialState())
  check("then it listens", run([{ kind: "ready" }, { kind: "assistant-text", text: "Well" }, { kind: "interrupted" }]).phase === "listening")
  check("but not over somebody who talks", run([{ kind: "ready" }, { kind: "speech-started" }, { kind: "interrupted" }]).phase === "hearing")
  const [line] = progressMessages("openai-live", "d", "Still on it.", true)
  check("progress is marked in a call of the browser", line?.content === "Status update, not the result: Still on it." && line.delegation_id === "d", line)
  check("and only there", progressMessages("openai-live", "d", "Still on it.")[0]?.content === "Still on it.")
}

console.log("what goes to the page")
{
  const text = (m: unknown) => toChannel(JSON.stringify(m))
  check("no session start and no audio", text({ type: "session.start", session: {} }).length === 0 && text({ type: "session.input_audio.append", audio: "AA" }).length === 0)
  check("the rest as it is", same(text({ type: "session.close" }), ['{"type":"session.close"}']))
  const long = "word ".repeat(700).trim()
  const parts = text({ type: "session.commentary.append", delegation_id: "d", content: long }).map((p) => JSON.parse(p) as { content: string; delegation_id: string })
  check("a long text in parts, whole and in order", parts.length > 1 && parts.every((p) => p.content.length <= MAX_CONTENT && p.delegation_id === "d") && parts.map((p) => p.content).join("") === long)
  check("one with no spaces too", text({ content: "x".repeat(3000) }).map((p) => (JSON.parse(p) as { content: string }).content).join("").length === 3000)
}

console.log(`${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)