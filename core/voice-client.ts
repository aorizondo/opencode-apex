/**
 * Plugin side of `voice.transcribe`: sends one clip and its engine to the daemon (daemon/voice.ts). Same shape as
 * core/callbacks-client.ts. The key travels in the request body over the daemon's bearer-protected control API
 * and is never returned; the daemon's replies carry fixed error text only.
 */

import type { DaemonPaths } from "../daemon/shared.js"
import { ensureDaemon } from "./daemon-client.js"

export interface VoiceTranscribeRequest {
  /** SttEngineId from core/voice/select.ts. */
  readonly engine: string
  readonly lang: string
  readonly rate: number
  /** Base64 of pcm16 mono. */
  readonly audio: string
  /** The provider key, read for this call only. */
  readonly key: string
}

export type VoiceDaemonReply = { text: string; lang?: string; ms: number; engine: string } | { error: string; code: string }

export interface VoiceDaemonPort {
  transcribe(request: VoiceTranscribeRequest): Promise<VoiceDaemonReply>
}

export function voiceDaemonPort(options: { version: string; paths?: DaemonPaths }): VoiceDaemonPort {
  return {
    async transcribe(request) {
      let daemon: Awaited<ReturnType<typeof ensureDaemon>>
      try {
        daemon = await ensureDaemon({ version: options.version, spawn: true, paths: options.paths })
      } catch {
        return { error: "apex daemon did not start", code: "network" }
      }
      if (!daemon) return { error: "apex daemon is not running", code: "network" }
      try {
        return await daemon.request<VoiceDaemonReply>("POST", "/workbench/voice/transcribe", request)
      } catch {
        return { error: "apex daemon unreachable", code: "network" }
      }
    },
  }
}
