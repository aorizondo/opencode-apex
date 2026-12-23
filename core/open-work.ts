/**
 * After a compaction: the subagents and background jobs of the session that are still open, as ONE ephemeral note.
 *
 * A summary can forget that a subagent is still working or a shell is still running; the model then starts a duplicate or
 * never collects the result. OpenCode's own `compaction_jobs` flag lists them in the checkpoint; this does it for hosts
 * without the flag, as a note in the request only (nothing is stored).
 *
 * It travels with the plan recite (plan.ts `reciteInto`): the same block, one `user` message marked APEX_RECITE_META, never a
 * second block. It therefore needs `plan.recite` on (default "after-compaction"); with `recite: "off"` there is no note.
 *
 * Life of the note: `session.compaction.ended` flags the session (`flagForNote`); the first `context` request after it reads
 * the open jobs (`collectOpenWork`, fresh at that moment) and stores the text (`setOpenWork`); the end of that turn clears it
 * (`clearOpenWork`). Nothing is stored when nothing is open.
 *
 * Run: bun test/open-work.test.ts
 */

/** Items one note lists, and the characters of each field (a shell command can be long). */
export const MAX_ITEMS = 20
export const MAX_FIELD = 120

const clip = (value: unknown, max = MAX_FIELD): string => {
  const text = String(value ?? "").replace(/\s+/g, " ").trim()
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

/** One line per running job of the session (GET /api/experimental/job?status=running: Job.Info of packages/schema/src/job.ts). */
export function openWorkLines(jobs: readonly unknown[]): string[] {
  const lines: string[] = []
  for (const raw of jobs) {
    const job = raw as { kind?: unknown; status?: unknown; id?: unknown; childSessionID?: unknown; agent?: unknown; description?: unknown; command?: unknown; title?: unknown; path?: unknown }
    if (job?.status !== undefined && job.status !== "running") continue
    switch (job?.kind) {
      case "subagent":
        lines.push(`- subagent ${clip(job.agent, 40)} (session ${clip(job.childSessionID, 60)}): ${clip(job.description)}`)
        break
      case "shell":
        lines.push(`- shell command (job ${clip(job.id, 60)}): ${clip(job.command)}`)
        break
      case "image":
      case "video":
        lines.push(`- ${job.kind} generation (job ${clip(job.id, 60)}) → ${clip(job.path)}`)
        break
      case "codemode":
        lines.push(`- code mode script (job ${clip(job.id, 60)})${job.title ? `: ${clip(job.title)}` : ""}`)
        break
      default:
        continue
    }
  }
  return lines
}

/** The note, or undefined when nothing is open. */
export function openWorkNote(jobs: readonly unknown[]): string | undefined {
  const lines = openWorkLines(jobs)
  if (lines.length === 0) return undefined
  const shown = lines.slice(0, MAX_ITEMS)
  return [
    "[apex · open work] The context was just compacted. These subagents and background jobs of this session are still running; the summary may not mention them. Each reports back when it finishes: do not start duplicates, and do not forget to use their results.",
    ...shown,
    ...(lines.length > shown.length ? [`… and ${lines.length - shown.length} more`] : []),
  ].join("\n")
}

/** Reads the session's own running jobs and builds the note. Undefined when none, or when they cannot be read. Never throws. */
export async function collectOpenWork(
  request: (path: string) => Promise<{ ok: boolean; json?: unknown }>,
  sessionID: string,
): Promise<string | undefined> {
  try {
    const reply = await request(`/api/experimental/job?sessionID=${encodeURIComponent(sessionID)}&status=running`)
    if (!reply.ok) return undefined
    const body = reply.json as { data?: unknown } | unknown[] | undefined
    const list = Array.isArray(body) ? body : Array.isArray((body as { data?: unknown } | undefined)?.data) ? ((body as { data: unknown[] }).data) : []
    return openWorkNote(list)
  } catch {
    return undefined
  }
}

// ---------------------------------------------------------------------------
// Process-wide state
// ---------------------------------------------------------------------------

interface Cell {
  /** Sessions whose next request must look for open work. */
  flagged: Set<string>
  /** Session → the note for this turn. */
  notes: Map<string, string>
}

const CELL = Symbol.for("apex.open-work.v1")
const CAP = 500

function cell(): Cell {
  const bag = globalThis as Record<symbol, Cell | undefined>
  return (bag[CELL] ??= { flagged: new Set(), notes: new Map() })
}

/** A compaction ended in the session: its next request looks for open work. */
export function flagForNote(sessionID: string): void {
  const state = cell()
  if (state.flagged.size >= CAP) state.flagged.clear()
  state.flagged.add(sessionID)
}

/** True once per flag. */
export function takeFlag(sessionID: string): boolean {
  return cell().flagged.delete(sessionID)
}

export function setOpenWork(sessionID: string, note: string | undefined): void {
  const state = cell()
  if (note === undefined) return void state.notes.delete(sessionID)
  if (state.notes.size >= CAP) state.notes.clear()
  state.notes.set(sessionID, note)
}

export const openWorkFor = (sessionID: string): string | undefined => cell().notes.get(sessionID)

export function clearOpenWork(sessionID: string): void {
  cell().notes.delete(sessionID)
}
