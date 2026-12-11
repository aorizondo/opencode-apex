/**
 * Plugin side of the callbacks: talks to the daemon's control API (daemon/main.ts,
 * callbackApi). Every call names the directory; the daemon refuses anything outside it.
 * Secrets never come back in a read: create returns the secret file path, not the secret.
 */

import type { DaemonPaths } from "../daemon/shared.js"
import { DaemonError, ensureDaemon } from "./daemon-client.js"

export class CallbacksError extends Error {}

export interface CallbackCreateInput {
  readonly directory: string
  readonly name: string
  readonly verify?: string
  readonly secret?: string
  readonly header?: string
  readonly encoding?: string
  readonly tokenIn?: string
  readonly public?: boolean
  readonly ttlDays?: number
}

export interface CallbackCreated {
  readonly id: string
  readonly name: string
  readonly url: string
  readonly publicUrl?: string
  /** null when verify is none (nothing to keep secret). */
  readonly secretFile: string | null
  readonly verify: string
  readonly tokenIn: string
}

export interface CallbackInfo {
  readonly id: string
  readonly name: string
  readonly verify: string
  readonly url: string
  readonly publicUrl?: string
  readonly pending: number
  readonly dropped: number
  readonly createdAt: number
}

/** A stored message as the daemon returns it. The body is data from an outside sender. */
export interface CallbackMessage {
  readonly messageID: string
  readonly callback: string
  readonly method: string
  readonly query: Record<string, string>
  readonly headers: Record<string, string>
  readonly body: string
  readonly bodyEncoding: "utf8" | "base64"
  readonly size: number
  readonly receivedAt: number
  readonly deliveryID?: string
}

export interface CallbacksPort {
  create(input: CallbackCreateInput): Promise<CallbackCreated>
  list(directory: string): Promise<CallbackInfo[]>
  /** By id or name, inside the directory. */
  remove(directory: string, idOrName: string): Promise<{ deleted: boolean }>
  messages(input: { directory: string; callback?: string; messageID?: string; limit?: number }): Promise<CallbackMessage[]>
  ack(directory: string, messageIDs: readonly string[]): Promise<{ acked: number }>
}

const RESTART_NOTE = "callbacks live on the apex daemon: if it restarted they are kept on disk, but its URL may have changed"

export function callbacksPort(options: { version: string; paths?: DaemonPaths }): CallbacksPort {
  async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
    let daemon: Awaited<ReturnType<typeof ensureDaemon>>
    try {
      daemon = await ensureDaemon({ version: options.version, spawn: true, paths: options.paths })
    } catch (error) {
      throw new CallbacksError(`apex daemon did not start: ${(error as Error).message}`)
    }
    if (!daemon) throw new CallbacksError("apex daemon is not running")
    try {
      return await daemon.request<T>(method, path, body)
    } catch (error) {
      // A 4xx from the daemon carries a message without values: passed on as it is.
      if (error instanceof DaemonError && error.status !== undefined && error.status < 500) throw new CallbacksError(error.message)
      const reason = error instanceof DaemonError ? error.message : "apex daemon unreachable"
      throw new CallbacksError(`${reason}; ${RESTART_NOTE}`)
    }
  }

  const query = (params: Record<string, string | number | undefined>) => {
    const search = Object.entries(params)
      .filter((entry): entry is [string, string | number] => entry[1] !== undefined && entry[1] !== "")
      .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`)
      .join("&")
    return search ? `?${search}` : ""
  }

  return {
    create(input) {
      return call<CallbackCreated>("POST", "/v1/callbacks", input)
    },
    async list(directory) {
      return (await call<{ callbacks: CallbackInfo[] }>("GET", `/v1/callbacks${query({ directory })}`)).callbacks
    },
    remove(directory, idOrName) {
      return call<{ deleted: boolean }>("DELETE", `/v1/callbacks/${encodeURIComponent(idOrName)}${query({ directory })}`)
    },
    async messages(input) {
      const search = query({ directory: input.directory, callback: input.callback, messageID: input.messageID, limit: input.limit })
      return (await call<{ messages: CallbackMessage[] }>("GET", `/v1/callbacks/messages${search}`)).messages
    },
    ack(directory, messageIDs) {
      return call<{ acked: number }>("POST", "/v1/callbacks/ack", { directory, messageIDs })
    },
  }
}
