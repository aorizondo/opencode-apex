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
  /** The provider key, read for this call only. Remote engines only: local speech sends none. */
  readonly key?: string
}

export type VoiceDaemonReply = { text: string; lang?: string; ms: number; engine: string } | { error: string; code: string }

/** Local speech state as the daemon reports it (daemon/voice.ts). `unknown`: the daemon is not running, so nothing is known. */
export interface VoiceLocalStatus {
  readonly state: "not-installed" | "installing" | "ready" | "failed" | "unknown"
  readonly bytes: number
  readonly totalBytes: number
  readonly message: string
}

/** One piece of text for the daemon's Piper process (daemon/piper.ts). Everything that chooses what runs comes from the global config. */
export interface PiperSpeakRequest {
  readonly command: readonly string[]
  readonly voices: { readonly es?: string; readonly en?: string }
  readonly lang: "es" | "en"
  readonly text: string
  readonly speed?: number
  readonly idleMinutes: number
}

export type PiperDaemonReply = { audio: string; mime: string; ms: number } | { error: string; code: string }

export interface VoiceDaemonPort {
  transcribe(request: VoiceTranscribeRequest): Promise<VoiceDaemonReply>
  /** Local speech install state. Never starts the daemon. */
  localStatus(): Promise<VoiceLocalStatus>
  /** One part through Piper: the daemon starts its process on first use. The text travels in the body only. */
  piperSpeak(request: PiperSpeakRequest): Promise<PiperDaemonReply>
}

/** A Piper start waits up to 15 s for the server, then the read itself: the call waits longer than the default 10 s. */
const PIPER_CALL_TIMEOUT_MS = 60_000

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
      // Local speech asks for its install on consent: the plugin sends it for local-whisper only, never otherwise.
      const consent = request.engine === "local-whisper" ? { consent: true } : {}
      try {
        // `workbench: true` tells the daemon route the switch is on (daemon/routes.ts); the daemon has no plugin config.
        return await daemon.request<VoiceDaemonReply>("POST", "/workbench/voice/transcribe", { ...request, ...consent, workbench: true })
      } catch {
        return { error: "apex daemon unreachable", code: "network" }
      }
    },
    async piperSpeak(request) {
      let daemon: Awaited<ReturnType<typeof ensureDaemon>>
      try {
        daemon = await ensureDaemon({ version: options.version, spawn: true, paths: options.paths })
      } catch {
        return { error: "apex daemon did not start", code: "network" }
      }
      if (!daemon) return { error: "apex daemon is not running", code: "network" }
      try {
        return await daemon.request<PiperDaemonReply>("POST", "/workbench/voice/piper", { ...request, workbench: true }, PIPER_CALL_TIMEOUT_MS)
      } catch {
        return { error: "apex daemon unreachable", code: "network" }
      }
    },
    async localStatus() {
      const unknown: VoiceLocalStatus = { state: "unknown", bytes: 0, totalBytes: 0, message: "Local speech status is not available." }
      let daemon: Awaited<ReturnType<typeof ensureDaemon>>
      try {
        daemon = await ensureDaemon({ version: options.version, spawn: false, paths: options.paths })
      } catch {
        return unknown
      }
      if (!daemon) return unknown
      try {
        return await daemon.request<VoiceLocalStatus>("POST", "/workbench/voice/local-status", { workbench: true })
      } catch {
        return unknown
      }
    },
  }
}
