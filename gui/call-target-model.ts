/**
 * Who a call talks to, decided from what is on screen (2.4.42). Pure: no `@opencode/ui`, no host, no clock. gui/call-desktop.ts feeds it the
 * window's route, the servers the app lists and what is known of apex on each, and acts on the answer. Test: test/call-target.test.ts.
 *
 * Rules (docs/WORKBENCH.md#voice-call):
 *   - A session on screen: the butler of THAT session's server, for that session only (mode session) or for all of them (mode butler).
 *   - Home, a draft or any other page: the butler of the server the window works with.
 *   - A server without apex has no butler: the local one (the app's own server) answers, and reaches the session through the app; permissions
 *     there are answered on the screen. In mode session, if `mayCross` says it may not, there is no call. Without apex on either, no call.
 *   - Mode direct (a setting, not a button): no butler. The session itself, run by its server's apex or, without one, by the helper.
 *   - A server that is down is reported, never replaced by another one: a call goes where the person is looking or nowhere.
 *   - The menu next to the button picks another butler (any server) or "this session" for one call.
 *   - A butler that is not on the session's server reaches the session through the app, naming the server, when `mayCross` says so.
 */

export type ServerState = "stopped" | "starting" | "auth" | "ready" | "failed" | "incompatible"

export interface RouteView {
  readonly kind: string
  readonly server?: string
  readonly sessionId?: string
  readonly directory?: string
}

export interface ServerView {
  readonly key: string
  readonly name: string
  readonly state: ServerState
  readonly isLocal: boolean
  /** Whether apex answers there. Undefined: not asked yet (counts as yes: the call itself finds out). */
  readonly apex?: boolean
}

/** The app's own server: the one the person controls from this computer. */
export const LOCAL = "local"
const address = (text: string): string => text.trim().toLowerCase().replace(/^[a-z]+:\/\//, "").replace(/\/+$/, "").replace(/^(localhost|\[::1\])(?=:|$)/, "127.0.0.1")

/**
 * The listed server that is on screen. The app may name it in the route by its key or by its address, or not name it at all (then it is the one
 * the window works with). `unlisted`: the route names a server the list does not have; it is never taken for another one.
 */
export function onScreen(input: { readonly named?: string; readonly current: string | null; readonly servers: ReadonlyArray<{ readonly key: string; readonly current?: boolean; readonly isLocal: boolean }>; readonly urlOf: (key: string) => string | undefined }): { readonly key: string; readonly unlisted?: boolean } | null {
  const { servers } = input
  const find = (name: string): string | undefined => {
    if (servers.some((s) => s.key === name)) return name
    const same = servers.filter((s) => address(input.urlOf(s.key) ?? s.key) === address(name))
    return (same.find((s) => s.current) ?? same[0])?.key
  }
  if (input.named) return { key: find(input.named) ?? input.named, ...(find(input.named) === undefined ? { unlisted: true } : {}) }
  const listed = (input.current ? find(input.current) : undefined) ?? servers.find((s) => s.current)?.key
  if (listed !== undefined) return { key: listed }
  if (input.current) return { key: input.current, unlisted: true }
  return servers.length === 1 ? { key: servers[0]!.key } : null
}

/**
 * One entry per server: the app lists one twice when it reaches it by two addresses (this computer's and the tunnel's). `id` is what the server
 * says of itself; without one an entry is never joined to another. The one of this computer stays, else one that is ready, else the first.
 */
export function sameServers(servers: readonly ServerView[], id: (key: string) => string | undefined): { readonly servers: ServerView[]; readonly keep: (key: string) => string } {
  const groups = new Map<string, ServerView[]>()
  for (const s of servers) {
    const own = id(s.key) ?? `key:${s.key}`
    groups.set(own, [...(groups.get(own) ?? []), s])
  }
  const best = (group: ServerView[]): ServerView => group.find((s) => s.key === LOCAL && s.state === "ready") ?? group.find((s) => s.isLocal && s.state === "ready") ?? group.find((s) => s.state === "ready") ?? group[0]!
  const kept = new Map([...groups.values()].flatMap((group) => group.map((s) => [s.key, best(group).key] as const)))
  return { servers: servers.filter((s) => kept.get(s.key) === s.key), keep: (key) => kept.get(key) ?? key }
}

/** The name to show and say: the app's own, unless it is one of its technical words or an address; then the name of the computer. */
export function serverName(name: string, host: string | undefined): string {
  const technical = /^(sidecar|local|localhost|default|server|servidor|this computer)$/i.test(name.trim()) || /:\/\/|^\d+(\.\d+){3}|^\[|:\d+$|\.opentunnel\./i.test(name.trim())
  return technical && host ? host.replace(/\.(local|lan|home)$/i, "") : name
}

/** `direct` comes only from the setting. */
export type Mode = "session" | "butler" | "direct"

/** A choice made in the menu for one call. */
export type Choice = { readonly kind: "butler"; readonly server: string } | { readonly kind: "session" }

export interface TargetInput {
  readonly route: RouteView
  /** `Servers.Current()`: the server of the window. */
  readonly current: string | null
  readonly servers: readonly ServerView[]
  /** `voice.call.mode`, or the selector of the window. */
  readonly mode: Mode
  readonly choice?: Choice
  /** Whether the butler of that server may reach the sessions of the others (`mayCross`). */
  readonly crossServer: (host: string) => boolean
  /** The title of the session on screen, when known. */
  readonly title?: string
}

export type Notice = "no-apex" | "no-apex-session" | "no-cross"

export interface Destination {
  readonly ok: true
  readonly mode: Mode
  /** The server whose apex gives the settings, the credential and (butler mode) the decider. */
  readonly host: string
  readonly hostName: string
  /** Who answers the voice, for the greeting: the server of the butler or of the session. */
  readonly speakName: string
  /** `server`: the host's apex runs the call; `helper`: the helper decides by itself (mode direct, a session of a server without apex). */
  readonly decider: "server" | "helper"
  /** The session on screen the call starts from, with its server. */
  readonly origin?: { readonly server: string; readonly serverName: string; readonly sessionId: string; readonly directory: string; readonly title: string }
  readonly notice?: Notice
}

export type Refusal =
  | { readonly ok: false; readonly reason: "no-server"; readonly wanted?: string; readonly listed?: readonly string[] }
  | { readonly ok: false; readonly reason: "no-session" }
  | { readonly ok: false; readonly reason: "down"; readonly server: string }
  | { readonly ok: false; readonly reason: "no-apex" }
  /** The session is on a server without apex and the local butler may not reach other servers. */
  | { readonly ok: false; readonly reason: "no-reach"; readonly server: string }

export type Target = Destination | Refusal

/** A name that may be spoken: no control characters, no markup brackets, short. */
export function speakable(name: string): string {
  return name.replace(/[\u0000-\u001f\u007f<>{}[\]`"]/g, " ").replace(/\s+/g, " ").trim().slice(0, 40)
}

/**
 * Whether the butler of `host` may see and direct the sessions of the app's other servers (`voice.call.crossServer`). The person's own apex
 * (the `local` server) decides: not written, only its own butler; `true`, the butler of any server; `false`, none. Another server's setting can
 * only say no for its own butler, and a local apex that did not answer gives nobody else permission.
 */
export function mayCross(host: string, setting: (server: string) => boolean | undefined): boolean {
  const mine = setting(LOCAL)
  if (host === LOCAL) return mine !== false
  return mine === true && setting(host) !== false
}

export function chooseTarget(input: TargetInput): Target {
  const byKey = new Map(input.servers.map((s) => [s.key, s]))
  const local = byKey.get(LOCAL) ?? input.servers.find((s) => s.isLocal)
  const onSession = input.route.kind === "session" && !!input.route.sessionId
  const screenServerKey = (onSession ? input.route.server : undefined) ?? input.current ?? undefined
  const screenServer = screenServerKey ? byKey.get(screenServerKey) : undefined
  if (!screenServer && !(input.choice?.kind === "butler" && byKey.has(input.choice.server))) return { ok: false, reason: "no-server", ...(screenServerKey ? { wanted: speakable(screenServerKey) } : {}), listed: input.servers.map((s) => speakable(s.name)) }

  const origin = onSession && screenServer ? { server: screenServer.key, serverName: speakable(screenServer.name), sessionId: input.route.sessionId!, directory: input.route.directory ?? "", title: input.title ?? "" } : undefined
  const alive = (s: ServerView): boolean => s.state === "ready"
  const hasApex = (s: ServerView): boolean => s.apex !== false

  // The menu: another butler.
  if (input.choice?.kind === "butler") {
    const picked = byKey.get(input.choice.server)
    if (!picked) return { ok: false, reason: "no-server" }
    if (!alive(picked)) return { ok: false, reason: "down", server: speakable(picked.name) }
    if (!hasApex(picked)) return fallToLocal(picked, local, origin, input)
    return butlerAt(picked, origin, input)
  }
  const mode: Mode = input.choice?.kind === "session" ? (input.mode === "direct" ? "direct" : "session") : input.mode
  const target = screenServer!
  if (!alive(target)) return { ok: false, reason: "down", server: speakable(target.name) }

  if (mode === "session") {
    if (!origin) return { ok: false, reason: "no-session" }
    if (hasApex(target)) return butlerAt(target, origin, input, "session")
    if (!local || !hasApex(local)) return { ok: false, reason: "no-apex" }
    if (!alive(local)) return { ok: false, reason: "down", server: speakable(local.name) }
    // Its only session is there: a butler that may not reach it has nothing to do.
    if (!input.crossServer(local.key)) return { ok: false, reason: "no-reach", server: speakable(target.name) }
    return { ...butlerAt(local, origin, input, "session"), notice: "no-apex-session" }
  }
  if (mode === "direct") {
    if (!origin) return { ok: false, reason: "no-session" }
    if (hasApex(target)) return { ok: true, mode: "direct", host: target.key, hostName: speakable(target.name), speakName: speakable(target.name), decider: "server", origin }
    // A server with no apex: the helper talks to the session through the app, with the settings of the local apex.
    if (!local || !hasApex(local)) return { ok: false, reason: "no-apex" }
    if (!alive(local)) return { ok: false, reason: "down", server: speakable(local.name) }
    return { ok: true, mode: "direct", host: local.key, hostName: speakable(local.name), speakName: speakable(target.name), decider: "helper", origin, notice: "no-apex-session" }
  }
  if (!hasApex(target)) return fallToLocal(target, local, origin, input)
  return butlerAt(target, origin, input)
}

function butlerAt(host: ServerView, origin: Destination["origin"], input: TargetInput, mode: "session" | "butler" = "butler"): Destination {
  // A session of another server is reached through the app; with that off the butler starts with no session of its own.
  const cross = origin !== undefined && origin.server !== host.key
  const reach = !cross || input.crossServer(host.key)
  return { ok: true, mode, host: host.key, hostName: speakable(host.name), speakName: speakable(host.name), decider: "server", ...(origin && reach ? { origin } : {}), ...(!reach ? { notice: "no-cross" as const } : {}) }
}

function fallToLocal(missing: ServerView, local: ServerView | undefined, origin: Destination["origin"], input: TargetInput): Target {
  if (!local || local.key === missing.key || local.apex === false) return { ok: false, reason: "no-apex" }
  if (local.state !== "ready") return { ok: false, reason: "down", server: speakable(local.name) }
  const base = butlerAt(local, origin, input)
  return { ...base, speakName: speakable(missing.name), notice: "no-apex" as const }
}

export interface MenuItem {
  readonly id: string
  readonly choice: Choice
  /** The server named in the item (the butler of it). */
  readonly name: string
  readonly down: boolean
}

/** The entries of the menu: "this session" (only on a session), and the butler of each server that may have one. */
export function menuItems(input: { readonly route: RouteView; readonly servers: readonly ServerView[] }): MenuItem[] {
  const items: MenuItem[] = []
  if (input.route.kind === "session" && input.route.sessionId) items.push({ id: "session", choice: { kind: "session" }, name: "", down: false })
  for (const s of input.servers) if (s.apex !== false) items.push({ id: `butler:${s.key}`, choice: { kind: "butler", server: s.key }, name: speakable(s.name), down: s.state !== "ready" })
  return items
}

const spanish = (locale: string): boolean => /^es\b/i.test(locale)

/**
 * A title that can be said in the greeting, or "" when it is long, technical or could pass for something else (a path, an id, a date, a
 * question). The same rules as `shortTitle` of core/voice/scope-speech.ts (gui/ does not import core/; test/call-scopes.test.ts compares them).
 */
export function shortTitle(title: string): string {
  const flat = title.replace(/\s+/g, " ").trim().replace(/[.…]+$/, "")
  if (flat === "" || flat.length > 40 || !/\p{L}{2}/u.test(flat)) return ""
  if (/[\u0000-\u001f\u007f<>{}[\]()`"«»“”|\\/_#*=$~^@;?!¿¡]|\. |\w\.\w|: /.test(flat)) return ""
  if (/^(?:new|child|untitled|nueva) (?:session|sesi[oó]n)\b/i.test(flat) || /\d{4}-\d{2}/.test(flat) || /(?=[a-f]*\d)[0-9a-f]{8,}/i.test(flat)) return ""
  return flat
}

/** The words said a moment after the call connects. Exactly these, in the language of the interface. */
export function greetingLine(locale: string, dest: Destination): string {
  const es = spanish(locale)
  if (dest.mode === "session") {
    const title = shortTitle(dest.origin?.title ?? "")
    const where = es ? (title ? `en la sesión ${title}` : "en esta sesión") : title ? `in the session ${title}` : "in this session"
    return es ? `Aló, mayordomo de ${dest.hostName}, ${where}, dime.` : `Hello, butler of ${dest.hostName}, ${where}, go ahead.`
  }
  if (dest.notice === "no-apex") return es ? `Aló, mayordomo local. ${dest.speakName} no tiene apex, dime.` : `Hello, local butler. ${dest.speakName} has no apex, go ahead.`
  if (dest.mode === "direct") return es ? `Aló, sesión de ${dest.speakName}, dime.` : `Hello, session on ${dest.speakName}, go ahead.`
  return es ? `Aló, mayordomo de ${dest.speakName}, dime.` : `Hello, butler of ${dest.speakName}, go ahead.`
}

/** What the drawer shows while the call connects: who it is calling. Same words as the greeting, shorter. */
export function callingLine(locale: string, dest: Destination): string {
  const es = spanish(locale)
  if (dest.notice === "no-apex") return es ? `Llamando al mayordomo local (${dest.speakName} no tiene apex)` : `Calling the local butler (${dest.speakName} has no apex)`
  if (dest.mode === "session") return es ? `Llamando al mayordomo de ${dest.hostName}, en esta sesión` : `Calling the butler of ${dest.hostName}, in this session`
  if (dest.mode === "direct") return es ? `Llamando a la sesión de ${dest.speakName}` : `Calling the session on ${dest.speakName}`
  return es ? `Llamando al mayordomo de ${dest.speakName}` : `Calling the butler of ${dest.speakName}`
}

export function refusalLine(locale: string, refusal: Refusal): string {
  const es = spanish(locale)
  switch (refusal.reason) {
    case "down":
      return es ? `El servidor ${refusal.server} no responde. No llamo a otro.` : `The server ${refusal.server} does not answer. I will not call another one.`
    case "no-session":
      return es ? "Abre primero una sesión, o elige un mayordomo en el menú." : "Open a session first, or pick a butler in the menu."
    case "no-apex":
      return es ? "Ningún servidor con apex disponible: no hay con quién hablar." : "No server with apex is available: there is nobody to talk to."
    case "no-reach":
      return es ? `${refusal.server} no tiene apex y el mayordomo local no llega a otros servidores (voice.call.crossServer está apagado).` : `${refusal.server} has no apex, and the local butler does not reach other servers (voice.call.crossServer is off).`
    default:
    {
      // What the window saw: without it nobody can tell why.
      const wanted = refusal.wanted ? (es ? `la sesión dice «${refusal.wanted}»` : `the session says "${refusal.wanted}"`) : es ? "la app no dice en qué servidor estás" : "the app does not say which server you are on"
      const listed = refusal.listed?.length ? refusal.listed.join(", ") : es ? "ninguno" : "none"
      return es ? `No hay un servidor al que llamar: ${wanted}; servidores de la app: ${listed}.` : `There is no server to call: ${wanted}; servers of the app: ${listed}.`
    }
  }
}

export function noticeLine(locale: string, notice: Notice, serverName: string): string {
  const es = spanish(locale)
  switch (notice) {
    case "no-apex":
      return es ? `${serverName} no tiene apex: habla el mayordomo local.` : `${serverName} has no apex: the local butler answers.`
    case "no-apex-session":
      return es ? `${serverName} no tiene apex: los permisos se responden en pantalla, no de palabra.` : `${serverName} has no apex: permissions are answered on the screen, not by voice.`
    default:
      return es ? "Otro servidor: este mayordomo no ve la sesión abierta. Lo decide voice.call.crossServer en tu apex local." : "Another server: this butler cannot see the open session. voice.call.crossServer in your local apex decides it."
  }
}

/** The question of the setting `voice.call.confirm`. */
export function confirmLine(locale: string, dest: Destination): string {
  const es = spanish(locale)
  return es ? `¿${callingLine(locale, dest).replace(/^Llamando/, "Llamar")}?` : `${callingLine(locale, dest).replace(/^Calling/, "Call")}?`
}
