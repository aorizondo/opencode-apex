/**
 * Applying and undoing one vocabulary change in Hex (docs/HEX.md), and the proposal adapter of kind `hex` that the workbench's
 * Proposals tab uses to approve and roll back. Only code like this ever changes Hex: the agent proposes, this checks and applies.
 *
 * Every change keeps a copy of the whole list first (state backups), and a change that moves many entries (a replacement in a
 * full list: Hex only appends, so everything after the place is taken out and put back) also writes the crash snapshot.
 */
import { commonPrefix, keyOf, planChange, contains, words, type Entry } from "./hex-diff.js"
import type { Hex } from "./hex-source.js"
import { changeState, clearRestore, readState, writeRestore, type HexState } from "./hex-store.js"
import type { ProposalAdapter } from "./proposal-apply.js"
import type { Proposal } from "./proposals.js"

export interface HexContext {
  readonly dir: string
  readonly hex: Hex
  readonly now: () => number
}

export interface Payload {
  readonly key: string
  readonly term: string
  readonly heard: string
  /** The term that makes room, when Hex's first 128 are full. */
  readonly victim?: string
  /** True when that term was added by the person: applying means they accept losing it. */
  readonly theirs?: boolean
  readonly trial: { readonly before: number; readonly after: number; readonly clips: number }
}

export interface Change {
  readonly kind: "spelling" | "add" | "replace"
  readonly before: Entry[]
  readonly after: Entry[]
  readonly term: string
  readonly heard: string
  readonly victim?: string
  /** Where the replaced term stood, to put it back. */
  readonly victimAt?: number
}

export const pairKey = (term: string, heard: string): string => `${keyOf(term)}\u0000${words(heard).join(" ")}`

/** How much each term of the list is used: dictations of the last days (Hex's history) and the saved clips that contain it. */
export function usageOf(state: HexState, texts: readonly string[]): (term: string) => number {
  const all = [...texts, ...Object.values(state.clips).map((c) => c.hex ?? "")]
  return (term) => all.reduce((sum, text) => sum + (contains(text, term) ? 1 : 0), 0)
}

const same = (a: readonly Entry[], b: readonly Entry[]): boolean => a.length === b.length && commonPrefix(a, b) === a.length

/** Takes the list to `wanted`; a heavy move is guarded by the crash snapshot and by Hex being idle. Throws and puts the old list back on failure. */
async function commit(ctx: HexContext, before: Entry[], wanted: Entry[], heavy: boolean): Promise<void> {
  if (!heavy) {
    await ctx.hex.setVocabulary(wanted)
    return
  }
  const status = await ctx.hex.status()
  if (!status.idle) throw new Error(`${status.why ?? "Hex is busy"}: a replacement waits until Hex is idle`)
  writeRestore(ctx.dir, { at: ctx.now(), vocabulary: before })
  try {
    await ctx.hex.setVocabulary(wanted)
    if (!same(await ctx.hex.vocabulary(), wanted)) throw new Error("Hex did not keep the new list")
    clearRestore(ctx.dir)
  } catch (error) {
    await ctx.hex.setVocabulary(before).then(() => clearRestore(ctx.dir)).catch(() => undefined)
    throw error
  }
}

/**
 * Re-plans against Hex's list as it is now and applies. `by: "auto"` never takes a term the person added.
 * Throws with a plain reason when the list changed since the proposal (another victim) or Hex is busy.
 */
export async function applyChange(ctx: HexContext, payload: Payload, by: "person" | "auto", id: string, mode: "supervised" | "unsupervised"): Promise<Change> {
  const before = await ctx.hex.vocabulary()
  const state = readState(ctx.dir)
  const plan = planChange(before, payload, { owned: new Set(state.owned), usage: usageOf(state, ctx.hex.texts()), ...(payload.victim !== undefined ? { victim: payload.victim } : {}) })
  if (plan.kind === "refused") throw new Error(`outdated: ${plan.why}`)
  if (plan.kind === "replace" && payload.victim === undefined) throw new Error("outdated: Hex's list is full now and the proposal named no term to replace")
  if (plan.kind !== "replace" && payload.victim !== undefined && before.length >= 128) throw new Error("outdated: the list changed")
  if (plan.kind === "replace" && plan.theirs && by === "auto") throw new Error("the term to replace is yours: it needs your approval")
  const victimAt = plan.kind === "replace" ? before.findIndex((e) => keyOf(e.term) === keyOf(plan.victim)) : undefined
  await commit(ctx, before, plan.after, plan.kind === "replace")
  const change: Change = { kind: plan.kind, before, after: plan.after, term: payload.term, heard: payload.heard, ...(plan.kind === "replace" ? { victim: plan.victim, victimAt: victimAt! } : {}) }
  changeState(ctx.dir, (s) => {
    s.backups.push({ id, at: ctx.now(), vocabulary: before })
    if (plan.kind !== "spelling" && !s.owned.includes(keyOf(payload.term))) s.owned.push(keyOf(payload.term))
    s.learned.push({ id, term: payload.term, heard: payload.heard, at: ctx.now(), mode, gain: payload.trial, ...(change.victim ? { replaced: change.victim } : {}) })
  })
  return change
}

/** The inverse of a change on the list as it is now: the exact old list when nothing else moved, otherwise only this change taken out. */
export function inverse(current: readonly Entry[], change: Change): Entry[] {
  if (same(current, change.after)) return change.before.map((e) => ({ term: e.term, soundsLike: [...e.soundsLike] }))
  const heard = words(change.heard).join(" ")
  const out: Entry[] = []
  for (const e of current) {
    if (keyOf(e.term) !== keyOf(change.term)) out.push(e)
    else if (change.kind === "spelling") out.push({ term: e.term, soundsLike: e.soundsLike.filter((s) => words(s).join(" ") !== heard) })
    else {
      const left = e.soundsLike.filter((s) => words(s).join(" ") !== heard)
      // A term apex added that carries nothing else goes out altogether.
      if (left.length > 0) out.push({ term: e.term, soundsLike: left })
    }
  }
  if (change.kind === "replace" && change.victim) {
    const gone = change.before.find((e) => keyOf(e.term) === keyOf(change.victim!))
    if (gone && !out.some((e) => keyOf(e.term) === keyOf(gone.term))) out.splice(Math.min(change.victimAt ?? out.length, out.length), 0, { term: gone.term, soundsLike: [...gone.soundsLike] })
  }
  return out
}

/** Puts the change back; the person's later edits stay. Marks it undone and never learns it again. */
export async function undoChange(ctx: HexContext, change: Change, id: string): Promise<void> {
  const current = await ctx.hex.vocabulary()
  const wanted = inverse(current, change)
  if (!same(current, wanted)) await commit(ctx, current, wanted, current.length - commonPrefix(current, wanted) > 3)
  changeState(ctx.dir, (s) => {
    const item = s.learned.find((l) => l.id === id)
    if (item) item.undoneAt = ctx.now()
    const key = pairKey(change.term, change.heard)
    if (!s.rejected.includes(key)) s.rejected.push(key)
    if (change.kind !== "spelling") s.owned = s.owned.filter((k) => k !== keyOf(change.term))
  })
}

/** The adapter of kind `hex` for the workbench engine. `ctx` is read when used, so it follows the live Hex. */
export function hexAdapter(ctx: () => HexContext | undefined): ProposalAdapter {
  const applied = new Map<string, Change>()
  const need = (): HexContext => {
    const c = ctx()
    if (!c) throw new Error("Hex tuning is off")
    return c
  }
  return {
    async snapshot() {
      return { before: await need().hex.vocabulary() }
    },
    async apply(proposal: Proposal) {
      applied.set(proposal.id, await applyChange(need(), proposal.payload as unknown as Payload, "person", proposal.id, "supervised"))
    },
    async seal(proposal, snapshot) {
      const change = applied.get(proposal.id)
      applied.delete(proposal.id)
      return change ? { ...(snapshot as object), change } : snapshot
    },
    async restore(proposal, snapshot) {
      const change = (snapshot as { change?: Change } | undefined)?.change
      if (!change) throw new Error("this change has no record to undo")
      await undoChange(need(), change, proposal.id)
    },
  }
}
