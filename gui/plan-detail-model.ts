/**
 * Detail reads of the Desktop plan panel (pure: no host calls, so a test can drive it). One slot per session. Every read
 * has a number, and its answer is applied only while its number is the slot's current one: an older answer never
 * overwrites a newer one. A plan update that arrives while a read runs marks the slot stale; the read that ends then
 * asks for one more read, so the detail follows the file.
 */

/** What the panel shows of a detail read: loading, the Markdown, or a failure. */
export type DetailView = { state: "loading" } | { state: "ready"; markdown: string } | { state: "failed" }

interface Slot {
  view: DetailView
  seq: number
  running: boolean
  stale: boolean
}

/** `again`: the caller starts one more read, because a plan update came while this one ran. */
export type DetailNext = "none" | "again"

/** `read`: no read runs, so the caller starts one now. `wait`: a read runs and is marked stale. `none`: no detail is open. */
export type DetailUpdate = "none" | "read" | "wait"

export class DetailSlots {
  private readonly slots = new Map<string, Slot>()
  private last = 0

  isOpen(key: string): boolean {
    return this.slots.has(key)
  }

  view(key: string): DetailView | undefined {
    return this.slots.get(key)?.view
  }

  /** Opens the detail or reads it again: a new read number, so older answers are dropped. Returns the number. */
  start(key: string): number {
    const seq = ++this.last
    this.slots.set(key, { view: { state: "loading" }, seq, running: true, stale: false })
    return seq
  }

  /** The answer of read `seq`. Applied only while it is the slot's current read; an older or closed slot drops it. */
  finish(key: string, seq: number, view: DetailView): DetailNext {
    const slot = this.slots.get(key)
    if (!slot || slot.seq !== seq) return "none"
    slot.view = view
    slot.running = false
    return slot.stale ? "again" : "none"
  }

  /** A plan update: a running read is marked stale; an idle one is read now. */
  updated(key: string): DetailUpdate {
    const slot = this.slots.get(key)
    if (!slot) return "none"
    if (slot.running) {
      slot.stale = true
      return "wait"
    }
    return "read"
  }

  close(key: string): void {
    this.slots.delete(key)
  }
}
