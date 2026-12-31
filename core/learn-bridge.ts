/**
 * Process-wide handles between the learn controller (advisor.ts, learn.ts) and the workbench (core/wb-learn-rpc.ts,
 * core/workbench-rpc.ts), 2.5.4. A leaf: it imports nothing of either side, so neither import order nor a cycle can
 * read a constant before it exists.
 *
 *   - The deciders: each controller's own approve and reject paths (`/learn-approve`, `/learn-reject`), one entry per plugin
 *     instance with learning on (a registry, as the GUI emitters are). The workbench never writes the learn store itself; it
 *     hands the ids to the controller of the item's project or directory when one is live, else to any live one.
 *   - The reviewers: each controller's `reviewText`, registered the same way, so closing one instance never leaves the others
 *     without one (advisor.ts keeps core/learn-reviewer.ts pointing at this registry).
 *   - The pending sink: one event per learning pass that left new pending proposals, with counts only (never a title or
 *     a body: the event may reach every client of the server). core/workbench-rpc.ts points it at the GUI emitters.
 */

/** The controller's approve and reject, run in the language of `sessionID` when given. Each answers the person's text. */
export interface LearnDecider {
  approve(ids: readonly string[], sessionID?: string): Promise<string>
  reject(ids: readonly string[], sessionID?: string): Promise<string>
}

/** What a learning pass announces: how many pending proposals it added, how many of those are skills, how many wait now. */
export interface LearnPendingCounts {
  readonly added: number
  readonly skills: number
  readonly pending: number
  /** An opaque id of this announcement, so a window that hears it from several plugin instances counts it once. */
  readonly id: string
}

const DECIDERS = Symbol.for("apex.learn.deciders.v2")
const REVIEWERS = Symbol.for("apex.learn.reviewers.v1")
const SINK = Symbol.for("apex.learn.pending-sink.v1")

type Bag = Record<symbol, unknown>

/** Where a controller runs: its plugin instance's directory and OpenCode project id, when known. */
export interface LearnPlace {
  readonly directory?: string
  readonly projectId?: string
}

interface Entry<T> extends LearnPlace {
  readonly value: T
}

/** One process-wide list per kind, oldest first. Each plugin instance with learning on adds its own entry. */
function listOf<T>(key: symbol): Entry<T>[] {
  const bag = globalThis as Bag
  bag[key] ??= []
  return bag[key] as Entry<T>[]
}

/** Adds an entry; the teardown removes exactly that entry (never another instance's), however often it runs. */
function addTo<T>(key: symbol, value: T, place: LearnPlace): () => void {
  const entry: Entry<T> = { value, ...(place.directory ? { directory: place.directory } : {}), ...(place.projectId ? { projectId: place.projectId } : {}) }
  listOf<T>(key).push(entry)
  return () => {
    const list = listOf<T>(key)
    const at = list.indexOf(entry)
    if (at >= 0) list.splice(at, 1)
  }
}

/** The live entry for `want`: the newest of the same project, else of the same directory, else the newest of all. */
function pickFrom<T>(key: symbol, want: LearnPlace): T | undefined {
  const list = listOf<T>(key)
  const newest = (match: (entry: Entry<T>) => boolean) => [...list].reverse().find(match)
  return (
    (want.projectId ? newest((entry) => entry.projectId === want.projectId) : undefined) ??
    (want.directory ? newest((entry) => entry.directory === want.directory) : undefined) ??
    list.at(-1)
  )?.value
}

/**
 * Registers one plugin instance's decider (each instance with learning on has its own controller; they share the store).
 * Returns the teardown, which removes only this one: the others keep answering `learn.decide`.
 */
export function addLearnDecider(decider: LearnDecider, place: LearnPlace = {}): () => void {
  return addTo(DECIDERS, decider, place)
}

/** The decider for an item of `want`'s project or directory when one is live there, else any live one; undefined when none is. */
export function getLearnDecider(want: LearnPlace = {}): LearnDecider | undefined {
  return pickFrom<LearnDecider>(DECIDERS, want)
}

/** A controller's `reviewText` (core/learn-reviewer.ts `Reviewer`), registered per instance like the deciders. */
export type LearnReview = (input: { rootID: string; label: string; text: string }) => Promise<boolean>

export function addLearnReviewer(review: LearnReview, place: LearnPlace = {}): () => void {
  return addTo(REVIEWERS, review, place)
}

export function getLearnReviewerFor(want: LearnPlace = {}): LearnReview | undefined {
  return pickFrom<LearnReview>(REVIEWERS, want)
}

/** Where `learn.pending` goes (the GUI emitters). Undefined: nobody listens, the announcement is dropped. */
export function setLearnPendingSink(sink: ((counts: LearnPendingCounts) => void) | undefined): void {
  ;(globalThis as Bag)[SINK] = sink
}

/** Sends one announcement with the four fields only. Never throws: a failing listener does not touch the pass. */
export function announceLearnPending(counts: LearnPendingCounts): void {
  const sink = (globalThis as Bag)[SINK] as ((counts: LearnPendingCounts) => void) | undefined
  if (!sink) return
  try {
    sink({ added: counts.added, skills: counts.skills, pending: counts.pending, id: counts.id })
  } catch {
    // the GUI emitter belongs to its instance; the learning pass goes on
  }
}