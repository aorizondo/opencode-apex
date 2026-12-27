/**
 * Sessions the call's butler made (2.4.42): the person is told when each one ends, also after hanging up and after OpenCode restarted. The
 * butler records a session when it makes one (`Sent.created`); the register is a small file in the apex state folder, so a restart finds it.
 * A watcher looks every WATCH_MS at the sessions of this OpenCode server that are in the register: one that was seen working and is no longer,
 * or that never showed up for ENDED_MS, is finished. The notice is spoken when a call is running (the call says it by itself), and is always
 * sent to the open windows (`call.session-done`: a toast, a notification). A session the call followed to its end and read out is forgotten at
 * once, so it is not announced twice. Nothing leaves the register without a notice, except after RETAIN_MS.
 *
 * Pure but for the injected ports; the one live instance lives in core/wb-voice-call-rpc.ts.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"

export const WATCH_MS = 15_000
/** A session this young may not have started its turn yet. */
export const GRACE_MS = 20_000
/** A session never seen working counts as finished after this. */
export const ENDED_MS = 10 * 60_000
export const RETAIN_MS = 3 * 24 * 3600_000
const MAX_ENTRIES = 50

export interface CreatedEntry {
  readonly id: string
  readonly title: string
  readonly directory: string
  /** The OpenCode server that has it (its address): another server's watcher leaves it alone. */
  readonly server: string
  readonly lang: string
  readonly at: number
  /** Seen working at least once. */
  seen?: boolean
}

export interface CreatedDeps {
  readonly file: string
  readonly now: () => number
  readonly server: () => string
  /** The sessions running a turn on this server, as `GET /api/session/active` says. Null: it did not say. */
  readonly active: (directory: string) => Promise<ReadonlySet<string> | null>
  /** Tells the person. False: not delivered, keep it for the next time. */
  readonly notify: (entry: CreatedEntry) => Promise<boolean>
}

export interface CreatedWatch {
  record(entry: Omit<CreatedEntry, "at" | "seen">): void
  forget(id: string): void
  tick(): Promise<void>
  start(): void
  stop(): void
  entries(): readonly CreatedEntry[]
}

function read(file: string): CreatedEntry[] {
  try {
    const raw: unknown = JSON.parse(readFileSync(file, "utf8"))
    if (!Array.isArray(raw)) return []
    return raw.filter((e): e is CreatedEntry => typeof e === "object" && e !== null && typeof (e as CreatedEntry).id === "string" && typeof (e as CreatedEntry).at === "number")
  } catch {
    return []
  }
}

function write(file: string, entries: readonly CreatedEntry[]): void {
  try {
    mkdirSync(dirname(file), { recursive: true })
    const tmp = `${file}.${process.pid}.tmp`
    writeFileSync(tmp, JSON.stringify(entries.slice(-MAX_ENTRIES)), { mode: 0o600 })
    renameSync(tmp, file)
  } catch {
    // a register that cannot be written only loses the notice after a restart
  }
}

export function createCreatedWatch(deps: CreatedDeps): CreatedWatch {
  let timer: ReturnType<typeof setInterval> | undefined
  let busy = false
  const load = (): CreatedEntry[] => (existsSync(deps.file) ? read(deps.file) : [])

  const watch: CreatedWatch = {
    record(entry) {
      const all = load().filter((e) => e.id !== entry.id || e.server !== entry.server)
      all.push({ ...entry, at: deps.now() })
      write(deps.file, all)
      watch.start()
    },
    forget(id) {
      const all = load()
      const rest = all.filter((e) => !(e.id === id && e.server === deps.server()))
      if (rest.length !== all.length) write(deps.file, rest)
    },
    async tick() {
      if (busy) return
      busy = true
      try {
        const mine = load().filter((e) => e.server === deps.server())
        const now = deps.now()
        // One list per directory: the server answers per location.
        const lists = new Map<string, ReadonlySet<string> | null>()
        for (const entry of mine) {
          if (now - entry.at > RETAIN_MS) {
            watch.forget(entry.id)
            continue
          }
          if (now - entry.at < GRACE_MS) continue
          if (!lists.has(entry.directory)) lists.set(entry.directory, await deps.active(entry.directory).catch(() => null))
          const active = lists.get(entry.directory)
          if (active === null || active === undefined) continue
          if (active.has(entry.id)) {
            if (!entry.seen) {
              const all = load()
              const at = all.findIndex((e) => e.id === entry.id && e.server === entry.server)
              if (at >= 0) {
                all[at] = { ...all[at]!, seen: true }
                write(deps.file, all)
              }
            }
            continue
          }
          if (!entry.seen && now - entry.at < ENDED_MS) continue
          // Finished. The entry goes only once the person has been told.
          if (await deps.notify(entry).catch(() => false)) watch.forget(entry.id)
        }
      } finally {
        busy = false
      }
    },
    start() {
      if (timer) return
      timer = setInterval(() => void watch.tick(), WATCH_MS)
      timer.unref?.()
    },
    stop() {
      if (timer) clearInterval(timer)
      timer = undefined
    },
    entries: () => load(),
  }
  return watch
}

const spanish = (lang: string): boolean => /^es\b/i.test(lang)

/** What the call says when a session it made ends, in the call's language. */
export function sessionDoneLine(lang: string, title: string): string {
  const name = title.replace(/\s+/g, " ").trim().slice(0, 60)
  return spanish(lang) ? (name ? `Ha terminado la sesión ${name}.` : "Ha terminado una sesión que abrí.") : name ? `The session ${name} has finished.` : "A session I opened has finished."
}
