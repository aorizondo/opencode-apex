/**
 * The OS notice for new learn proposals (2.5.4), pure: parsing of `learn.pending` (counts only) and the throttle. At most
 * one notice per NOTICE_GAP_MS across every window (the last notice's time and ids are shared through `SharedNotice`);
 * what arrives meanwhile is added up and told once the gap has passed (the caller sets one timer for `due`). The same
 * announcement heard twice (several plugin instances, several servers, several windows) counts once.
 * gui/wb-panel.ts shows it with `Notifications.Notify`; test/learn-panel-ui.test.ts reads this.
 */
import { sayCount } from "./i18n"
import { say } from "./wb-proposals-text"

export const NOTICE_GAP_MS = 30 * 60_000
/** Announcement ids remembered to drop repeats. */
const SEEN_MAX = 200

export interface LearnPending {
  readonly added: number
  readonly skills: number
  readonly pending: number
  readonly id: string
}

export interface LearnNotice {
  readonly added: number
  readonly skills: number
  readonly pending: number
}

const count = (value: unknown): number | undefined => (typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined)

/** The counts of a `learn.pending` event (the host may wrap them in `data`), or undefined when they are not there. */
export function learnPendingOf(data: unknown): LearnPending | undefined {
  const obj = data && typeof data === "object" ? (data as Record<string, unknown>) : undefined
  const inner = obj && obj.data && typeof obj.data === "object" && "added" in (obj.data as object) ? (obj.data as Record<string, unknown>) : obj
  if (!inner) return undefined
  const added = count(inner.added)
  const skills = count(inner.skills)
  const pending = count(inner.pending)
  if (added === undefined || skills === undefined || pending === undefined || added === 0) return undefined
  return { added, skills: Math.min(skills, added), pending, id: typeof inner.id === "string" ? inner.id : "" }
}

export interface Throttle {
  /** An announcement arrived: a notice to show now, or `due` (when to call `flush`), or nothing (a repeat). */
  offer(event: LearnPending, now: number): { readonly notice?: LearnNotice; readonly due?: number }
  /** The gap has passed: the notice for what was added up meanwhile and nobody told yet, if anything. */
  flush(now: number): LearnNotice | undefined
}

/**
 * When the last notice was shown and which announcements it told, as every window of the app sees it (gui/wb-panel.ts keeps
 * it in the host's global `Store.Value`, which another window's `Set` updates too). A new or reloaded window reads it, so it
 * neither notifies again within the gap nor tells an announcement another window already told.
 */
export interface NoticeState {
  readonly at: number
  readonly ids: readonly string[]
}

export interface SharedNotice {
  get(): NoticeState | null | undefined
  set(state: NoticeState): void
}

/** Told ids kept in the shared state (the newest). */
const TOLD_MAX = 50

const stateOf = (value: NoticeState | null | undefined): NoticeState => ({
  at: value && typeof value.at === "number" && Number.isFinite(value.at) ? value.at : 0,
  ids: value && Array.isArray(value.ids) ? value.ids.filter((id): id is string => typeof id === "string") : [],
})

/** `shared` absent: the gap lives in this listener only (a test, or a host without the store). */
export function createThrottle(gapMs = NOTICE_GAP_MS, shared?: SharedNotice): Throttle {
  let own: NoticeState = { at: 0, ids: [] }
  const read = (): NoticeState => {
    if (!shared) return own
    try {
      return stateOf(shared.get())
    } catch {
      return own
    }
  }
  const write = (next: NoticeState): void => {
    own = next
    try {
      shared?.set(next)
    } catch {
      // the store is gone: this listener still keeps its own gap
    }
  }
  const seen: string[] = []
  let waiting: { id: string; at: number; added: number; skills: number }[] = []
  let pending = 0
  /** What is still untold: an announcement another window told (its id), or one that came before its notice (no id). */
  const untold = (state: NoticeState) => waiting.filter((event) => (event.id ? !state.ids.includes(event.id) : event.at > state.at))
  const take = (now: number, state: NoticeState): LearnNotice => {
    const told = untold(state)
    const notice = { added: told.reduce((sum, event) => sum + event.added, 0), skills: told.reduce((sum, event) => sum + event.skills, 0), pending }
    write({ at: now, ids: [...state.ids, ...told.map((event) => event.id).filter((id) => id !== "")].slice(-TOLD_MAX) })
    waiting = []
    return notice
  }
  return {
    offer(event, now) {
      if (event.id) {
        if (seen.includes(event.id)) return {}
        seen.push(event.id)
        if (seen.length > SEEN_MAX) seen.shift()
      }
      const state = read()
      if (event.id && state.ids.includes(event.id)) return {}
      waiting.push({ id: event.id, at: now, added: event.added, skills: event.skills })
      pending = event.pending
      if (state.at === 0 || now - state.at >= gapMs) return { notice: take(now, state) }
      return { due: state.at + gapMs }
    },
    flush(now) {
      const state = read()
      waiting = untold(state)
      if (waiting.length === 0) return undefined
      if (state.at !== 0 && now - state.at < gapMs) return undefined
      return take(now, state)
    },
  }
}

/** The notice in words: "N new learn proposals (K skills)" and how many wait. */
export function noticeText(locale: string | undefined | null, notice: LearnNotice): { title: string; body: string } {
  const head = sayCount(say, locale, "notify.title", notice.added)
  const title = notice.skills > 0 ? `${head} ${sayCount(say, locale, "notify.skills", notice.skills)}` : head
  return { title, body: sayCount(say, locale, "notify.body", notice.pending) }
}