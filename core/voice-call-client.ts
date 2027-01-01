/**
 * Plugin side of the voice call (2.4.20): the daemon's `/workbench/voice/call/<action>` routes (daemon/call.ts). Same shape as
 * the daemon voice lane (daemon/voice.ts). Replies carry fixed text only; the daemon holds the audio, the socket and the voice server's key.
 */

import type { DaemonPaths } from "../daemon/shared.js"
import { ensureDaemon } from "./daemon-client.js"

export type CallAction = "start" | "web" | "room" | "stop" | "mute" | "keep" | "state" | "result" | "progress" | "say" | "bye" | "toolresult" | "vocab"

export interface CallDaemonPort {
  /** `spawn`: start the daemon when it is not running (only a call being started does). Null: the daemon is not there. */
  post<T>(action: CallAction, body: Record<string, unknown>, spawn: boolean): Promise<T | null>
}

export function callDaemonPort(options: { version: string; paths?: DaemonPaths }): CallDaemonPort {
  return {
    async post<T>(action: CallAction, body: Record<string, unknown>, spawn: boolean): Promise<T | null> {
      try {
        const daemon = await ensureDaemon({ version: options.version, spawn, paths: options.paths })
        if (!daemon) return null
        return await daemon.request<T>("POST", `/workbench/voice/call/${action}`, { ...body, workbench: true }, 15_000)
      } catch {
        return null
      }
    },
  }
}
