/**
 * The butler beyond its own server (2.4.42). A call made by the Desktop app may talk to the butler of one server about sessions of another:
 * the app holds a connection to each, and this reaches them through it (`RemoteBridge.relayJson`, core/voice-call-remote.ts). Each other server
 * gets a whole `ButlerServer` of its own, built with the same code as the local one but with requests that go to the app; this module puts
 * them behind one, and tells them apart by the id: a session of another server is `<alias>~<id>`.
 *
 * What changes for those sessions:
 *   - The server's name is in every line the butler reads (the lists, the titles of results), so it always says which server it means.
 *   - The permissions there are answered on that server's screen: they come back as `screenOnly`, `allow` and `answer` refuse. A spoken yes
 *     is decided by the call's logic on the call's own server and never reaches another one.
 *   - `new_session`, `projects`, memory, the advisor and the butler's own session stay on the butler's server.
 *   - What the other server wrote (titles, folders, what a permission says) is cut to one plain line: it cannot pass for a line of apex's own.
 * The app only makes the requests gui/call-relay-policy.ts allows; the server whose session it is applies its own permissions to each.
 */

import type { Ask, ButlerServer } from "./voice-call-butler.js"
import { plainLine, type RemoteBridge } from "./voice-call-remote.js"
import type { ServerJson } from "./ui-server.js"

const SEP = "~"

/** A short, stable name for a server of the app inside a session id: `x` and four base-36 digits of its key. */
export function aliasOf(key: string): string {
  let h = 5381
  for (let i = 0; i < key.length; i++) h = ((h * 33) ^ key.charCodeAt(i)) >>> 0
  return `x${(h % 1_679_616).toString(36).padStart(4, "0")}`
}

export const compose = (key: string, id: string): string => `${aliasOf(key)}${SEP}${id}`

/** An id another server gives: anything else could carry text into the butler's lists. */
const ID = /^[A-Za-z0-9_.-]{1,120}$/

export interface FederationDeps {
  /** Builds the full butler server of another server of the app, over requests that go through the app. */
  readonly make: (json: (directory: string) => ServerJson) => ButlerServer
  /** The app allows this butler to reach the others and this server does not refuse. */
  readonly crossServer: () => boolean
  /** The butler's own helper folder: it does not exist on another server, so it is not sent there. */
  readonly helperFolder?: () => string
}

export function federate(primary: ButlerServer, bridge: RemoteBridge, deps: FederationDeps): ButlerServer {
  const cache = new Map<string, ButlerServer>()
  const others = (): Array<{ key: string; alias: string; name: string; server: ButlerServer }> =>
    !deps.crossServer()
      ? []
      : bridge.servers().map((s) => {
          let server = cache.get(s.key)
          if (!server) {
            const relay = bridge.relayJson(s.key)
            // The butler's own code passes its helper folder, which does not exist there, or the folder of the session: permissions and forms are listed per folder.
            server = deps.make((directory) => relay(directory === deps.helperFolder?.() ? "" : directory))
            cache.set(s.key, server)
          }
          return { key: s.key, alias: aliasOf(s.key), name: s.name, server }
        })

  /** Where an id points: the butler's own server, or one of the others with its plain id. */
  function route(id: string): { server: ButlerServer; id: string; name?: string } {
    const at = id.indexOf(SEP)
    if (at > 0) {
      const alias = id.slice(0, at)
      const found = others().find((o) => o.alias === alias)
      if (found) return { server: found.server, id: id.slice(at + 1), name: found.name }
    }
    return { server: primary, id }
  }

  const screen = (asks: Ask[], alias: string, name: string): Ask[] => asks.map((a) => ({ ...a, id: `${alias}${SEP}${a.id}`, sessionID: `${alias}${SEP}${a.sessionID}`, line: `[on ${name}] ${plainLine(a.line, 1000)}`, ...(a.message ? { message: plainLine(a.message, 300) } : {}), screenOnly: true }))

  return {
    ...primary,
    open: () => primary.open(),
    prompt(id, text) {
      const r = route(id)
      return r.server.prompt(r.id, text)
    },
    messages(id) {
      const r = route(id)
      return r.server.messages(r.id)
    },
    async info(id) {
      const r = route(id)
      const info = await r.server.info(r.id)
      return info && r.name ? { ...info, title: `${plainLine(info.title, 80)} (${r.name})`, directory: plainLine(info.directory, 500) } : info
    },
    async belongs(id, root) {
      const [a, b] = [route(id), route(root)]
      return a.server === b.server && (await a.server.belongs?.(a.id, b.id)) === true
    },
    async permissions(id) {
      const at = id.indexOf(SEP)
      const r = route(id)
      if (r.name === undefined) return primary.permissions(id)
      return screen(await r.server.permissions(r.id), id.slice(0, at), r.name)
    },
    async questions(id) {
      const at = id.indexOf(SEP)
      const r = route(id)
      if (r.name === undefined) return primary.questions(id)
      return screen(await r.server.questions(r.id), id.slice(0, at), r.name)
    },
    // A yes by voice is never carried to another server.
    async allow(id, permissionID, allow) {
      return route(id).name === undefined ? primary.allow(id, permissionID, allow) : false
    },
    async answer(id, formID, answer) {
      return route(id).name === undefined ? primary.answer(id, formID, answer) : false
    },
    async setModel(id, ref) {
      const r = route(id)
      return r.server.setModel(r.id, ref)
    },
    async modelOf(id) {
      const r = route(id)
      return r.server.modelOf ? r.server.modelOf(r.id) : null
    },
    async sessions(query) {
      const own = await primary.sessions(query)
      const more = await Promise.all(
        others().map(async (o) => {
          const lines = await Promise.race([o.server.sessions(query).catch(() => [] as string[]), new Promise<string[]>((done) => setTimeout(() => done([]), 5000))])
          return lines.flatMap((line) => {
            const [id = "", title = "", ...rest] = line.split(" | ")
            return ID.test(id) ? [[`${o.alias}${SEP}${id}`, `${plainLine(title, 80)} (server: ${o.name})`, ...rest.map((part) => plainLine(part, 300))].join(" | ")] : []
          }).slice(0, 8)
        }),
      )
      return [...own, ...more.flat()]
    },
    async review(sessionID, order) {
      // The advisor reads the session of this server; for another server's session it has nothing to look at.
      return route(sessionID).name === undefined && primary.review ? primary.review(sessionID, order) : null
    },
    async stop(id) {
      const r = route(id)
      return r.server.stop(r.id)
    },
    async active() {
      const own = await primary.active()
      const more = await Promise.all(others().map(async (o) => ({ o, set: await Promise.race([o.server.active().catch(() => null), new Promise<null>((done) => setTimeout(() => done(null), 4000))]) })))
      if (own === null) return null
      const all = new Set(own)
      for (const { o, set } of more) if (set) for (const id of set) if (ID.test(id)) all.add(`${o.alias}${SEP}${id}`)
      return all
    },
  }
}
