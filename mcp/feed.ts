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
 * Último `seq` de callbacks recibido. Vive fuera del bucle SSE: sobrevive a las reconexiones y a
 * las paradas de las conexiones (mcp/idle-streams.ts), y el daemon repite desde ahí.
 */
export function callbackCursor() {
  let after: number | null = null
  return {
    after: () => after,
    observe: (frame: unknown) => {
      if (frame && typeof frame === "object" && typeof (frame as { seq?: unknown }).seq === "number")
        after = (frame as { seq: number }).seq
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
