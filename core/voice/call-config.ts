/**
 * Where a voice call connects (2.4.20). OpenCode's own voice broker cannot serve a WebSocket call to a plugin: for a
 * `realtime.auth: "none"` model it returns a bare URL with no headers, and for GPT-Live it only brokers WebRTC. So the
 * daemon reads the model's entry in the global opencode.json itself (`providers.<id>.models.<model>`): `settings.baseURL`,
 * `headers.Authorization` (or `settings.apiKey`) and `realtime.protocol`. The key stays in the daemon: nothing here
 * reaches a reply, a log or the window; `publicTarget` is the part that may be shown.
 */

import { existsSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { parse as parseJsonc } from "jsonc-parser"
import type { CallProtocol } from "./call.js"

export interface CallTarget {
  /** `providerID/modelID`. */
  readonly ref: string
  readonly name: string
  readonly protocol: CallProtocol
  /** The model id the server takes. */
  readonly model: string
  /** `ws://…/v1/realtime?model=…` or `ws://…/v1/live/sessions`. */
  readonly url: string
  /** The full `Authorization` header value, or undefined (a keyless server). Secret: daemon only. */
  readonly authorization?: string
  /**
   * A call brokered over WebRTC (core/voice/web-broker.ts). Its voice speaks only when the person has spoken, so nothing is said to a silent
   * one: no greeting, no "are you there", no goodbye. And it takes the first words on a request for its answer, so progress is marked as such.
   */
  readonly quiet?: boolean
}

export interface PublicTarget {
  readonly ref: string
  readonly name: string
  readonly protocol: CallProtocol
}

export const publicTarget = (target: CallTarget): PublicTarget => ({ ref: target.ref, name: target.name, protocol: target.protocol })

export type ResolveResult = { readonly ok: true; readonly target: CallTarget } | { readonly ok: false; readonly code: string; readonly error: string }

type Obj = Record<string, unknown>
const isObj = (value: unknown): value is Obj => value !== null && typeof value === "object" && !Array.isArray(value)

/** The global opencode config files, first that exists wins (OPENCODE_CONFIG, then the XDG config folder). */
export function globalConfigFiles(env: NodeJS.ProcessEnv = process.env, home = homedir()): string[] {
  const base = env.XDG_CONFIG_HOME && env.XDG_CONFIG_HOME !== "" ? env.XDG_CONFIG_HOME : join(home, ".config")
  const files = [join(base, "opencode", "opencode.jsonc"), join(base, "opencode", "opencode.json")]
  return env.OPENCODE_CONFIG && env.OPENCODE_CONFIG !== "" ? [env.OPENCODE_CONFIG, ...files] : files
}

export function readGlobalConfig(env: NodeJS.ProcessEnv = process.env, home = homedir()): unknown {
  for (const file of globalConfigFiles(env, home)) {
    if (!existsSync(file)) continue
    try {
      return parseJsonc(readFileSync(file, "utf8"), [], { allowTrailingComma: true })
    } catch {
      continue
    }
  }
  return undefined
}

/**
 * OpenCode's `{file:path}` and `{env:NAME}` substitutions inside a string. A file that cannot be read makes the whole
 * value undefined (no key at all rather than a half one).
 */
export function substitute(value: string, env: NodeJS.ProcessEnv = process.env, home = homedir()): string | undefined {
  let failed = false
  const out = value
    .replace(/\{env:([^}]+)\}/g, (_m, name: string) => env[name.trim()] ?? "")
    .replace(/\{file:([^}]+)\}/g, (_m, path: string) => {
      const file = path.trim().replace(/^~(?=\/|$)/, home)
      try {
        return readFileSync(file, "utf8").trim()
      } catch {
        failed = true
        return ""
      }
    })
  return failed ? undefined : out
}

const isLoopback = (host: string): boolean => host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host === "::1"

/** `http(s)://host[:port]/v1` → `ws(s)://…`. Plain `ws` only on loopback: a key never travels in clear over a network. */
export function websocketBase(baseURL: string): string | undefined {
  let url: URL
  try {
    url = new URL(baseURL)
  } catch {
    return undefined
  }
  if (url.protocol === "https:") url.protocol = "wss:"
  else if (url.protocol === "http:" && isLoopback(url.hostname)) url.protocol = "ws:"
  else return undefined
  return url.toString().replace(/\/+$/, "")
}

/**
 * The target of `ref` (`providerID/modelID`) in the parsed global config. `config` is injected by tests; unset reads the
 * live file.
 */
export function resolveCallTarget(ref: string, config: unknown = readGlobalConfig(), env: NodeJS.ProcessEnv = process.env, home = homedir()): ResolveResult {
  if (ref.trim() === "") return { ok: false, code: "no-model", error: "choose a voice model in voice.call.model" }
  const slash = ref.indexOf("/")
  if (slash <= 0 || slash === ref.length - 1) return { ok: false, code: "bad-model", error: "voice.call.model must be providerID/modelID" }
  const providerID = ref.slice(0, slash)
  const modelID = ref.slice(slash + 1)
  const root = isObj(config) ? config : {}
  const providers = isObj(root.providers) ? root.providers : isObj(root.provider) ? root.provider : {}
  const provider = providers[providerID]
  const models = isObj(provider) && isObj(provider.models) ? provider.models : {}
  const entry = models[modelID]
  if (!isObj(entry) || entry.disabled === true) return { ok: false, code: "no-model", error: `${ref} is not declared in the OpenCode config` }
  const realtime = isObj(entry.realtime) ? entry.realtime : undefined
  const protocol = realtime?.protocol
  if (protocol !== "openai-realtime" && protocol !== "openai-live") return { ok: false, code: "no-protocol", error: `${ref} has no openai-realtime or openai-live protocol` }
  const settings = isObj(entry.settings) ? entry.settings : {}
  const baseURL = typeof settings.baseURL === "string" && settings.baseURL !== "" ? settings.baseURL : "https://api.openai.com/v1"
  const base = websocketBase(baseURL)
  if (!base) return { ok: false, code: "bad-url", error: `${ref} needs an https base URL (or http on localhost)` }
  const headers = isObj(entry.headers) ? entry.headers : {}
  const header = Object.entries(headers).find(([name]) => name.toLowerCase() === "authorization")?.[1]
  const key = typeof settings.apiKey === "string" && settings.apiKey !== "" ? `Bearer ${settings.apiKey}` : undefined
  const raw = typeof header === "string" && header.trim() !== "" ? header.trim() : key
  const authorization = raw === undefined ? undefined : substitute(raw, env, home)?.trim()
  if (raw !== undefined && !authorization) return { ok: false, code: "no-key", error: `${ref}: the Authorization value could not be read` }
  const url = protocol === "openai-live" ? `${base}/live/sessions` : `${base}/realtime?model=${encodeURIComponent(modelID)}`
  return {
    ok: true,
    target: { ref, name: typeof entry.name === "string" && entry.name !== "" ? entry.name : modelID, protocol, model: modelID, url, ...(authorization ? { authorization } : {}) },
  }
}
