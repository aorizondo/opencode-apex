/**
 * The keyboard shortcut with the Desktop app open (2.4.42). The app holds the call, so it is the one that knows where the person is looking:
 * each window tells the local apex its route (`call.route`: server, session, folder) and repeats it now and then; a note counts for
 * ROUTE_TTL_MS. When the shortcut (`apex-call`, `call.toggle`) arrives, this book decides: a fresh note means the app is there, so apex
 * asks the app (`call.shortcut` event, with a number) and waits a moment for it to answer (`call.route` with `ack`); only an answer makes
 * the press the app's. No note, or nobody answers (the app closed a second ago): the old path, a call made by the daemon on localhost.
 *
 * With two windows the one that changed session last wins. Pure but for the clock; the plugin owns the one book of its process.
 */

export const ROUTE_TTL_MS = 45_000
export const ACK_WAIT_MS = 1500

export interface RouteNote {
  readonly window: string
  readonly kind: string
  readonly server: string
  readonly sessionId: string
  readonly directory: string
  /** When the window last changed what it shows (the window's clock is not used: this is when the book heard of the change). */
  readonly changedAt: number
  readonly seenAt: number
}

export interface RouteInput {
  readonly window: string
  readonly route?: { readonly kind?: unknown; readonly server?: unknown; readonly sessionId?: unknown; readonly directory?: unknown }
  readonly ack?: unknown
  readonly closed?: unknown
}

export interface RouteBook {
  /** A window's note (or its goodbye with `closed`, or the answer to a shortcut with `ack`). */
  hear(input: RouteInput): void
  /** The window the shortcut belongs to, or null. */
  pick(): RouteNote | null
  /** Asks the app: `publish` sends the event with a fresh number; resolves true when a window answered it in time. */
  ask(publish: (nonce: string, window: string) => void, sleep?: (ms: number) => Promise<void>): Promise<boolean>
}

const text = (value: unknown, max: number): string => (typeof value === "string" ? value.slice(0, max) : "")

export function createRouteBook(now: () => number = Date.now): RouteBook {
  const notes = new Map<string, RouteNote>()
  const acked = new Set<string>()
  let seq = 0

  const fresh = (): RouteNote[] => {
    const t = now()
    for (const [id, n] of notes) if (t - n.seenAt > ROUTE_TTL_MS) notes.delete(id)
    return [...notes.values()]
  }

  return {
    hear(input) {
      const window = text(input.window, 80)
      if (window === "") return
      if (typeof input.ack === "string") acked.add(input.ack.slice(0, 40))
      if (input.closed === true) {
        notes.delete(window)
        return
      }
      const r = input.route
      if (!r) return
      const before = notes.get(window)
      const next = { kind: text(r.kind, 20), server: text(r.server, 300), sessionId: text(r.sessionId, 120), directory: text(r.directory, 1000) }
      const same = before && before.kind === next.kind && before.server === next.server && before.sessionId === next.sessionId
      notes.set(window, { window, ...next, changedAt: same ? before.changedAt : now(), seenAt: now() })
    },
    pick() {
      return fresh().sort((a, b) => b.changedAt - a.changedAt || b.seenAt - a.seenAt)[0] ?? null
    },
    async ask(publish, sleep = (ms) => new Promise<void>((done) => setTimeout(done, ms))) {
      const note = this.pick()
      if (!note) return false
      const nonce = `n${++seq}-${now().toString(36)}`
      publish(nonce, note.window)
      for (let waited = 0; waited < ACK_WAIT_MS; waited += 50) {
        if (acked.delete(nonce)) return true
        await sleep(50)
      }
      return acked.delete(nonce)
    },
  }
}
