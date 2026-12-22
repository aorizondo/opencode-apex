/**
 * Swarm attempts: who opens, links, escalates, corrects and closes each delegated step
 * (docs/design/METRICS.md §3). The plugin calls this tracker from plan.ts (delegation and
 * session events) and swarm.ts (escalation). It does not know the plugin context: I/O in the ledger.
 *
 * Rules:
 *   - The metrics-ledger.ts file is authoritative. Memory only keeps the queues of pending delegations
 *     (`[step N]` with no child yet) and a link cache; after a restart, `find`
 *     recovers the link from the file.
 *   - Attribution: a new child is paired with its parent's queue by the `[step N]` in its
 *     brief (first line of the first message). Without a mark in the brief, FIFO. With a mark that
 *     is not in the queue, it is not attributed (it is not one of our delegations).
 *   - On startup, an attempt open from another process with no linked child becomes `interrupted`. A
 *     linked attempt stays open (its child may finish after the restart) for up to 24 h.
 */

import {
  appendLine,
  briefTemplate,
  LEDGER_VERSION,
  ledgerDirectory,
  mergeAttempts,
  parseStepLine,
  readLedger,
  rotateLedger,
  scrubText,
  sizeOf,
  type AttemptClose,
  type AttemptView,
  type LedgerLine,
  type Outcome,
  type Risk,
  type StepLine,
  type Tokens,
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
  oracle?: { verdict: "go" | "no-go"; blockers: number }
}

/** An open attempt without a child older than this, linked or not, is closed on startup. */
export const STALE_OPEN_MS = 24 * 3_600_000

export class AttemptTracker {
  /** Pending `[step N]` delegations to link, per delegating session. */
  private readonly queues = new Map<string, { ref: AttemptRef; stepID: number }[]>()
  /** Cache of the child → attempt link (the file is the truth). */
  private readonly linked = new Map<string, AttemptRef>()
  /** Children we checked that are not ours: avoids rereading the file on every event. */
  private readonly misses = new Set<string>()
  private swept = false

  constructor(
    readonly dir: string,
    private readonly pid: number = process.pid,
    private readonly now: () => number = Date.now,
  ) {}

  /** Opens an attempt when delegating a step. Returns its reference; the line is written before assigning. */
  open(input: OpenInput): AttemptRef {
    const attempt = readLedger(this.dir).filter((line) => line.t === "open" && line.rootID === input.rootID && line.stepID === input.stepID).length + 1
    const attemptID = `${input.rootID}:${input.stepID}:${attempt}`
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
    queue.push({ ref, stepID: input.stepID })
    this.queues.set(input.parentSessionID, queue)
    return ref
  }

  /** Are there delegations from this session waiting for their child? */
  pending(parentSessionID: string): boolean {
    return (this.queues.get(parentSessionID)?.length ?? 0) > 0
  }

  /** Links the newly started child to its pending delegation. Undefined if it is not one of them. */
  link(childSessionID: string, input: LinkInput): AttemptRef | undefined {
    const queue = this.queues.get(input.parentSessionID)
    if (!queue?.length) return undefined
    const wanted = input.firstText ? parseStepLine(input.firstText)?.step : undefined
    const index = wanted === undefined ? 0 : queue.findIndex((entry) => entry.stepID === wanted)
    if (index < 0) return undefined
    const [entry] = queue.splice(index, 1)
    if (queue.length === 0) this.queues.delete(input.parentSessionID)
    const ref: AttemptRef = { ...entry!.ref, role: input.role }
    this.write({
      t: "link",
      v: LEDGER_VERSION,
      at: this.now(),
      attemptID: ref.attemptID,
      childSessionID,
      role: input.role,
      ...(input.requestedModel ? { requestedModel: input.requestedModel } : {}),
    })
    this.linked.set(childSessionID, ref)
    this.misses.delete(childSessionID)
    return ref
  }

  /** Attempt of a linked child: cache, or the file (after a restart). Undefined if it is not ours. */
  find(childSessionID: string): AttemptRef | undefined {
    const cached = this.linked.get(childSessionID)
    if (cached) return cached
    if (this.misses.has(childSessionID)) return undefined
    const hit = mergeAttempts(readLedger(this.dir)).filter((view) => view.child === childSessionID).pop()
    if (!hit) {
      this.misses.add(childSessionID)
      return undefined
    }
    const ref: AttemptRef = {
      attemptID: hit.attemptID,
      rootID: hit.open.rootID,
      stepID: hit.open.stepID,
      role: hit.role,
      ...(hit.open.risk ? { risk: hit.open.risk } : {}),
    }
    this.linked.set(childSessionID, ref)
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

  /** Continuation on a delivered or in-progress step: correction. */
  correction(childSessionID: string): boolean {
    const ref = this.find(childSessionID)
    if (!ref) return false
    return this.write({ t: "correction", v: LEDGER_VERSION, at: this.now(), attemptID: ref.attemptID })
  }

  /** Attempt close. If repeated (the child comes back after a NEEDS), the last line wins. */
  close(attemptID: string, input: CloseInput): boolean {
    const line: AttemptClose = {
      t: "close",
      v: LEDGER_VERSION,
      at: this.now(),
      attemptID,
      outcome: input.outcome,
      blockedMin: round(input.blockedMin),
      ...(input.actualModel ? { actualModel: input.actualModel } : {}),
      ...(input.wallMin !== undefined ? { wallMin: round(input.wallMin) } : {}),
      ...(input.turns !== undefined ? { turns: input.turns } : {}),
      ...(input.tokens ? { tokens: input.tokens } : {}),
      ...(input.costUSD !== undefined ? { costUSD: input.costUSD } : {}),
      ...(input.error ? { error: input.error.slice(0, 80) } : {}),
    }
    return this.write(line)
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
    })
  }

  /**
   * Case card of a closed step (METRICS §8): written at close and again when the note arrives; the
   * last card of the step wins. Returns false if the attempt is not a closed delegation.
   */
  card(attemptID: string): boolean {
    const ledger = readLedger(this.dir)
    const view = mergeAttempts(ledger).find((item) => item.attemptID === attemptID)
    const line = view ? cardFromView(view, this.now()) : undefined
    if (!line) return false
    // Tour counter: first try once per attempt. The card at close can still say firstTry false (the note
    // comes later), so it counts on the first card of the attempt that reports firstTry true.
    const earlier = ledger.some((item) => item.t === "card" && item.id === line.id && item.attempts === line.attempts && item.firstTry === true)
    const written = this.write(line)
    if (written && !earlier && line.firstTry && line.outcome !== "failed") countStat("swarm", "firstTry")
    return written
  }

  /** Attempts joined from the file (for tests and, in F2, the panel). */
  views(): AttemptView[] {
    return mergeAttempts(readLedger(this.dir))
  }

  /**
   * Closes as `interrupted` the unclosed attempts that are not from this process and have no child,
   * and the linked ones older than `STALE_OPEN_MS`. Returns how many it closed.
   */
  sweep(): number {
    const now = this.now()
    let closed = 0
    for (const view of mergeAttempts(readLedger(this.dir))) {
      if (view.close) continue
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

const CELL = Symbol.for("apex.metrics.attempts.v1")

/** The process tracker (plan.ts and swarm.ts share it; survives hot reloads). */
export function sharedTracker(): AttemptTracker {
  const bag = globalThis as Record<symbol, AttemptTracker | undefined>
  if (!bag[CELL]) bag[CELL] = new AttemptTracker(ledgerDirectory())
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
