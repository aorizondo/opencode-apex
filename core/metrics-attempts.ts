/**
 * Swarm attempts: who opens, links, escalates, corrects and closes each delegated step
 * (docs/design/METRICS.md §3). The plugin calls this tracker from plan.ts (delegation and
 * session events) and swarm.ts (escalation). It does not know the plugin context: I/O in the ledger.
 *
 * Rules:
 *   - The metrics-ledger.ts file is authoritative. Memory only keeps the queues of pending delegations
 *     (`[step N]` with no child yet) and a link cache; after a restart, `find`
 *     recovers the link from the file.
 *   - Attribution (2.5.2): a new child is paired with its parent's queue by the `[step N]` mark found in the first
 *     5 non-empty lines of its first message (OpenCode puts a line of its own before the brief). With a mark that is
 *     not in the queue, it is not attributed. Several entries for that step: the requested role first, then the
 *     oldest. Without a mark: linked only when exactly one entry waits and it is younger than 60 s.
 *   - A waiting entry leaves the queue when its `subagent` call ends without a child (`drop`), and after 10 minutes
 *     unlinked it is closed `interrupted`.
 *   - On startup, an attempt open from another process that is gone, with no linked child, becomes `interrupted`. A
 *     linked attempt stays open (its child may finish after the restart) for up to 24 h. An attempt of another live
 *     process is never closed.
 */

import {
  appendLine,
  briefTemplate,
  cardKey,
  findStepLine,
  LEDGER_VERSION,
  ledgerDirectory,
  mergeAttempts,
  readLedger,
  rotateLedger,
  scrubText,
  sizeOf,
  type AttemptClose,
  type AttemptOpen,
  type AttemptView,
  type CorrectionPhase,
  type LedgerLine,
  type Outcome,
  type ReviewMark,
  type Risk,
  type StepLine,
  type Tokens,
  type Verdict,
} from "./metrics-ledger.js"
import { cardFromView } from "./metrics-cards.js"
import { countStat } from "./tour-stats.js"


export interface AttemptRef {
  attemptID: string
  rootID: string
  stepID: number
  /** Chosen subagent; comes from the child when linked. */
  role?: string
  /** Risk declared in the `[step N]` line; exploration only runs on `low`. */
  risk?: Risk
}

export interface OpenInput {
  rootID: string
  stepID: number
  /** Session that delegates (the step's parent). */
  parentSessionID: string
  goalVersion: number
  role: string
  /** Model the delegation asked for (`model` of the call), when it names one. */
  requestedModel?: string
  /** Plan generation: the plan's `createdAt`. */
  planGen?: number
  /** Tool call id of the delegation: `drop` removes its entry when the call ends without a child. */
  callID?: string
  briefLen: number
  /** What Build declared in the `[step N]` line. */
  line: StepLine
  /** The brief itself. Only its template (`briefTpl`) is written; the text never reaches the ledger. */
  brief?: string
}

/** Panel fingerprints of a role (METRICS §2). Views: the swarm sets them, `open` writes them. */
export interface RoleFingerprints {
  promptHash?: string
  catalogFP?: string
}

const FINGERPRINTS = Symbol.for("apex.metrics.fingerprints.v1")

/** Set by the swarm (swarm.ts `register`): the fingerprints of a role, read lazily at each open. Undefined = none. */
export function setRoleFingerprints(source: ((role: string) => RoleFingerprints) | undefined): void {
  ;(globalThis as Record<symbol, unknown>)[FINGERPRINTS] = source
}

function fingerprintsOf(role: string): RoleFingerprints {
  const source = (globalThis as Record<symbol, ((role: string) => RoleFingerprints) | undefined>)[FINGERPRINTS]
  if (!source) return {}
  try {
    return source(role)
  } catch (error) {
    console.error(`[apex.metrics] fingerprints of ${role} unavailable, ignored: ${String(error)}`)
    return {}
  }
}

export interface LinkInput {
  parentSessionID: string
  /** First message of the child (its brief): the `[step N]` to pair it comes from there. */
  firstText?: string
  role: string
  requestedModel?: string
}

export interface CloseInput {
  outcome: Outcome
  actualModel?: string
  wallMin?: number
  blockedMin: number
  turns?: number
  tokens?: Tokens
  costUSD?: number
  error?: string
}

export interface NoteInput {
  verified?: boolean
  verifiedNote?: string
  closeNote?: string
  oracle?: Verdict
  /** A verdict received by the reviewed attempt (`verdict` writes it). */
  review?: ReviewMark
}

/** An open attempt without a child older than this, linked or not, is closed on startup. */
export const STALE_OPEN_MS = 24 * 3_600_000
/** A child with no `[step N]` mark is paired only with a lone entry younger than this. */
export const UNMARKED_LINK_MS = 60_000
/** A waiting entry unlinked for this long is closed `interrupted`. */
export const WAITING_MAX_MS = 10 * 60_000
/** Cap of each in-memory cache (links, misses, member-minute clocks): the file is the truth, so the oldest go first. */
export const CACHE_MAX = 1000

/** Drops the oldest entries of an insertion-ordered collection past its cap. */
function bound(collection: Map<string, unknown> | Set<string>, cap = CACHE_MAX): void {
  while (collection.size > cap) {
    const oldest = collection.keys().next()
    if (oldest.done) return
    collection.delete(oldest.value)
  }
}

/** Whether a process is alive: signal 0 (EPERM means it exists under another user). */
export function processAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === "EPERM"
  }
}

interface Waiting {
  ref: AttemptRef
  stepID: number
  /** When the attempt was opened. */
  at: number
  /** Role the delegation asked for. */
  role: string
  callID?: string
}

export class AttemptTracker {
  /** Pending `[step N]` delegations to link, per delegating session. */
  private readonly queues = new Map<string, Waiting[]>()
  /** Cache of the child → attempt link (the file is the truth). */
  private readonly linked = new Map<string, AttemptRef>()
  /** Children we checked that are not ours: avoids rereading the file on every event. */
  private readonly misses = new Set<string>()
  /** Link time per attempt, and the first report and run end per child: the member's minutes (`memberMin`). */
  private readonly linkedAt = new Map<string, number>()
  private readonly reportAt = new Map<string, number>()
  private readonly endedAt = new Map<string, number>()
  private swept = false

  constructor(
    readonly dir: string,
    private readonly pid: number = process.pid,
    private readonly now: () => number = Date.now,
    private readonly alive: (pid: number) => boolean = processAlive,
  ) {}

  /** Opens an attempt when delegating a step. Returns its reference; the line is written before assigning. */
  open(input: OpenInput): AttemptRef {
    this.expire()
    const opens = readLedger(this.dir).filter((line): line is AttemptOpen => line.t === "open" && line.rootID === input.rootID && line.stepID === input.stepID)
    // The id keeps counting every open of the root's step (unique across plans); `attempt` counts within the generation.
    const attemptID = `${input.rootID}:${input.stepID}:${opens.length + 1}`
    const attempt = opens.filter((line) => line.planGen === input.planGen).length + 1
    const expectedMin = input.line.expectedMin
    const size = sizeOf(expectedMin)
    const rationale = scrubText(input.line.rationale, 120)
    // Panel segments (promptHash, briefTpl, catalogFP) are the workbench's recording (WORKBENCH W4): written only when it is on.
    const recording = attemptRecording()
    const fingerprints: RoleFingerprints = recording ? fingerprintsOf(input.role) : {}
    const briefTpl = recording ? briefTemplate(input.brief) : undefined
    this.write({
      t: "open",
      v: LEDGER_VERSION,
      at: this.now(),
      attemptID,
      rootID: input.rootID,
      stepID: input.stepID,
      goalVersion: input.goalVersion,
      attempt,
      pid: this.pid,
      ...(input.planGen !== undefined ? { planGen: input.planGen } : {}),
      ...(input.role && input.role !== "unknown" ? { role: input.role } : {}),
      ...(input.requestedModel ? { requestedModel: input.requestedModel } : {}),
      ...(input.line.taskClass ? { taskClass: input.line.taskClass } : {}),
      ...(input.line.risk ? { risk: input.line.risk } : {}),
      ...(expectedMin !== undefined ? { expectedMin } : {}),
      ...(size ? { size } : {}),
      ...(rationale ? { rationale } : {}),
      ...(input.line.reviews ? { reviews: input.line.reviews } : {}),
      briefLen: input.briefLen,
      ...(fingerprints.promptHash ? { promptHash: fingerprints.promptHash } : {}),
      ...(briefTpl ? { briefTpl } : {}),
      ...(fingerprints.catalogFP ? { catalogFP: fingerprints.catalogFP } : {}),
    })
    const ref: AttemptRef = { attemptID, rootID: input.rootID, stepID: input.stepID, role: input.role, ...(input.line.risk ? { risk: input.line.risk } : {}) }
    const queue = this.queues.get(input.parentSessionID) ?? []
    queue.push({ ref, stepID: input.stepID, at: this.now(), role: input.role, ...(input.callID ? { callID: input.callID } : {}) })
    this.queues.set(input.parentSessionID, queue)
    return ref
  }

  /** Are there delegations from this session waiting for their child? */
  pending(parentSessionID: string): boolean {
    this.expire()
    return (this.queues.get(parentSessionID)?.length ?? 0) > 0
  }

  /**
   * The `subagent` call `callID` ended without a child: its waiting entry leaves the queue and its attempt is closed
   * `interrupted`. False when no entry waits for that call (already linked, or not ours).
   */
  drop(callID: string): boolean {
    for (const [parent, queue] of this.queues) {
      const index = queue.findIndex((entry) => entry.callID === callID)
      if (index < 0) continue
      const [entry] = queue.splice(index, 1)
      if (queue.length === 0) this.queues.delete(parent)
      this.close(entry!.ref.attemptID, { outcome: "interrupted", blockedMin: 0, error: "no child" })
      return true
    }
    return false
  }

  /** Entries waiting longer than `WAITING_MAX_MS` leave the queue, closed `interrupted`. */
  private expire(): void {
    const cut = this.now() - WAITING_MAX_MS
    for (const [parent, queue] of this.queues) {
      const stale = queue.filter((entry) => entry.at <= cut)
      if (stale.length === 0) continue
      const kept = queue.filter((entry) => entry.at > cut)
      if (kept.length) this.queues.set(parent, kept)
      else this.queues.delete(parent)
      for (const entry of stale) this.close(entry.ref.attemptID, { outcome: "interrupted", blockedMin: 0, error: "no child" })
    }
  }

  /** Links the newly started child to its pending delegation. Undefined if it is not one of them. */
  link(childSessionID: string, input: LinkInput): AttemptRef | undefined {
    this.expire()
    const queue = this.queues.get(input.parentSessionID)
    if (!queue?.length) return undefined
    const wanted = input.firstText ? findStepLine(input.firstText)?.step : undefined
    let index: number
    if (wanted === undefined) {
      // No mark: only a lone, fresh entry is unambiguous.
      if (queue.length !== 1 || this.now() - queue[0]!.at > UNMARKED_LINK_MS) return undefined
      index = 0
    } else {
      const same = queue.map((entry, at) => ({ entry, at })).filter(({ entry }) => entry.stepID === wanted)
      if (same.length === 0) return undefined
      // The requested role first, then the oldest (the queue is in open order).
      index = (same.find(({ entry }) => entry.role === input.role) ?? same[0]!).at
    }
    const [entry] = queue.splice(index, 1)
    if (queue.length === 0) this.queues.delete(input.parentSessionID)
    const ref: AttemptRef = { ...entry!.ref, role: input.role }
    const at = this.now()
    this.linkedAt.set(ref.attemptID, at)
    bound(this.linkedAt)
    this.write({
      t: "link",
      v: LEDGER_VERSION,
      at,
      attemptID: ref.attemptID,
      childSessionID,
      role: input.role,
      ...(input.requestedModel ? { requestedModel: input.requestedModel } : {}),
    })
    this.remember(childSessionID, ref)
    this.misses.delete(childSessionID)
    return ref
  }

  /** Caches a child's attempt, newest last, within `CACHE_MAX`. */
  private remember(childSessionID: string, ref: AttemptRef): void {
    this.linked.delete(childSessionID)
    this.linked.set(childSessionID, ref)
    bound(this.linked)
  }

  /** Attempt of a linked child: cache, or the file (after a restart). Undefined if it is not ours. */
  find(childSessionID: string): AttemptRef | undefined {
    const cached = this.linked.get(childSessionID)
    if (cached) return cached
    if (this.misses.has(childSessionID)) return undefined
    const hit = mergeAttempts(readLedger(this.dir)).filter((view) => view.child === childSessionID).pop()
    if (!hit) {
      this.misses.add(childSessionID)
      bound(this.misses)
      return undefined
    }
    const ref: AttemptRef = {
      attemptID: hit.attemptID,
      rootID: hit.open.rootID,
      stepID: hit.open.stepID,
      role: hit.role,
      ...(hit.open.risk ? { risk: hit.open.risk } : {}),
    }
    this.remember(childSessionID, ref)
    return ref
  }

  /** Exploration draw of a linked child (F4): `explored` = the alternative model was assigned. */
  explore(childSessionID: string, draw: { explored: boolean; propensity: number; model?: string }): boolean {
    const ref = this.find(childSessionID)
    if (!ref) return false
    return this.write({ t: "explore", v: LEDGER_VERSION, at: this.now(), attemptID: ref.attemptID, ...draw })
  }

  /** Child escalation (`tune`): a `tune` line of the attempt. */
  tune(childSessionID: string, from: string, to: string, by: "build" | "plugin"): boolean {
    const ref = this.find(childSessionID)
    if (!ref) return false
    return this.write({ t: "tune", v: LEDGER_VERSION, at: this.now(), attemptID: ref.attemptID, from, to, by })
  }

  /** Child NEEDS: a cost, not a failure. */
  needs(childSessionID: string, kind: string): boolean {
    const ref = this.find(childSessionID)
    if (!ref) return false
    return this.write({ t: "needs", v: LEDGER_VERSION, at: this.now(), attemptID: ref.attemptID, kind })
  }

  /** Continuation on a delivered (`delivered`) or in-progress (`running`) step: correction. */
  correction(childSessionID: string, phase?: CorrectionPhase): boolean {
    const ref = this.find(childSessionID)
    if (!ref) return false
    return this.write({ t: "correction", v: LEDGER_VERSION, at: this.now(), attemptID: ref.attemptID, ...(phase ? { phase } : {}) })
  }

  /** The child's first report reached its parent: the end of the member's minutes. Later reports change nothing. */
  reported(childSessionID: string): boolean {
    const ref = this.find(childSessionID)
    if (!ref) return false
    if (!this.reportAt.has(childSessionID)) this.reportAt.set(childSessionID, this.now())
    bound(this.reportAt)
    return true
  }

  /** The child's run ended (succeeded or failed): the member's minutes end here when no report comes. */
  ended(childSessionID: string): boolean {
    const ref = this.find(childSessionID)
    if (!ref) return false
    if (!this.endedAt.has(childSessionID)) this.endedAt.set(childSessionID, this.now())
    bound(this.endedAt)
    return true
  }

  /**
   * A reviewer's verdict (its own report). Written on the reviewer's attempt; when that attempt's open row has
   * `reviews=N`, also on the reviewed attempt: the latest attempt of step N of the same root and plan generation opened
   * before the review (a legacy review, with no generation, takes the latest earlier attempt of the step). An attempt of a
   * reviewer (role `oracle`, class `review` or a `reviews=` of its own) is never the reviewed one. Returns the reviewed
   * attemptID, or undefined when there is none.
   */
  verdict(childSessionID: string, verdict: Verdict): string | undefined {
    const ref = this.find(childSessionID)
    if (!ref) return undefined
    this.note(ref.attemptID, { oracle: verdict })
    const views = mergeAttempts(readLedger(this.dir))
    const reviewer = views.find((view) => view.attemptID === ref.attemptID)
    const step = reviewer?.open.reviews
    if (!reviewer || step === undefined) return undefined
    const gen = reviewer.open.planGen
    const sameStep = (view: AttemptView) =>
      view.attemptID !== reviewer.attemptID &&
      !isReviewer(view) &&
      view.open.rootID === reviewer.open.rootID &&
      view.open.stepID === step &&
      (gen === undefined || view.open.planGen === gen)
    const target = views.filter((view) => sameStep(view) && view.open.at <= reviewer.open.at).pop()
    if (!target) return undefined
    const round = views.filter(sameStep).reduce((sum, view) => sum + view.reviews.length, 0) + 1
    this.note(target.attemptID, { review: { ...verdict, by: reviewer.attemptID, round } })
    this.card(target.attemptID)
    return target.attemptID
  }

  /** Attempt close. If repeated (the child comes back after a NEEDS), the last line wins. */
  close(attemptID: string, input: CloseInput): boolean {
    const memberMin = this.memberMinutes(attemptID)
    const line: AttemptClose = {
      t: "close",
      v: LEDGER_VERSION,
      at: this.now(),
      attemptID,
      outcome: input.outcome,
      blockedMin: round(input.blockedMin),
      ...(input.actualModel ? { actualModel: input.actualModel } : {}),
      ...(input.wallMin !== undefined ? { wallMin: round(input.wallMin) } : {}),
      ...(memberMin !== undefined ? { memberMin } : {}),
      ...(input.turns !== undefined ? { turns: input.turns } : {}),
      ...(input.tokens ? { tokens: input.tokens } : {}),
      ...(input.costUSD !== undefined ? { costUSD: input.costUSD } : {}),
      ...(input.error ? { error: input.error.slice(0, 80) } : {}),
    }
    const written = this.write(line)
    // The member's minutes are on the row now (a later close reads them back): its clocks are no longer needed.
    if (written) this.forgetClocks(attemptID)
    return written
  }

  /** Drops the link time of an attempt and the report and run-end times of its child. */
  private forgetClocks(attemptID: string): void {
    this.linkedAt.delete(attemptID)
    for (const [child, ref] of this.linked) {
      if (ref.attemptID !== attemptID) continue
      this.reportAt.delete(child)
      this.endedAt.delete(child)
    }
  }

  /**
   * Minutes from the link to the child's first report (its run's end, or now, when no report is known). The first
   * close's value is kept for later closes of the attempt. Undefined with no linked child.
   */
  private memberMinutes(attemptID: string): number | undefined {
    let linkAt = this.linkedAt.get(attemptID)
    let child: string | undefined
    for (const [id, ref] of this.linked) if (ref.attemptID === attemptID) child = id
    if (linkAt === undefined || child === undefined) {
      const view = mergeAttempts(readLedger(this.dir)).find((item) => item.attemptID === attemptID)
      if (view?.close?.memberMin !== undefined) return view.close.memberMin
      if (view?.linkAt === undefined) return undefined
      linkAt = view.linkAt
      child = view.child
    } else {
      const earlier = readLedger(this.dir).find((line): line is AttemptClose => line.t === "close" && line.attemptID === attemptID)
      if (earlier?.memberMin !== undefined) return earlier.memberMin
    }
    const end = (child !== undefined ? (this.reportAt.get(child) ?? this.endedAt.get(child)) : undefined) ?? this.now()
    return round(Math.max(0, end - linkAt) / 60_000)
  }

  /** Data arriving after close: Build's verification and the `oracle` verdict. */
  note(attemptID: string, input: NoteInput): boolean {
    const verifiedNote = scrubText(input.verifiedNote, 300)
    const closeNote = scrubText(input.closeNote, 300)
    return this.write({
      t: "note",
      v: LEDGER_VERSION,
      at: this.now(),
      attemptID,
      ...(input.verified !== undefined ? { verified: input.verified } : {}),
      ...(verifiedNote ? { verifiedNote } : {}),
      ...(closeNote ? { closeNote } : {}),
      ...(input.oracle ? { oracle: input.oracle } : {}),
      ...(input.review ? { review: input.review } : {}),
    })
  }

  /**
   * Case card of a closed step (METRICS §8): written at close and again when the note arrives; the
   * last card of the step wins. Returns false if the attempt is not a closed delegation.
   */
  card(attemptID: string): boolean {
    const ledger = readLedger(this.dir)
    const view = mergeAttempts(ledger).find((item) => item.attemptID === attemptID)
    const built = view ? cardFromView(view, this.now()) : undefined
    if (!built || !view) return false
    // Keyed by root, plan generation and step (2.5.2): a new plan of the root reuses step ids.
    const line = { ...built, id: cardKey(view.open) }
    // Tour counter: first try once per attempt. The card at close can still say firstTry false (the note
    // comes later), so it counts on the first card of the attempt that reports firstTry true.
    const earlier = ledger.some((item) => item.t === "card" && item.id === line.id && item.attempts === line.attempts && item.firstTry === true)
    const written = this.write(line)
    if (written && !earlier && line.firstTry && line.outcome !== "failed") countStat("swarm", "firstTry")
    return written
  }

  /**
   * The tiers were saved (`apex_swarm_models` action=set, 2.5.2): one `baseline` row with `scope: "tiers"`. It cuts no
   * member's history; the advice counts each member's attempts since the last one (METRICS.md §7).
   */
  baseline(tiers: readonly string[]): boolean {
    return this.write({ t: "baseline", v: LEDGER_VERSION, at: this.now(), scope: "tiers", tiers: [...tiers].slice(0, 20) })
  }

  /** Attempts joined from the file (for tests and, in F2, the panel). */
  views(): AttemptView[] {
    return mergeAttempts(readLedger(this.dir))
  }

  /**
   * Closes as `interrupted` the unclosed attempts that are not from this process and have no child,
   * and the linked ones older than `STALE_OPEN_MS`. Never an attempt of another process that is still alive
   * (it may link or close it). Returns how many it closed.
   */
  sweep(): number {
    const now = this.now()
    let closed = 0
    const live = new Map<number, boolean>()
    const otherAlive = (pid: number) => {
      if (pid === this.pid) return false
      if (!live.has(pid)) live.set(pid, this.alive(pid))
      return live.get(pid)!
    }
    for (const view of mergeAttempts(readLedger(this.dir))) {
      if (view.close) continue
      if (otherAlive(view.open.pid)) continue
      const orphan = view.child === undefined && view.open.pid !== this.pid
      const stale = view.child !== undefined && now - view.open.at > STALE_OPEN_MS
      if (!orphan && !stale) continue
      if (this.close(view.attemptID, { outcome: "interrupted", blockedMin: 0 })) closed++
    }
    return closed
  }

  /** Once per process: closes the orphans from the previous startup and rotates old months. */
  sweepOnce(): boolean {
    if (this.swept) return false
    this.swept = true
    try {
      const closed = this.sweep()
      const removed = rotateLedger(this.dir, this.now())
      if (closed || removed.length) console.error(`[apex.metrics] startup: ${closed} interrupted attempts closed, ${removed.length} old ledger months removed`)
    } catch (error) {
      console.error(`[apex.metrics] startup sweep failed, ignored: ${String(error)}`)
    }
    return true
  }

  /**
   * Takes over what an older plugin's tracker of this process holds in memory (an update applied with a reload): the
   * delegations still waiting for their child, which only memory has, and the link cache. Waiting entries of 2.5.1
   * have no time or role: they count from now, with the role of their reference. The old tracker's sweep flag is kept,
   * so a reload does not sweep again. Anything unreadable is skipped; never throws.
   */
  adopt(old: unknown): void {
    if (!old || typeof old !== "object") return
    try {
      const prior = old as { queues?: unknown; linked?: unknown; swept?: unknown }
      if (prior.queues instanceof Map) {
        for (const [parent, entries] of prior.queues as Map<unknown, unknown>) {
          if (typeof parent !== "string" || !Array.isArray(entries)) continue
          const queue = this.queues.get(parent) ?? []
          for (const raw of entries as { ref?: AttemptRef; stepID?: unknown; at?: unknown; role?: unknown; callID?: unknown }[]) {
            const ref = raw?.ref
            if (!ref || typeof ref.attemptID !== "string" || typeof raw.stepID !== "number") continue
            queue.push({
              ref,
              stepID: raw.stepID,
              at: typeof raw.at === "number" ? raw.at : this.now(),
              role: typeof raw.role === "string" ? raw.role : (ref.role ?? "unknown"),
              ...(typeof raw.callID === "string" ? { callID: raw.callID } : {}),
            })
          }
          if (queue.length) this.queues.set(parent, queue)
        }
      }
      if (prior.linked instanceof Map) {
        for (const [child, ref] of prior.linked as Map<unknown, AttemptRef>) if (typeof child === "string" && typeof ref?.attemptID === "string") this.remember(child, ref)
      }
      if (prior.swept === true) this.swept = true
    } catch (error) {
      console.error(`[apex.metrics] could not take over the previous tracker, ignored: ${String(error)}`)
    }
  }

  /** Writes a line; a failure is logged and does not stop the plan. */
  private write(line: LedgerLine): boolean {
    try {
      appendLine(this.dir, line)
      return true
    } catch (error) {
      console.error(`[apex.metrics] could not write ${line.t}, ignored: ${String(error)}`)
      return false
    }
  }
}

const round = (value: number): number => Math.round(value * 100) / 100

/** An attempt of a reviewer: role `oracle` (requested or linked), class `review`, or a `reviews=` of its own. */
const isReviewer = (view: AttemptView): boolean =>
  view.role === "oracle" || view.open.role === "oracle" || view.open.taskClass === "review" || view.open.reviews !== undefined

/**
 * Process cell of the tracker. The key changes whenever `AttemptTracker` gains a method or a field its callers rely on:
 * an update applied with `opencode reload` keeps the old plugin's tracker in the process, and the new code must never
 * get it (2.5.2: `ended`, `reported`, `verdict`, `drop`, `baseline` are new). v1 = 2.5.1 and before.
 */
const CELL = Symbol.for("apex.metrics.attempts.v2")
const OLD_CELLS = [Symbol.for("apex.metrics.attempts.v1")]

/** The process tracker (plan.ts and swarm.ts share it; survives hot reloads). */
export function sharedTracker(): AttemptTracker {
  const bag = globalThis as Record<symbol, AttemptTracker | undefined>
  if (!bag[CELL]) {
    const tracker = new AttemptTracker(ledgerDirectory())
    for (const key of OLD_CELLS) tracker.adopt(bag[key])
    bag[CELL] = tracker
  }
  return bag[CELL]
}

/**
 * Whether the workbench records panel segments (WORKBENCH W4). Process-wide, like the tracker: the plugin instance
 * that loaded last sets its own switch (index.ts), and its release clears the setting only while it is still the owner.
 * Unset: off.
 */
const RECORDING = Symbol.for("apex.metrics.attempts.recording.v1")

export function setAttemptRecording(on: () => boolean): () => void {
  const bag = globalThis as Record<symbol, (() => boolean) | undefined>
  bag[RECORDING] = on
  return () => {
    if (bag[RECORDING] === on) bag[RECORDING] = undefined
  }
}

function attemptRecording(): boolean {
  const on = (globalThis as Record<symbol, (() => boolean) | undefined>)[RECORDING]
  return on?.() === true
}
