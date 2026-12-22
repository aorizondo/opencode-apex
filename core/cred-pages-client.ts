/**
 * Lado plugin de las páginas de credenciales del móvil (daemon/cred-pages.ts): habla con el daemon por su
 * API de control (`/v1/credpages`). Todo queda en la memoria del daemon: si se reinicia, las páginas
 * desaparecen y la petición se cancela (el fallo sale como cancelación, sin valores).
 *
 * El código sale solo en `create` (para el push); no pasa a eventos, al formulario ni al registro. La página
 * lo comprueba al guardar o al mostrar: el plugin nunca lo verifica.
 */

import type { DaemonPaths } from "../daemon/shared.js"
import type { CredPagePort, CredPageStatus } from "./cred-ui.js"
import { ensureDaemon } from "./daemon-client.js"

export function credPagesPort(options: { version: string; paths?: DaemonPaths }): CredPagePort {
  async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
    const daemon = await ensureDaemon({ version: options.version, spawn: true, paths: options.paths })
    if (!daemon) throw new Error("apex daemon is not running")
    return daemon.request<T>(method, path, body)
  }

  return {
    async create(input) {
      try {
        const reply = await call<{ status: string; id?: string; url?: string; code?: string }>("POST", "/v1/credpages", input)
        if (reply.status === "ok" && reply.id && reply.url && reply.code) return { status: "ok", id: reply.id, url: reply.url, code: reply.code }
        return { status: reply.status === "no-tunnel" ? "no-tunnel" : "error" }
      } catch {
        return { status: "error" }
      }
    },
    async take(id) {
      try {
        const reply = await call<{ values?: Record<string, string> }>("POST", `/v1/credpages/${encodeURIComponent(id)}/take`, {})
        return reply.values ?? null
      } catch {
        return null
      }
    },
    async deliver(id, items) {
      try {
        const reply = await call<{ ok: boolean }>("POST", `/v1/credpages/${encodeURIComponent(id)}/deliver`, { items })
        return reply.ok === true
      } catch {
        return false
      }
    },
    async status(id): Promise<CredPageStatus | null | undefined> {
      try {
        const reply = await call<{ state: CredPageStatus | null }>("GET", `/v1/credpages/${encodeURIComponent(id)}`)
        return reply.state ?? null
      } catch {
        // Daemon caído o error: no sabemos nada de la página (undefined). Se vuelve a preguntar; el plazo la cierra.
        return undefined
      }
    },
    async resends(id): Promise<number | undefined> {
      try {
        const reply = await call<{ resends?: number }>("GET", `/v1/credpages/${encodeURIComponent(id)}`)
        return typeof reply.resends === "number" ? reply.resends : undefined
      } catch {
        return undefined
      }
    },
    async close(id) {
      try {
        await call("POST", `/v1/credpages/${encodeURIComponent(id)}/close`, {})
      } catch {
        // la página caduca sola con su plazo
      }
    },
  }
}
