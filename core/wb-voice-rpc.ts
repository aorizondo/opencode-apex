/**
 * `voice.*` methods of `apex-ui` (WORKBENCH.md §2, D11; V1 push-to-talk and read-aloud).
 *
 *   - voice.status: config only, no network. The strip reads it to decide what to draw.
 *   - voice.transcribe: checks the clip, then asks the person once per clip (the provider key is used in an
 *     outbound POST, so it is a proxy-write class approval: asked on every use, standing rule), reads the key from
 *     the apex credential store, and hands clip + key + engine name to the daemon (daemon/voice.ts). The key never
 *     goes back in a reply and is never logged. Errors are `{ error, code }` with fixed text.
 *   - voice.speak: V1 is the system voice only. The GUI speaks the text; no audio comes back.
 */

import { getConfig, type ApexConfig } from "./config.js"
import { getActiveCredStore } from "./cred.js"
import type { CredUiPort } from "./cred-ui.js"
import { voiceDaemonPort, type VoiceDaemonPort, type VoiceDaemonReply } from "./voice-client.js"
import { VoiceError, assertPcm16, base64ToBytes } from "./voice/engine.js"
import { RPC_MAX_AUDIO_BASE64, RPC_MAX_SECONDS, isRemoteStt, sttEngineIdOf, type SttEngineId } from "./voice/select.js"
import { APEX_VERSION } from "./version.js"
import type { EmptyInput, WbHandlers } from "./workbench-rpc.js"

export interface VoiceTranscribeInput {
  /** Base64 of PCM16 mono audio. */
  audio: string
  rate: number
  lang?: string
  /** The session the strip sits in: the approval form is shown there. */
  sessionID?: string
  /** Its workspace folder. */
  directory?: string
}

export interface VoiceSpeakInput {
  /** The text to read: the GUI takes it from the last assistant turn. */
  text?: string
  lang?: string
  voice?: string
}

type VoiceConfig = ApexConfig["voice"]
type Reply = Record<string, unknown>

export interface VoiceApprovalRequest {
  readonly sessionID: string
  readonly directory: string
  readonly credential: string
  readonly engine: SttEngineId
}

/** "once": the person allowed this clip. "no-ui": nobody could be asked. Anything else is a refusal. */
export type VoiceApprovalAnswer = "once" | "denied" | "no-ui"

/** Everything the handlers touch outside their own module. Tests inject fakes; the default reads the live state. */
export interface VoiceDeps {
  readonly config: () => VoiceConfig | null | undefined
  readonly hasKey: (credential: string) => boolean
  /** Called only after the person allowed the clip. Never logged, never returned. */
  readonly readKey: (credential: string) => string | undefined
  readonly approve: (request: VoiceApprovalRequest) => Promise<VoiceApprovalAnswer>
  readonly daemon: VoiceDaemonPort
}

/** Longest text `voice.speak` accepts. */
const MAX_SPEAK_CHARS = 20_000
/** How long the person has to answer the approval form. */
const APPROVAL_MS = 60_000

const fail = (code: string, error: string): Reply => ({ error, code })

/** The clip cap: the config value, clamped to what the daemon path carries (core/voice/select.ts). */
export function effectiveMaxSeconds(cfg: VoiceConfig): number {
  return Math.min(cfg.maxSeconds, RPC_MAX_SECONDS)
}

const DISABLED: Reply = { enabled: false, stt: "none", tts: "none", ready: false, maxSeconds: 0, lang: "auto" }

function enabledConfig(deps: VoiceDeps): VoiceConfig | undefined {
  const cfg = deps.config()
  return cfg?.enabled ? cfg : undefined
}

async function transcribe(deps: VoiceDeps, input: VoiceTranscribeInput | undefined): Promise<Reply> {
  const cfg = enabledConfig(deps)
  if (!cfg) return fail("disabled", "voice is off (voice.enabled)")
  if (cfg.stt.engine === "none") return fail("unsupported", "dictation is off (voice.stt.engine)")
  const engine = sttEngineIdOf(cfg.stt.engine)
  if (!engine) return fail("unsupported", "this speech engine is not available in this build")
  const credential = cfg.stt.credential
  if (!credential) return fail("no-key", "no credential is set for dictation (voice.stt.credential)")

  const audio = input?.audio
  if (typeof audio !== "string") return fail("unsupported", "audio must be a base64 string")
  if (audio.length > RPC_MAX_AUDIO_BASE64) return fail("too-long", `audio clip is longer than ${effectiveMaxSeconds(cfg)} s`)
  let pcm16: Uint8Array
  try {
    pcm16 = base64ToBytes(audio)
  } catch {
    return fail("unsupported", "audio must be base64 pcm16")
  }
  try {
    assertPcm16(pcm16, input?.rate as number, effectiveMaxSeconds(cfg))
  } catch (err) {
    if (err instanceof VoiceError) return fail(err.code, err.message)
    throw err
  }

  if (!deps.hasKey(credential)) return fail("no-key", "the dictation credential is not stored in apex")
  const answer = await deps.approve({ sessionID: input?.sessionID ?? "", directory: input?.directory ?? "", credential, engine })
  if (answer === "no-ui") return fail("no-ui", "nobody can approve the dictation request right now")
  if (answer !== "once") return fail("denied", "the person did not allow this clip")

  const key = deps.readKey(credential)
  if (!key) return fail("no-key", "the dictation credential has no value in apex")
  const reply: VoiceDaemonReply = await deps.daemon.transcribe({
    engine,
    lang: input?.lang ?? cfg.stt.lang,
    rate: input?.rate as number,
    audio,
    key,
  })
  if ("error" in reply) return fail(reply.code, reply.error)
  return reply.lang === undefined
    ? { text: reply.text, ms: reply.ms, engine: reply.engine }
    : { text: reply.text, lang: reply.lang, ms: reply.ms, engine: reply.engine }
}

function speak(deps: VoiceDeps, input: VoiceSpeakInput | undefined): Reply {
  const cfg = enabledConfig(deps)
  if (!cfg) return fail("disabled", "voice is off (voice.enabled)")
  if (cfg.tts.engine === "none") return { audio: null, engine: "none" }
  const text = typeof input?.text === "string" ? input.text.trim() : ""
  if (!text) return fail("unsupported", "text is required")
  if (text.length > MAX_SPEAK_CHARS) return fail("too-long", `text is longer than ${MAX_SPEAK_CHARS} characters`)
  // System voice: the GUI speaks the text itself. Nothing leaves the machine, so nothing is redacted here.
  return { audio: null, engine: "system" }
}

/** Handler map over the given deps. `voiceHandlers()` is this with the live deps. */
export function createVoiceHandlers(deps: VoiceDeps): WbHandlers {
  return {
    "voice.status": async (_input: EmptyInput) => {
      const cfg = enabledConfig(deps)
      if (!cfg) return { ...DISABLED }
      const ready = isRemoteStt(cfg.stt.engine) && !!cfg.stt.credential && deps.hasKey(cfg.stt.credential)
      return {
        enabled: true,
        stt: cfg.stt.engine,
        tts: cfg.tts.engine,
        ready,
        maxSeconds: effectiveMaxSeconds(cfg),
        lang: cfg.stt.lang,
      }
    },
    "voice.transcribe": async (input: VoiceTranscribeInput) => {
      try {
        return await transcribe(deps, input)
      } catch {
        // Fixed text: the cause may carry a key or a transcript.
        return fail("provider", "dictation failed")
      }
    },
    "voice.speak": async (input: VoiceSpeakInput) => speak(deps, input),
  }
}

// ============================================================================
// Live deps
// ============================================================================

let approvalPort: CredUiPort | undefined

/** Wires the credential UI port that asks the person to allow each clip. Without it, dictation refuses (`no-ui`). */
export function setVoiceApproval(ui: CredUiPort | undefined): void {
  approvalPort = ui
}

const ENGINE_LABEL: Record<SttEngineId, string> = { deepgram: "Deepgram", openai: "OpenAI" }

async function askClipApproval(request: VoiceApprovalRequest): Promise<VoiceApprovalAnswer> {
  if (!approvalPort) return "no-ui"
  try {
    const answer = await approvalPort.askApproval({
      sessionID: request.sessionID,
      directory: request.directory,
      title: "Allow one dictation clip",
      description: `Send one voice clip to ${ENGINE_LABEL[request.engine]} with the apex credential "${request.credential}". Asked on every clip.`,
      options: [
        { id: "deny", label: "Deny" },
        { id: "once", label: "Allow this clip" },
      ],
      timeoutMs: APPROVAL_MS,
    })
    if (answer.status !== "answered") return answer.reason === "no-ui" ? "no-ui" : "denied"
    return answer.option === "once" ? "once" : "denied"
  } catch {
    return "no-ui"
  }
}

export function defaultVoiceDeps(): VoiceDeps {
  return {
    config: () => getConfig()?.voice,
    hasKey: (credential) => getActiveCredStore()?.has(credential) ?? false,
    readKey: (credential) => {
      const entry = getActiveCredStore()?.get(credential)
      return entry?.password || entry?.value || undefined
    },
    approve: askClipApproval,
    daemon: voiceDaemonPort({ version: APEX_VERSION }),
  }
}

export function voiceHandlers(): WbHandlers {
  return createVoiceHandlers(defaultVoiceDeps())
}
