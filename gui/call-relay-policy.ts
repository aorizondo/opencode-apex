/**
 * What the app does for a call on a server's behalf (2.4.42). A call asks the app for requests in two cases: the butler of a server reaches
 * sessions of another server, and the helper (mode direct on a server with no apex) talks to its session. Both come from outside the window,
 * so the app checks each one here before it makes it, whatever the sender says it is for. Pure.
 *
 * Allowed: listing and reading sessions, projects and models, sending a prompt, interrupting, switching model, switching to an agent the person
 * named in this call, and LOOKING at pending permissions and forms. The body is made again here with only the fields each request needs: a
 * session takes a list of permissions when it is made and a prompt takes files, and none of that may come from another server. Creating a
 * session is not needed and not allowed. Never allowed: answering a permission or a form (a yes by voice is decided by the call's own
 * logic, on its own server, and never reaches another one), deleting, archiving, or anything outside /api/session, /api/permission/request,
 * /api/form, /api/project and /api/model.
 */

export type Method = "GET" | "POST" | "PATCH" | "DELETE"

const ID = "[A-Za-z0-9_.-]{1,120}"
const GET_PATHS: readonly RegExp[] = [
  new RegExp("^/api/session$"),
  new RegExp("^/api/session/active$"),
  new RegExp(`^/api/session/${ID}$`),
  new RegExp(`^/api/session/${ID}/message$`),
  new RegExp(`^/api/session/${ID}/permission$`),
  new RegExp("^/api/permission/request$"),
  new RegExp("^/api/form$"),
  new RegExp("^/api/project$"),
  new RegExp("^/api/model$"),
]
const POST_PATHS: readonly RegExp[] = [
  new RegExp(`^/api/session/${ID}/(prompt|interrupt|model|agent)$`),
]

function split(path: string): { pathname: string; query: string } | null {
  if (path.length > 600 || /[\u0000-\u001f\\]|\.\./.test(path)) return null
  const at = path.indexOf("?")
  const pathname = at < 0 ? path : path.slice(0, at)
  const query = at < 0 ? "" : path.slice(at + 1)
  // `location[...]` is added by the app itself from the directory: a caller's own is refused.
  if (/location/i.test(query)) return null
  return { pathname, query }
}

/** Whether the app may make this request for a call. */
export function relayAllowed(method: string, path: string): boolean {
  const parts = split(path)
  if (!parts) return false
  if (method === "GET") return GET_PATHS.some((re) => re.test(parts.pathname))
  if (method === "POST") return POST_PATHS.some((re) => re.test(parts.pathname))
  return false
}

type Obj = Record<string, unknown>
const isObj = (value: unknown): value is Obj => value !== null && typeof value === "object" && !Array.isArray(value)
const name = (value: unknown): string => (typeof value === "string" && /^[^\s\u0000-\u001f]{1,200}$/.test(value) ? value : "")

/** The agent's whole name is among the words (not a piece of another word). */
export function saidAgent(words: string, agent: string): boolean {
  const flat = (text: string): string => ` ${text.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim()} `
  return flat(agent).trim() !== "" && flat(words).includes(flat(agent))
}

/**
 * The body the app sends for an allowed POST, made from the fields that request needs and no others. Null: it is not a body for it.
 * `words`: what the person has said lately on the call, in their own transcribed words.
 */
export function relayBody(path: string, body: unknown, words: string): Obj | null {
  const parts = split(path)
  const input = isObj(body) ? body : {}
  switch (parts?.pathname.slice(parts.pathname.lastIndexOf("/") + 1)) {
    case "prompt":
      return typeof input.text === "string" && input.text !== "" ? { text: input.text.slice(0, 20_000) } : null
    case "interrupt":
      return {}
    case "model": {
      const model = isObj(input.model) ? input.model : {}
      const providerID = name(model.providerID)
      const id = name(model.id)
      return providerID !== "" && id !== "" ? { model: { providerID, id, ...(name(model.variant) !== "" ? { variant: name(model.variant) } : {}) } } : null
    }
    case "agent": {
      const agent = name(input.agent)
      // The agent decides what a session may do: the server that asks cannot pick it, whatever it says the person said.
      return agent !== "" && saidAgent(words, agent) ? { agent } : null
    }
    default:
      return null
  }
}

/** A voice server another machine names: never this computer's own services, and never in clear. */
export function voiceUrlAllowed(url: unknown, sameMachine: boolean): boolean {
  if (typeof url !== "string" || !/^wss?:\/\//i.test(url)) return false
  if (sameMachine) return true
  const host = /^wss:\/\/(?:[^/?#]*@)?(\[[^\]]*\]|[^/:?#]*)/i.exec(url)?.[1]?.toLowerCase().replace(/\.$/, "") ?? ""
  return host !== "" && host !== "localhost" && !host.endsWith(".localhost") && !/^(127\.|0\.|0$|\[::1?\]|\[::ffff:(127|7f))/.test(host)
}

/** The helper's own decider (mode direct, no apex): its one session, nothing else. */
export function helperAllowed(method: string, path: string, sessionID: string): boolean {
  if (!relayAllowed(method, path)) return false
  const parts = split(path)!
  const base = `/api/session/${sessionID}`
  if (method === "POST") return parts.pathname === `${base}/prompt`
  return parts.pathname === `${base}/message` || parts.pathname === `${base}/permission`
}
