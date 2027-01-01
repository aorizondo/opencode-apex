/**
 * Is a browser on OpenCode's own page? Whoever clicks or types there acts as the person: it sends messages that the window vouches for
 * (core/typed-ledger.ts) and answers permission prompts. The class `opencode-api` (core/risk-opencode.ts) asks for that, and for nothing
 * else a browser does.
 *
 * A click carries no address, so the address is taken from what came before it: each browser tool's own input and result, per session.
 * Process-wide: every project's instance of the plugin sees only its own calls, and a folder can have several.
 */

import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { Effect } from "effect"
import type { Scope } from "effect"
import type { Plugin } from "@opencode/plugin/effect"
import { resolveServerEndpoint, stateDirectory } from "./server-endpoint.js"

/** OpenCode's own browser and the browser tools of MCP servers, by name. */
export const BROWSER_TOOL = /brows|chrome|chromium|playwright|puppeteer|webdriver/i
const LOOPBACK = /^(?:localhost|[\w-]+\.localhost|127(?:\.\d+){3}|0\.0\.0\.0|\[::1?\])$/i
/** OpenCode's port when it is not told another. */
const DEFAULT_PORT = "4096"
const SESSIONS_MAX = 500

/** Is this address OpenCode's own? `origins`: the addresses its servers are known to answer at. A server of the person's own on this computer is not. */
export function isOpenCodeUrl(address: string, origins: readonly string[]): boolean {
  let url: URL
  try {
    url = new URL(address)
  } catch {
    return false
  }
  const local = LOOPBACK.test(url.hostname)
  if (local && (url.port === DEFAULT_PORT || /(?:^|[/?&=])ses_[A-Za-z0-9]{8,}/.test(url.pathname + url.search))) return true
  return origins.some((origin) => {
    try {
      const known = new URL(origin)
      return known.host === url.host || (local && LOOPBACK.test(known.hostname) && known.port === url.port)
    } catch {
      return false
    }
  })
}

interface Page {
  /** The tab this session drives shows OpenCode. */
  readonly open: boolean
  /** The call now starting goes there. */
  readonly heading: boolean
}

const CELL = Symbol.for("apex.opencode-page.v1")
function pages(): Map<string, Page> {
  const holder = globalThis as Record<symbol, Map<string, Page> | undefined>
  return (holder[CELL] ??= new Map())
}

function setPage(sessionID: string, page: Page): void {
  const all = pages()
  all.delete(sessionID)
  if (!page.open && !page.heading) return
  all.set(sessionID, page)
  while (all.size > SESSIONS_MAX) all.delete(all.keys().next().value!)
}

/** Is the browser of this session on OpenCode's page, or about to go there? */
export function onOpenCodePage(sessionID: string): boolean {
  const page = pages().get(sessionID)
  return page !== undefined && (page.open || page.heading)
}

const urlOf = (input: unknown): string | undefined => {
  const url = (input as { url?: unknown } | null | undefined)?.url
  return typeof url === "string" ? url : undefined
}

/** The address a browser tool says it is at. A list of tabs says it only for the one it returns. */
function addressIn(tool: string, result: unknown): string | undefined {
  const { output, content } = (result ?? {}) as { output?: unknown; content?: unknown }
  const own = urlOf(output) ?? urlOf((output as { tab?: unknown } | null | undefined)?.tab)
  if (own !== undefined || /tabs/i.test(tool)) return own
  const text = JSON.stringify(output ?? content ?? "").slice(0, 2000)
  return /\burl\\*"?\s*[:=]\s*\\*"?(https?:\/\/[^\s"'\\<>)]+)/i.exec(text)?.[1]
}

export interface BrowserCall {
  readonly sessionID?: unknown
  readonly tool?: unknown
  readonly input?: unknown
  readonly status?: unknown
  readonly result?: unknown
}

export function noteBrowserStart(event: BrowserCall, origins: readonly string[]): void {
  if (typeof event.sessionID !== "string" || typeof event.tool !== "string" || !BROWSER_TOOL.test(event.tool)) return
  const url = urlOf(event.input)
  if (url !== undefined) setPage(event.sessionID, { open: pages().get(event.sessionID)?.open === true, heading: isOpenCodeUrl(url, origins) })
}

export function noteBrowserEnd(event: BrowserCall, origins: readonly string[]): void {
  if (typeof event.sessionID !== "string" || typeof event.tool !== "string" || !BROWSER_TOOL.test(event.tool)) return
  const before = pages().get(event.sessionID)?.open === true
  const url = event.status === "completed" ? (addressIn(event.tool, event.result) ?? urlOf(event.input)) : undefined
  setPage(event.sessionID, { open: url === undefined ? before : isOpenCodeUrl(url, origins), heading: false })
}

const ORIGINS_TTL_MS = 60_000

/** Where OpenCode answers: this process, the services registered on this computer, and the addresses of the config. Read at most once a minute. */
export function openCodeOrigins(directory: string, config: { readonly url?: string; readonly publicUrl?: string | null } = {}, state: string = stateDirectory()): () => readonly string[] {
  let known: readonly string[] = []
  let at = -Infinity
  return () => {
    const now = Date.now()
    if (now - at < ORIGINS_TTL_MS) return known
    at = now
    const found = [config.url, config.publicUrl]
    try {
      const own = resolveServerEndpoint({ directory, stateDir: state })
      found.push(own.baseUrl, own.publicUrl)
      for (const name of readdirSync(state)) if (/^service.*\.json$/.test(name)) found.push(urlOf(JSON.parse(readFileSync(join(state, name), "utf8"))))
    } catch {
      // No registered service, or its file is being written: what is known so far stands.
    }
    known = found.filter((url): url is string => typeof url === "string" && url !== "")
    return known
  }
}

/** Follows the address of each session's browser. */
export function registerOpenCodePage(ctx: Plugin.Context, origins: () => readonly string[]): Effect.Effect<void, never, Scope.Scope> {
  return Effect.gen(function* () {
    yield* ctx.tool.hook("execute.before", (event) => Effect.sync(() => noteBrowserStart(event as BrowserCall, origins())))
    yield* ctx.tool.hook("execute.after", (event) => Effect.sync(() => noteBrowserEnd(event as BrowserCall, origins())))
  }) as Effect.Effect<void, never, Scope.Scope>
}

/** Test helper. */
export const resetOpenCodePages = (): void => pages().clear()