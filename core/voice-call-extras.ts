/**
 * What the call's butler can do besides directing sessions (2.4.42): change the agent of a session, list, create and delete OpenCode
 * automations, and pass the call to the butler of another server. Reached by `ButlerServer.extra`; the risk gate of the butler has already
 * looked at a creation or a deletion by the time `run` is called.
 *
 * Normal permissions apply, nothing is bypassed:
 *   - An automation made here only SENDS A PROMPT (to a session, which has its own permissions) at a time, every interval or on a cron.
 *     Code and shell actions, which would run without a session's permission rules, cannot be made from a voice call; nor can event triggers.
 *   - OpenCode's own server applies its rules to each request, the ones a person's app would send.
 *   - The agent switch is the same request the app's own selector sends.
 * Pure but for the injected `ServerJson`s.
 */

import type { ButlerAction } from "./voice/butler.js"
import type { ButlerExtras } from "./voice-call-butler.js"
import { plainLine, type RemoteServer } from "./voice-call-remote.js"
import type { ServerJson } from "./ui-server.js"
import { aliasOf } from "./voice-call-federation.js"

type Obj = Record<string, unknown>
const isObj = (value: unknown): value is Obj => value !== null && typeof value === "object" && !Array.isArray(value)
const text = (value: unknown): string => (typeof value === "string" ? value : "")
const cut = (value: string, max: number): string => (value.length > max ? `${value.slice(0, max)}…` : value)
const listOf = (body: unknown): Obj[] => (Array.isArray(body) ? body : isObj(body) && Array.isArray(body.data) ? body.data : []).filter(isObj)
const plain = (value: string): string => value.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim()

export interface ExtrasDeps {
  /** The butler's own server: where automations live. */
  readonly json: ServerJson
  /** Routes a session id, plain or `<alias>~<id>`, to the server that has it. */
  readonly sessionJson: (sessionID: string) => { readonly json: ServerJson; readonly id: string; readonly foreign: boolean } | null
  /** The other servers of the open app. */
  readonly servers: () => readonly RemoteServer[]
  /** Asks the app to start the next call with that server's butler. Absent: no handoff (the call was not made by the app). */
  readonly handoff?: (key: string) => void
}

/** Words that say the person is talking about agents ("cambia el agente a plan", "switch to build", "modo plan"): "build the project" is not one of them. */
const AGENT_WORD = /(^| )(agente?s?|agents?|modo|mode|cambia(r|lo|la)?|cambies?|pasa(lo|la)?|pon(lo|la|le)?|usa(r)?|switch|change|use|set|troque|mude|changer?|utilise|wechsle|wechsel|agenten|cambi|usi|агента?|режим)( |$)/

/** The person named that agent in those words: its whole name, not a piece of another word, and as an agent. */
export function namedAgent(words: string, agent: string): boolean {
  const name = plain(agent)
  const said = ` ${plain(words)} `
  return name !== "" && said.includes(` ${name} `) && AGENT_WORD.test(said.replace(` ${name} `, " "))
}

const ok = (reply: { status: number } | null): boolean => !!reply && reply.status < 300

function describe(a: Obj): string {
  const t = isObj(a.trigger) ? a.trigger : {}
  const when = text(t.type) === "at" ? `at ${text(t.at)}` : text(t.type) === "every" ? `every ${text(t.every)}` : text(t.type) === "cron" ? `cron ${text(t.cron)}` : text(t.type) === "event" ? "on an event" : text(t.type)
  const next = typeof a.nextDueAt === "number" || typeof a.nextDueAt === "string" ? ` | next ${String(a.nextDueAt).slice(0, 25)}` : ""
  return `${plainLine(text(a.id), 100)} | ${plainLine(text(a.name), 60)} | ${plainLine(when, 100)} | ${plainLine(text(a.status), 30)}${next}`
}

export function createExtras(deps: ExtrasDeps): ButlerExtras {
  return {
    async run(action: ButlerAction, context) {
      switch (action.type) {
        case "agent": {
          // The agent decides what a session may do: only one the person named in their own words of this turn, never one the butler picked.
          if (!namedAgent(context.words, action.agent)) return { line: `[failed] the person did not name the agent ${action.agent} as an agent: ask them to say it ("change the agent to …")` }
          const target = action.session ?? context.origin
          if (target === "") return { line: "[failed] name the session whose agent should change" }
          const at = deps.sessionJson(target)
          if (!at) return { line: `[failed] there is no session ${target}` }
          const reply = await at.json("POST", `/api/session/${encodeURIComponent(at.id)}/agent`, { agent: action.agent })
          return ok(reply) ? { line: `[done] ${target} uses the agent ${action.agent} from its next model call` } : { line: `[failed] the agent of ${target} did not change${reply ? ` (${reply.status}): there may be no agent named ${action.agent}` : ""}` }
        }
        case "automations": {
          const reply = await deps.json("GET", "/api/experimental/automation")
          if (!ok(reply)) return { line: "[failed] the automations could not be read" }
          const lines = listOf(reply!.body).slice(0, 20).map(describe)
          return { line: `[automations] id | name | when | status\n${lines.join("\n") || "(none)"}` }
        }
        case "automation_create": {
          const target = action.session ?? context.origin
          const at = target === "" ? null : deps.sessionJson(target)
          // Automations live on the butler's server: a session of another server cannot be their target.
          if (at?.foreign) return { line: "[failed] an automation can only prompt a session of this server" }
          const trigger = action.when.at ? { type: "at", at: action.when.at } : action.when.every ? { type: "every", every: action.when.every } : action.when.cron ? { type: "cron", cron: action.when.cron } : undefined
          if (!trigger) return { line: "[failed] an automation needs a time: at, every or cron" }
          const reply = await deps.json("POST", "/api/experimental/automation", { name: action.name, ...(at ? { sessionID: at.id } : {}), trigger, action: { type: "prompt", prompt: action.prompt } })
          const made = ok(reply) ? (reply!.body as { data?: Obj } | null)?.data : undefined
          return made ? { line: `[done] automation ${text(made.id)} "${cut(action.name, 60)}" will prompt ${at ? "the session" : "a new one"} ${JSON.stringify(action.when)}` } : { line: `[failed] the automation was not made${reply ? ` (${reply.status})` : ""}: check the time ("in 20 minutes", "1 hour", a cron line)` }
        }
        case "automation_delete": {
          const reply = await deps.json("DELETE", `/api/experimental/automation/${encodeURIComponent(action.id)}`)
          return ok(reply) ? { line: `[done] automation ${action.id} deleted` } : { line: `[failed] automation ${action.id} was not deleted${reply ? ` (${reply.status})` : ""}` }
        }
        case "handoff": {
          if (!deps.handoff) return { line: "[failed] this call cannot be passed to another server" }
          const want = plain(action.server)
          const all = deps.servers()
          const exact = all.filter((s) => plain(s.name) === want || aliasOf(s.key) === action.server)
          const found = exact.length > 0 ? exact : all.filter((s) => plain(s.name).startsWith(want) || (want.length >= 3 && plain(s.name).includes(want)))
          if (found.length === 0) return { line: `[failed] there is no server named ${action.server}. Servers: ${all.map((s) => s.name).join(", ") || "(none)"}` }
          if (found.length > 1) return { line: `[failed] ${found.map((s) => s.name).join(" and ")} both match: ask which` }
          deps.handoff(found[0]!.key)
          return { line: `[done] the call will pass to the butler of ${found[0]!.name} as soon as you have said goodbye`, hangUp: true }
        }
        default:
          return { line: "[failed] not an extra action" }
      }
    },
  }
}
