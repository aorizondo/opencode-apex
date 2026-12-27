/**
 * A call the Desktop app makes, seen from the server (core/wb-voice-call-rpc.ts `call.remote.*`, core/voice-call-remote.ts,
 * core/voice/call-credential.ts): the app gets a temporary credential and never the key, a call from another machine to a voice server on
 * localhost is refused with a clear code, the decider of the server runs from what the app syncs, its answers come back as commands, a window
 * that stops syncing hangs the call up, and requests for another server wait for the app. Fake clock, fake session, fake `fetch`.
 * Run: bun test/call-remote.test.ts
 */
import { parseCommand } from "../core/voice/helper-protocol"
import { appSessionPort, createCallHandlers, WINDOW_GONE_MS, type SessionPort } from "../core/wb-voice-call-rpc"
import { createRemoteBridge, commandOf } from "../core/voice-call-remote"
import { compose } from "../core/voice-call-federation"
import { clientSecretsUrl, credentialFor } from "../core/voice/call-credential"
import type { CallTarget } from "../core/voice/call-config"
import type { HelperCommand } from "../core/voice/helper-protocol"
import { apexConfigSchema } from "../core/config"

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

const target = (url = "wss://voice.example/v1/realtime?model=m", protocol: CallTarget["protocol"] = "openai-realtime"): CallTarget => ({ ref: "p/m", name: "M", protocol, model: "m", url, authorization: "Bearer REAL-KEY" })
const minting = (seen: Array<{ url: string; auth: string | null; body: unknown }> = []): typeof fetch =>
  (async (url: string | URL | Request, init?: RequestInit) => {
    seen.push({ url: String(url), auth: new Headers(init?.headers).get("authorization"), body: JSON.parse(String(init?.body)) })
    return new Response(JSON.stringify({ value: "ek_TEMP", expires_at: 1 }), { status: 200 })
  }) as typeof fetch
const refusing = (async () => new Response("no", { status: 404 })) as unknown as typeof fetch

console.log("credentials")
{
  const seen: Array<{ url: string; auth: string | null; body: unknown }> = []
  const got = await credentialFor(target(), "temporary", false, minting(seen))
  check("a Realtime server mints a client secret from its own address, with the real key", seen[0]?.url === "https://voice.example/v1/realtime/client_secrets" && seen[0]?.auth === "Bearer REAL-KEY", seen)
  check("the app gets the temporary one and never the key", got.ok && got.kind === "temporary" && got.target.authorization === "Bearer ek_TEMP" && !JSON.stringify(got).includes("REAL-KEY"), got)
  const refused = await credentialFor(target(), "temporary", false, refusing)
  check("a server that cannot mint refuses a call from another machine", !refused.ok && refused.code === "credential" && !JSON.stringify(refused).includes("REAL-KEY"), refused)
  const same = await credentialFor(target(), "temporary", true, refusing)
  check("the same machine may have the key (it is in that person's files)", same.ok && same.kind === "full")
  const any = await credentialFor(target(), "any", false, refusing)
  check('"any" allows it from another machine', any.ok && any.kind === "full")
  const live = await credentialFor(target("wss://voice.example/v1/live/sessions", "openai-live"), "temporary", false, minting())
  check("GPT-Live has no client secrets: the same rule as a server that cannot mint", !live.ok && live.code === "credential" && clientSecretsUrl(target("wss://x/v1/live/sessions", "openai-live")) === undefined)
  const loop = await credentialFor(target("ws://127.0.0.1:9/v1/realtime?model=m"), "any", false, minting())
  check("a voice server on the server's localhost cannot be reached from another machine", !loop.ok && loop.code === "unreachable")
  const loopLocal = await credentialFor(target("ws://127.0.0.1:9/v1/realtime?model=m"), "temporary", true, refusing)
  check("on the same machine it can", loopLocal.ok)
  const keyless = await credentialFor({ ...target(), authorization: undefined }, "temporary", false, refusing)
  check("a keyless server needs no credential", keyless.ok && keyless.kind === "none")
}

console.log("config")
{
  const cfg = apexConfigSchema.parse({})
  check("defaults: the app makes the call, temporary credentials only, no confirmation, greeting on, other servers not written", cfg.voice.call.desktop.enabled === true && cfg.voice.call.desktop.credential === "temporary" && cfg.voice.call.confirm === false && cfg.voice.call.greeting === true && cfg.voice.call.crossServer === undefined)
}

console.log("the bridge")
{
  const b = createRemoteBridge({ model: "M" })
  const first = (await b.port.post("state", {}, false)) as { snapshot: { phase: string }; delegations: unknown[] }
  check("before the helper reports, the state is a connecting call, not an ended one", first.snapshot.phase === "connecting" && first.delegations.length === 0)
  await b.port.post("result", { id: "d1", text: "ok" }, false)
  await b.port.post("say", { text: "hola", tag: "permission", essential: "e" }, false)
  await b.port.post("mute", { muted: true }, false)
  const sync = b.sync({ state: { snapshot: { phase: "listening", muted: false, elapsedMs: 5, heard: "", said: "", model: "M" }, delegations: [{ id: "d1", request: "hola", heard: true }] } })
  check("what the server says to the call becomes helper commands, in order", sync.commands.map((c) => c.op).join() === "result,say,mute", sync.commands)
  check("an empty queue after that", b.sync({}).commands.length === 0)
  // The person's yes counts only for the question it follows: its id must survive the queue, the line to the helper and its reader.
  const mark = { tag: "permission", ask: "ses_1:per_9", essential: "borra datos.db", again: "¿Lo autorizo?" }
  await b.port.post("say", { text: "Permiso", ...mark }, false)
  await b.port.post("result", { id: "d2", text: "Permiso", ...mark }, false)
  const read = b.sync({}).commands.map((c) => parseCommand(JSON.stringify(c)) as { op: string; meta?: unknown })
  check("a question keeps its id and essentials all the way to the call, said or as a result", read.length === 2 && read.every((c) => JSON.stringify(c.meta) === JSON.stringify(mark)), read)
  const state = (await b.port.post("state", {}, false)) as { snapshot: { phase: string }; delegations: Array<{ id: string }> }
  check("the helper's state and requests reach the decider once", state.snapshot.phase === "listening" && state.delegations.length === 1 && ((await b.port.post("state", {}, false)) as { delegations: unknown[] }).delegations.length === 0)
  check("a command with no meaning for the helper is none", commandOf("start", {}) === null && commandOf("state", {}) === null && commandOf("result", { text: "x" }) === null)
  // relays
  const json = b.relayJson("srv-b")("/work")
  const pending = json("GET", "/api/session")
  const out = b.sync({})
  check("a request for another server waits for the app and carries its server and folder", out.relays.length === 1 && out.relays[0]!.server === "srv-b" && out.relays[0]!.directory === "/work" && out.relays[0]!.path === "/api/session", out.relays)
  b.sync({ answers: [{ id: out.relays[0]!.id, status: 200, json: { data: [] } }] })
  const answered = await pending
  check("the app's answer settles it", answered?.status === 200)
  const lost = json("GET", "/api/session")
  b.close()
  check("closing the call answers waiting requests with nothing", (await lost) === null && (await json("GET", "/x")) === null)
}

console.log("the server's decider, driven by the app")
{
  let clock = 0
  const prompts: string[] = []
  const fetches: Array<{ url: string }> = []
  const session: SessionPort = {
    async prompt(_s, _d, text) {
      prompts.push(text)
      return true
    },
    async messages() {
      const sent = prompts.at(-1) ?? ""
      return { data: [{ type: "user", text: sent, time: { created: 5 } }, { type: "assistant", time: { created: 6 }, content: [{ type: "text", text: "Hay tres archivos." }] }, { type: "idle", time: { created: 7 } }] }
    },
  }
  const base = apexConfigSchema.parse({ voice: { enabled: true, call: { enabled: true, model: "p/m", mode: "direct" } } })
  const handlers = createCallHandlers({
    config: () => base.voice,
    daemon: { async post() { throw new Error("the daemon must not be used for a call the app makes") } },
    session,
    resolve: () => ({ ok: true, target: target() }),
    fetch: (async (url: string | URL | Request) => (fetches.push({ url: String(url) }), new Response(JSON.stringify({ value: "ek_TEMP" }), { status: 200 }))) as typeof fetch,
    now: () => clock,
    sleep: async (ms) => {
      clock += ms
      await new Promise((r) => setTimeout(r, 0))
    },
  })
  const call = (m: string, input: unknown = {}) => handlers[m]!(input as never) as Promise<Record<string, unknown>>
  const status = await call("call.status")
  check("the status tells the window how to call, without the key", status.desktop === true && status.confirm === false && status.greeting === true && !("crossServer" in status) && !JSON.stringify(status).includes("REAL-KEY"))
  const started = await call("call.remote.start", { sessionID: "ses_1", directory: "/p", lang: "es", sameMachine: false })
  const helper = started.helper as { target: CallTarget; credential: string; config: { model: string }; context: { mode: string } }
  check("start gives the helper the settings, the address and a temporary credential", started.ok === true && helper.credential === "temporary" && helper.target.authorization === "Bearer ek_TEMP" && helper.config.model === "p/m" && helper.context.mode === "direct", started)
  check("the real key is nowhere in the reply", !JSON.stringify(started).includes("REAL-KEY"))
  check("a second start is refused while one runs", (await call("call.remote.start", { sessionID: "ses_2" })).code === "in-call")
  // the helper reports a request: the decider of the server (mode direct, no butler) prompts the session and the answer comes back as a command
  const snap = { phase: "listening", muted: false, elapsedMs: 10, heard: "", said: "", model: "M" }
  await call("call.remote.sync", { state: { snapshot: snap, delegations: [{ id: "d1", request: "lista los archivos", heard: true }] } })
  let commands: HelperCommand[] = []
  for (let i = 0; i < 80 && !commands.some((c) => c.op === "result"); i++) {
    await new Promise((r) => setTimeout(r, 2))
    commands.push(...(((await call("call.remote.sync", { state: { snapshot: snap } })).commands as HelperCommand[]) ?? []))
  }
  const result = commands.find((c) => c.op === "result")
  check("the request became a prompt to the session of the call", prompts.length === 1 && prompts[0]!.includes("lista los archivos"), prompts)
  check("its answer, shortened, is a result command for the helper", result?.op === "result" && result.id === "d1" && /tres archivos/.test(result.text), commands)
  const quiet = await call("call.state")
  check("call.state still describes the call for other windows", quiet.active === true && quiet.sessionID === "ses_1")
  // the window goes away: no more syncs
  clock += WINDOW_GONE_MS + 1000
  await new Promise((r) => setTimeout(r, 30))
  const last = await call("call.remote.sync", { state: { snapshot: snap } })
  check("a window that stops syncing hangs the call up: the helper is told to stop", (last.commands as HelperCommand[]).some((c) => c.op === "stop") || last.active === false, last)
  const off = createCallHandlers({ config: () => ({ ...base.voice, call: { ...base.voice.call, desktop: { enabled: false, credential: "temporary" } } }), daemon: { async post() { return null } }, session, resolve: () => ({ ok: true, target: target() }), now: () => 0, sleep: async () => {} })
  check("voice.call.desktop.enabled: false refuses, so the window uses the daemon", ((await off["call.remote.start"]!({ sessionID: "s" } as never)) as Record<string, unknown>).code === "desktop-off")
  const helperOnly = await call("call.remote.start", { pump: false, lang: "en", sameMachine: true })
  check("pump: false gives only what a helper that decides by itself needs", helperOnly.ok === true && (helperOnly.helper as { context: { mode: string } }).context.mode === "direct")
}

console.log("a butler of one server for a session of another")
{
  const seen: Array<{ origin: { sessionID: string; directory: string }; hasRemote: boolean; cross?: boolean }> = []
  let bridgeOf: import("../core/voice-call-remote").RemoteBridge | undefined
  const base = apexConfigSchema.parse({ voice: { enabled: true, call: { enabled: true, model: "p/m", mode: "butler" } } })
  const handlers = createCallHandlers({
    config: () => base.voice,
    daemon: { async post() { throw new Error("no daemon") } },
    session: { async prompt() { return true }, async messages() { return { data: [] } } },
    butler: (origin, _lang, hooks) => (seen.push({ origin, hasRemote: hooks.remote !== undefined, cross: hooks.crossServer }), (bridgeOf = hooks.remote), { turn: async () => null, resume: async () => null, done() {}, asks: async () => null, close() {} }),
    resolve: () => ({ ok: true, target: target() }),
    fetch: (async () => new Response(JSON.stringify({ value: "ek_TEMP" }), { status: 200 })) as unknown as typeof fetch,
    now: Date.now,
    sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 5))),
  })
  const started = (await handlers["call.remote.start"]!({ sessionID: "ses_7", directory: "/w", lang: "en", originServer: "http://workshop:4096", servers: [{ key: "http://workshop:4096", name: "workshop" }], crossServer: true } as never)) as Record<string, unknown>
  check("the butler's origin is the session of the other server, by its composed id, and it gets the app's bridge", started.ok === true && seen[0]?.origin.sessionID === compose("http://workshop:4096", "ses_7") && seen[0]?.hasRemote === true, seen)
  check("the other servers of the app are known to it", bridgeOf?.servers().map((x) => x.name).join() === "workshop")
  bridgeOf!.requestHandoff("local")
  const sync = (await handlers["call.remote.sync"]!({} as never)) as { handoff?: { server: string } }
  const again = (await handlers["call.remote.sync"]!({} as never)) as { handoff?: { server: string } }
  check("a handoff to another butler is told to the app once", sync.handoff?.server === "local" && again.handoff === undefined)
  await handlers["call.stop"]!({} as never)
  await handlers["call.remote.start"]!({ sessionID: "", lang: "en", servers: [{ key: "http://workshop:4096", name: "workshop" }] } as never)
  check("the butler hears whether the app lets it reach them; an app that does not say so does not", seen[0]?.cross === true && seen[1]?.cross === false, seen)
  await handlers["call.stop"]!({} as never)
}

console.log("which sessions the call works in")
{
  const bridge = createRemoteBridge()
  bridge.sync({ servers: [{ key: "srv1", name: "workshop" }] })
  const asked: string[] = []
  const own = { async prompt(id: string) { return (asked.push(id), true) }, async messages() { return null } }
  const id = compose("srv1", "ses_far")
  await appSessionPort(own, bridge, () => false).prompt(id, "/d", "x")
  check("not allowed: nothing is asked of the app for a session of another server", asked.join() === id && (bridge.sync({}).relays ?? []).length === 0)
  const waiting = appSessionPort(own, bridge, () => true).prompt(id, "/d", "x")
  await new Promise((r) => setTimeout(r, 5))
  check("allowed: it goes through the app", asked.length === 1 && bridge.sync({}).relays?.[0]?.path === "/api/session/ses_far/prompt")
  void waiting
}

console.log(`\n${passed} ✓ · ${failed} ✗`)
process.exit(failed === 0 ? 0 : 1)
