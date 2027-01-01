/**
 * `learn.*` methods of `apex-ui` (2.5.4): the learn proposals in the workbench Proposals tab.
 *
 *   - `learn.list` reads `<state>/apex/learn/proposals.json` (core/learn-store.ts) and answers the pending ones
 *     (`staged`), ranked as `/learn-pending` ranks them (`rankPending`: skills first, then the most sessions seen, then
 *     the most recent sighting). Read only.
 *   - `learn.decide` hands one id to a live learn controller's own approve or reject path (core/learn-bridge.ts): the one of
 *     the item's project or of this instance's directory when live, else any. It never writes the store itself. With no
 *     controller left in this process (learning off everywhere) it answers `learn-off`.
 *
 * The workbench's own proposals (`proposals.*`, the envelope store) stay apart: another store, other statuses and another
 * apply path.
 */
import type { WbHandlers } from "./workbench-rpc.js"
import { getLearnDecider, type LearnDecider, type LearnPlace } from "./learn-bridge.js"
import { lastSeenAt, rankPending, sightingsOf } from "./learn-proposals.js"
import { learnDirectory, readProposals, type StoredProposal } from "./learn-store.js"

export interface LearnRpcDeps {
  /** The learn store's directory. */
  readonly dir: () => string
  /** A live controller's approve and reject for an item of this project or directory, else any live one (core/learn-bridge.ts). */
  readonly decider: (want: LearnPlace) => LearnDecider | undefined
  /** The directory of the plugin instance that answers (the window's session), to prefer its own controller. */
  readonly directory?: () => string | undefined
}

const defaults = (): LearnRpcDeps => ({ dir: () => learnDirectory(), decider: getLearnDecider })

/** One pending learn proposal as the panels read it. */
export function learnView(item: StoredProposal) {
  const sightings = sightingsOf(item)
  return {
    id: item.id,
    type: item.type,
    title: item.title,
    body: item.body,
    evidence: item.evidence,
    confidence: item.confidence,
    flags: [...item.flags],
    action: item.staged?.action ?? null,
    ...(item.staged?.target ? { target: item.staged.target } : {}),
    ...(item.judge || item.waits ? { why: item.judge?.reason ?? item.waits } : {}),
    createdAt: item.createdAt,
    sightings: {
      count: sightings.length,
      sessions: new Set(sightings.map((sighting) => sighting.rootID)).size,
      first: item.createdAt,
      last: lastSeenAt(item),
    },
  }
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null
const badInput = { error: "input must be an object", code: "bad-input" }

export function learnHandlers(overrides: Partial<LearnRpcDeps> = {}): WbHandlers {
  const deps: LearnRpcDeps = { ...defaults(), ...overrides }
  return {
    "learn.list": async (input: unknown) => {
      if (!isObject(input)) return badInput
      try {
        const pending = rankPending(readProposals(deps.dir()).filter((item) => item.status === "staged"))
        return { items: pending.map(learnView), total: pending.length }
      } catch (error) {
        return { error: `learn proposals not read: ${error instanceof Error ? error.message : String(error)}`, code: "read-failed" }
      }
    },
    // One id at a time, through the controller (`/learn-approve <id>`, `/learn-reject <id>`). `status` is the
    // proposal's status after it; `text` is what the controller says to the person.
    "learn.decide": async (input: unknown) => {
      if (!isObject(input)) return badInput
      const id = typeof input.id === "string" ? input.id.trim() : ""
      if (!/^prop_[\w-]+$/.test(id)) return { error: "id must be a learn proposal id (prop_…)", code: "bad-input" }
      if (input.decision !== "approve" && input.decision !== "reject") return { error: "decision must be approve or reject", code: "bad-input" }
      // The controller of the item's own project (a project skill), else of this instance's directory, else any live one:
      // they share the store, so any of them decides the same way; one closing never leaves the others without a path.
      const item = readProposals(deps.dir()).find((entry) => entry.id === id)
      const directory = deps.directory?.()
      const decider = deps.decider({ ...(item?.projectId ? { projectId: item.projectId } : {}), ...(directory ? { directory } : {}) })
      if (!decider) return { error: "learning is off in this server (advisor.learn): nothing can be decided here", code: "learn-off" }
      const sessionID = typeof input.sessionID === "string" && input.sessionID ? input.sessionID : undefined
      try {
        const text = input.decision === "approve" ? await decider.approve([id], sessionID) : await decider.reject([id], sessionID)
        const after = readProposals(deps.dir()).find((item) => item.id === id)
        return { status: after?.status ?? "missing", id, text }
      } catch (error) {
        return { error: error instanceof Error ? error.message : String(error), code: "failed" }
      }
    },
  }
}