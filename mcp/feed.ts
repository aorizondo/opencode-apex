/**
 * Lectores SSE de la child `apex` (mcp/apex-events.ts). Dos fuentes:
 *
 * - el feed de OpenCode, `GET /api/event`: UNA conexión sin filtro por proceso (el filtro va
 *   dentro, en mcp/events-core.ts). Si el servidor corta (4096 en cola), se reconecta y se
 *   marca el hueco;
 * - los callbacks del daemon, `GET /v1/callbacks/stream?directory=&after=<seq>`, con el token
 *   de daemon.json leído en cada conexión y el último `seq` para reanudar.
 *
 * Lo que llega se entrega síncrono (`onData`): el drenaje nunca espera a la redacción.
 */

import { readFileSync } from "node:fs"
import { daemonPaths } from "../daemon/shared.js"

export interface SseTarget {
  readonly url: string
  readonly headers: Record<string, string>
}

export interface SseOptions {
  /** null = no hay destino ahora (daemon apagado, sin URL): se reintenta más tarde. */
  readonly connect: () => SseTarget | null
  readonly onData: (data: unknown) => void
  readonly onGap: () => void
  readonly log: (message: string) => void
  readonly signal: AbortSignal
  readonly minBackoffMs?: number
  readonly maxBackoffMs?: number
}

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms)
    signal.addEventListener("abort", () => {
      clearTimeout(timer)
      resolve()
    }, { once: true })
  })

/** Las líneas `data:` de cada evento SSE, como JSON (los marcos que no son JSON se saltan). */
export function parseFrames(buffer: string): { frames: unknown[]; rest: string } {
  const normalized = buffer.replace(/\r\n/g, "\n")
  const parts = normalized.split("\n\n")
  const rest = parts.pop() ?? ""
  const frames: unknown[] = []
  for (const part of parts) {
    const data = part
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).replace(/^ /, ""))
      .join("\n")
    if (data.length === 0) continue
    try {
      frames.push(JSON.parse(data))
    } catch {
      // marco que no es JSON: no es un evento
    }
  }
  return { frames, rest }
}

/** Bucle de conexión con reintentos. Corre hasta que `signal` se aborta. */
export async function runSse(options: SseOptions): Promise<void> {
  const min = options.minBackoffMs ?? 1_000
  const max = options.maxBackoffMs ?? 15_000
  let backoff = min
  let announced = ""
  while (!options.signal.aborted) {
    const target = options.connect()
    if (!target) {
      if (announced !== "no-target") options.log("no target yet (daemon or server URL unknown), retrying")
      announced = "no-target"
      await sleep(backoff, options.signal)
      backoff = Math.min(max, backoff * 2)
      continue
    }
    try {
      const response = await fetch(target.url, {
        headers: { accept: "text/event-stream", ...target.headers },
        signal: options.signal,
      })
      if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`)
      announced = ""
      backoff = min
      const reader = response.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ""
      for (;;) {
        const { value, done } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        const parsed = parseFrames(buffer)
        buffer = parsed.rest
        for (const frame of parsed.frames) options.onData(frame)
      }
      options.log("stream closed by the server, reconnecting")
    } catch (error) {
      if (options.signal.aborted) return
      if (announced !== String((error as Error)?.message)) options.log(`stream: ${String((error as Error)?.message ?? error)}`)
      announced = String((error as Error)?.message)
    }
    if (options.signal.aborted) return
    options.onGap()
    await sleep(backoff, options.signal)
    backoff = Math.min(max, backoff * 2)
  }
}

/** Puerto y token del daemon (daemon.json, 0600), leídos en cada conexión. */
export function readDaemonControl(home: string): { port: number; token: string } | null {
  try {
    const info = JSON.parse(readFileSync(daemonPaths(home).info, "utf8")) as { port?: unknown; token?: unknown }
    return typeof info.port === "number" && typeof info.token === "string" ? { port: info.port, token: info.token } : null
  } catch {
    return null
  }
}

/**
 * Los callbacks del daemon para los streams de este proceso. Una conexión SSE a la vez; `after` es desde dónde se pide.
 * Cuando se abre un stream que va por detrás (`rewind`), la conexión se rehace desde su cursor: el daemon repite lo no leído y
 * cada stream se salta lo que ya entregó (mcp/events-core.ts). Así no importa qué stream se abrió primero.
 */
export function createCallbackFeed(options: {
  readonly target: (after: number | null) => SseTarget | null
  readonly onCallback: (data: Record<string, unknown>) => void
  /** El contador del almacén del daemon, al conectar y antes de lo que repite. */
  readonly onHead: (seq: number) => void
  readonly log: (message: string) => void
}) {
  let after: number | null = null
  let head: number | null = null
  let outer: AbortSignal | null = null
  let inner: AbortController | null = null

  const connect = (): Promise<void> => {
    inner?.abort()
    const mine = new AbortController()
    inner = mine
    if (outer?.aborted) mine.abort()
    else outer?.addEventListener("abort", () => mine.abort(), { once: true, signal: mine.signal })
    return runSse({
      connect: () => options.target(after),
      onData: (data) => {
        if (mine.signal.aborted || !data || typeof data !== "object") return
        const frame = data as Record<string, unknown>
        if (typeof frame.callback !== "string") {
          // `ready`: su `seq` es el del almacén, no el de un callback recibido, así que no mueve el cursor.
          if (typeof frame.seq !== "number") return
          head = frame.seq
          options.onHead(head)
          // Pedíamos desde un punto que el almacén no conoce (se rehízo): todo lo no leído, otra vez.
          if (frame.truncated === true) {
            after = null
            void connect()
          }
          return
        }
        if (typeof frame.seq === "number") {
          after = frame.seq
          if (head !== null && frame.seq > head) head = frame.seq
        }
        options.onCallback(frame)
      },
      // Sin hueco: al reconectar, el daemon repite desde `after`.
      onGap: () => undefined,
      log: options.log,
      signal: mine.signal,
    })
  }

  return {
    after: () => after,
    start: (signal: AbortSignal): Promise<void> => {
      outer = signal
      return connect()
    },
    /** Un stream necesita lo posterior a `from`; devuelve desde dónde lo tendrá. Sin conexión abierta, la próxima ya pide desde ahí. */
    rewind: (from: number): number => {
      const real = head !== null && from > head ? 0 : from
      if (after === null || real >= after) return real
      after = real
      if (inner && !inner.signal.aborted && outer && !outer.aborted) void connect()
      return real
    },
  }
}

/** Callbacks: el daemon empuja referencias desde el último `seq` conocido. */
export function callbackTarget(home: string, directory: string, after: number | null): SseTarget | null {
  const control = readDaemonControl(home)
  if (!control) return null
  const query = `directory=${encodeURIComponent(directory)}${after === null ? "" : `&after=${after}`}`
  return {
    url: `http://127.0.0.1:${control.port}/v1/callbacks/stream?${query}`,
    headers: { authorization: `Bearer ${control.token}` },
  }
}
