/**
 * `voice.*` methods of `apex-ui` (WORKBENCH.md §2, D11; V1 push-to-talk). Stubs until daemon/voice.ts lands.
 */
import type { EmptyInput, WbHandlers } from "./workbench-rpc.js"

export interface VoiceTranscribeInput {
  /** Base64 of PCM16 mono audio. */
  audio: string
  rate: number
  lang?: string
}

export interface VoiceSpeakInput {
  text?: string
  sessionID?: string
  messageID?: string
  lang?: string
  voice?: string
}

export function voiceHandlers(): WbHandlers {
  return {
    "voice.status": async (_input: EmptyInput) => ({ error: "not implemented", code: "not-implemented" }),
    "voice.transcribe": async (_input: VoiceTranscribeInput) => ({ error: "not implemented", code: "not-implemented" }),
    "voice.speak": async (_input: VoiceSpeakInput) => ({ error: "not implemented", code: "not-implemented" }),
  }
}
