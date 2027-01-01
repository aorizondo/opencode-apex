/**
 * The one place that knows OpenCode's experimental voice endpoints (checked in v2.7.0: packages/protocol/src/groups/voice.ts and
 * packages/core/src/voice.ts). A call from the browser is brokered by the OpenCode server: it holds the voice provider's URL and key, takes
 * the browser's WebRTC offer and returns the answer. apex never sees either of them. The endpoints are experimental: when they move, only
 * this file changes, and until then a missing one says so in words. Pure but for the injected `ask`.
 */

import type { CallTarget, ResolveResult } from "./call-config.js"

export const VOICE_MODELS_PATH = "/api/experimental/voice/models"
export const VOICE_SESSION_PATH = "/api/experimental/voice/session"
/** The number of the negotiated data channel both ends open. */
export const CALL_CHANNEL_ID = 4

/** One request to the OpenCode server, with its password. Null: it did not answer. The body is what it sent, parsed when it was JSON. */
export type AskServer = (method: "GET" | "POST", path: string, body?: unknown, timeoutMs?: number, signal?: AbortSignal) => Promise<{ status: number; body: unknown } | null>

export interface CallFailure {
  readonly code: string
  readonly text: string
}

type Obj = Record<string, unknown>
const isObj = (value: unknown): value is Obj => value !== null && typeof value === "object" && !Array.isArray(value)

const NO_SERVER: CallFailure = { code: "connect", text: "The OpenCode server did not answer the call request in time." }
const NO_ENDPOINT: CallFailure = { code: "no-broker", text: "This OpenCode server has no voice session endpoint (/api/experimental/voice/session). Calls from the browser need OpenCode 2.7.0 or later." }

/** The server's own short text (`{ message }`). */
const messageOf = (body: unknown): string => (isObj(body) && typeof body.message === "string" ? body.message.replace(/\s+/g, " ").trim().slice(0, 300) : "")
/** A 404 of a folder OpenCode does not know is not a missing endpoint. */
const missing = (reply: { status: number; body: unknown }): boolean => (reply.status === 404 && messageOf(reply.body) === "") || reply.status === 405 || reply.status === 501

/**
 * The voice model as OpenCode lists it. It names a model of the provider's own catalogue by its bare id (`gpt-live-1`) and one of the config by
 * `provider/model`, so both are looked for. `models`: the body of VOICE_MODELS_PATH.
 */
export function resolveWebTarget(ref: string, models: unknown): ResolveResult {
  if (ref.trim() === "") return { ok: false, code: "no-model", error: "choose a voice model in voice.call.model" }
  const slash = ref.indexOf("/")
  if (slash <= 0 || slash === ref.length - 1) return { ok: false, code: "bad-model", error: "voice.call.model must be providerID/modelID" }
  const provider = ref.slice(0, slash)
  const id = ref.slice(slash + 1)
  const data = isObj(models) && isObj(models.data) ? models.data : undefined
  if (!data || !Array.isArray(data.models)) return { ok: false, code: NO_ENDPOINT.code, error: NO_ENDPOINT.text }
  const list = data.models.filter(isObj)
  const entry = list.find((m) => m.model === ref) ?? list.find((m) => m.provider === provider && m.model === id)
  if (!entry) return { ok: false, code: "no-model", error: `OpenCode does not list ${ref} among its voice models` }
  const transports = Array.isArray(entry.transports) ? entry.transports : []
  if (entry.engine !== "openai-live" || !transports.includes("webrtc")) return { ok: false, code: "no-protocol", error: `${ref} cannot be called from the browser: it needs the openai-live protocol over webrtc` }
  if (entry.available !== true) return { ok: false, code: "unavailable", error: `OpenCode has no usable credential for ${ref}` }
  const target: CallTarget = { ref, name: typeof entry.name === "string" && entry.name !== "" ? entry.name : id, protocol: "openai-live", model: String(entry.model), url: "", quiet: true }
  return { ok: true, target }
}

/** The target of `ref`, asked of the OpenCode server. */
export async function webTarget(ask: AskServer, ref: string): Promise<ResolveResult> {
  const reply = await ask("GET", VOICE_MODELS_PATH, undefined, 8000)
  if (!reply) return { ok: false, code: NO_SERVER.code, error: NO_SERVER.text }
  if (missing(reply)) return { ok: false, code: NO_ENDPOINT.code, error: NO_ENDPOINT.text }
  if (reply.status !== 200) return { ok: false, code: "unavailable", error: messageOf(reply.body) || `OpenCode answered ${reply.status} to the list of voice models` }
  return resolveWebTarget(ref, reply.body)
}

/** What went wrong with a broker reply, for the person. */
export function brokerFailure(reply: { status: number; body: unknown } | null): CallFailure {
  if (!reply) return NO_SERVER
  if (missing(reply)) return NO_ENDPOINT
  const message = messageOf(reply.body)
  if (/concurrent sessions/i.test(message)) return { code: "busy", text: "The voice server already has a call." }
  if (reply.status === 400) return { code: "refused", text: message || "The voice server refused the call." }
  if (reply.status === 401 || reply.status === 403) return { code: "connect", text: "The OpenCode server refused apex's own request (its password may have changed)." }
  return message === "" ? { code: "connect", text: `The voice server could not be reached (OpenCode answered ${reply.status}).` } : { code: "unavailable", text: message }
}

/** Opens the voice session: the browser's offer goes in, the answer comes out. `session` is what the call would have sent as `session.start`. `signal`: the caller hung up. */
export async function brokerSession(ask: AskServer, input: { model: string; session: Obj; sdp: string }, signal?: AbortSignal): Promise<{ ok: true; sdp: string } | { ok: false; failure: CallFailure }> {
  // The model goes apart: OpenCode puts the id its provider takes into the session.
  const { model: _model, ...session } = input.session
  const reply = await ask("POST", VOICE_SESSION_PATH, { model: input.model, session, transport: { type: "webrtc", sdp: input.sdp, dcid: CALL_CHANNEL_ID } }, 18_000, signal)
  const transport = reply && reply.status >= 200 && reply.status < 300 && isObj(reply.body) && isObj(reply.body.data) ? reply.body.data.transport : undefined
  if (isObj(transport) && transport.type === "webrtc" && typeof transport.sdp === "string" && transport.sdp !== "") return { ok: true, sdp: transport.sdp }
  // A 2xx that is not the contract: the endpoint is not the one this file knows.
  if (reply && reply.status >= 200 && reply.status < 300) return { ok: false, failure: NO_ENDPOINT }
  return { ok: false, failure: brokerFailure(reply) }
}

export interface WebCallSettings {
  readonly enabled: boolean
  readonly url?: string
  readonly port?: number
}

/** Where the call page is served. `origin` and `prefix` are what the browser sees; without `url` they follow the port the daemon gets. */
export type WebAddress = { readonly ok: true; readonly host: string; readonly port: number; readonly origin?: string; readonly prefix: string } | { readonly ok: false; readonly failure: CallFailure }

const isLoopback = (host: string): boolean => host === "localhost" || host === "[::1]" || /^127\.\d+\.\d+\.\d+$/.test(host)

/** Reads voice.call.web.url and .port. A browser gives the microphone only to https or to this same computer. */
export function webAddress(settings: WebCallSettings): WebAddress {
  const bad = (text: string): WebAddress => ({ ok: false, failure: { code: "web-url", text } })
  const listen = settings.port ? { host: "0.0.0.0", port: settings.port } : { host: "127.0.0.1", port: 0 }
  if (settings.url === undefined || settings.url.trim() === "") return { ok: true, ...listen, prefix: "/call" }
  let url: URL
  try {
    url = new URL(settings.url.trim())
  } catch {
    return bad("voice.call.web.url is not a web address.")
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopback(url.hostname))) return bad("voice.call.web.url must be https (or http on localhost): a browser gives the microphone to no other page.")
  if (url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "") return bad("voice.call.web.url must be only an address and a path.")
  if (!settings.port) return bad("voice.call.web.url needs voice.call.web.port too: the port the reverse proxy sends that address to.")
  return { ok: true, ...listen, origin: url.origin, prefix: url.pathname.replace(/\/+$/, "") }
}