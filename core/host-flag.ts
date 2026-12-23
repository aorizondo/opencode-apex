/**
 * An OpenCode `experimental.*` flag, as far as a plugin can tell (2.4.13). The server has no call for "is this flag on", so it is read
 * the way OpenCode itself reads it: `OPENCODE_FLAGS` first (a name turns it on, `-name` off, `all` turns on every flag that is not
 * opt-in-only), then the last config document of `GET /api/config` that sets it under `experimental`. A build that turns the flag on by
 * default (local and dev builds) cannot be told apart from one that has it off: that reads as off.
 */
import { serverRequest } from "./memory-fork.js"
import type { Plugin } from "@opencode/plugin/effect"

export type HostFlagState = "on" | "off" | "unknown"

export function hostFlagState(name: string, env: string | undefined, entries: unknown): HostFlagState {
  const items = (env ?? "").split(",").map((item) => item.trim()).filter(Boolean)
  if (items.includes(`-${name}`)) return "off"
  if (items.includes(name) || items.includes("all")) return "on"
  const list = Array.isArray(entries) ? entries : Array.isArray((entries as { data?: unknown } | null)?.data) ? (entries as { data: unknown[] }).data : undefined
  if (!list) return "unknown"
  const documents = list.filter(
    (entry): entry is { type: string; info: { experimental?: Record<string, unknown> } } =>
      typeof entry === "object" && entry !== null && (entry as { type?: unknown }).type === "document" && typeof (entry as { info?: unknown }).info === "object" && (entry as { info: unknown }).info !== null,
  )
  // Config documents merge key by key: the last one that SETS the flag decides.
  const setting = documents.findLast((entry) => typeof entry.info.experimental?.[name] === "boolean")?.info.experimental?.[name]
  return setting === true ? "on" : "off"
}

/** The flag now, cached a minute. `unknown` (config unreadable) is not cached. */
export function createHostFlag(ctx: Plugin.Context, name: string, env: () => string | undefined = () => process.env.OPENCODE_FLAGS): () => Promise<HostFlagState> {
  let cached: { at: number; state: HostFlagState } | undefined
  return async () => {
    const decided = hostFlagState(name, env(), undefined)
    if (decided !== "unknown") return decided
    if (cached && Date.now() - cached.at < 60_000) return cached.state
    const reply = await serverRequest(ctx, "GET", "/api/config")
    const state = reply.ok ? hostFlagState(name, env(), reply.json) : "unknown"
    if (state !== "unknown") cached = { at: Date.now(), state }
    return state
  }
}
