/**
 * Lado plugin de las páginas de credenciales del móvil (daemon/cred-pages.ts): habla con el daemon por su
 * API de control (`/v1/credpages`). Todo queda en la memoria del daemon: si se reinicia, las páginas
 * desaparecen y la petición se cancela (el fallo sale como cancelación, sin valores).
 *
 * Nada de lo que devuelve aquí pasa a eventos, al formulario ni al registro: el código correcto NO está
 * en ninguna respuesta; `verify` solo dice si el escrito coincide.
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
        const reply = await call<{ status: string; id?: string; url?: string; viewID?: string }>("POST", "/v1/credpages", input)
        if (reply.status === "ok" && reply.id && reply.url) {
          // viewID: inline view (Android). Optional: an older daemon does not send it.
          return reply.viewID ? { status: "ok", id: reply.id, url: reply.url, viewID: reply.viewID } : { status: "ok", id: reply.id, url: reply.url }
        }
        return { status: reply.status === "no-tunnel" ? "no-tunnel" : "error" }
      } catch {
        return { status: "error" }
      }
    },
    async verify(id, code) {
      try {
        const reply = await call<{ ok: boolean }>("POST", `/v1/credpages/${encodeURIComponent(id)}/verify`, { code })
        return reply.ok === true
      } catch {
        return false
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
    async status(id) {
      try {
        const reply = await call<{ state: CredPageStatus | null }>("GET", `/v1/credpages/${encodeURIComponent(id)}`)
        return reply.state ?? null
      } catch {
        // Daemon caído: no sabemos nada de la página. El plazo de la petición la cierra.
        return null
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
