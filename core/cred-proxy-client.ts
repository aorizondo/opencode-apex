/**
 * Lado plugin de los proxies de credenciales: habla con el daemon por su API de control
 * (daemon/cred-proxy.ts). Lo que el daemon guarda vive solo en su memoria: un reinicio del
 * daemon borra los proxies, y el error lo dice.
 */

import type { DaemonPaths } from "../daemon/shared.js"
import { DaemonError, ensureDaemon } from "./daemon-client.js"

export type CredAuth = {
  readonly scheme: "bearer" | "basic" | "header"
  readonly header?: string
  readonly username?: string
  readonly secret: string
}

export interface CredProxyPort {
  /** Una sola llamada entrega secreto y permiso fijo (el daemon no lo amplía nunca). */
  open(input: {
    directory: string
    kdbxRealpath: string
    entryUuid: string
    name: string
    origin: string
    auth: CredAuth
    grant: { expiresAt?: number; uses?: number; writes: boolean }
  }): Promise<{ id: string; url: string; expiresAt?: number; usesLeft?: number }>
  list(directory: string): Promise<
    { id: string; name: string; origin: string; url: string; writes: boolean; expiresAt?: number; usesLeft?: number }[]
  >
  close(input: { directory: string; id?: string; name?: string }): Promise<{ closed: number }>
  /** Al cambiar la URL, el tipo, el nombre o el secreto, o al borrar: cierra en todos los directorios. */
  revoke(input: { kdbxRealpath: string; entryUuid: string }): Promise<{ closed: number }>
}

export class CredProxyError extends Error {}

const RESTART_NOTE = "the proxies live in the apex daemon's memory: if it restarted they are gone, call proxy_open again"

interface WireProxy {
  id: string
  name: string
  origin: string
  url: string
  writes: boolean
  expiresAt: number | null
  usesLeft: number | null
}

/** El daemon manda null para "sin límite"; el puerto lo expresa omitiendo el campo. */
function limits(wire: WireProxy): { expiresAt?: number; usesLeft?: number } {
  return {
    ...(wire.expiresAt === null ? {} : { expiresAt: wire.expiresAt }),
    ...(wire.usesLeft === null ? {} : { usesLeft: wire.usesLeft }),
  }
}

export function credProxyPort(options: { version: string; paths?: DaemonPaths }): CredProxyPort {
  async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
    let daemon: Awaited<ReturnType<typeof ensureDaemon>>
    try {
      daemon = await ensureDaemon({ version: options.version, spawn: true, paths: options.paths })
    } catch (error) {
      throw new CredProxyError(`apex daemon did not start: ${(error as Error).message}`)
    }
    if (!daemon) throw new CredProxyError("apex daemon is not running")
    try {
      return await daemon.request<T>(method, path, body)
    } catch (error) {
      // Un 4xx del daemon trae un mensaje sin valores: se pasa tal cual.
      if (error instanceof DaemonError && error.status !== undefined && error.status < 500) throw new CredProxyError(error.message)
      const reason = error instanceof DaemonError ? error.message : "apex daemon unreachable"
      throw new CredProxyError(`${reason}; ${RESTART_NOTE}`)
    }
  }

  return {
    async open(input) {
      const wire = await call<WireProxy>("POST", "/v1/cred/proxies", input)
      return { id: wire.id, url: wire.url, ...limits(wire) }
    },
    async list(directory) {
      const reply = await call<{ proxies: WireProxy[] }>("GET", `/v1/cred/proxies?directory=${encodeURIComponent(directory)}`)
      return reply.proxies.map((wire) => ({ id: wire.id, name: wire.name, origin: wire.origin, url: wire.url, writes: wire.writes, ...limits(wire) }))
    },
    close(input) {
      return call<{ closed: number }>("POST", "/v1/cred/close", input)
    },
    revoke(input) {
      return call<{ closed: number }>("POST", "/v1/cred/revoke", input)
    },
  }
}
