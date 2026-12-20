/**
 * Voice strip of the Desktop plugin (WORKBENCH.md D11, V1): push-to-talk dictation into the composer and read-aloud.
 *
 * The strip sits above the composer (slot `composer.before`, next to the credential card) and shows only when
 * `voice.enabled` is on (RPC `voice.status`) and the client has an input device (web has none).
 *   - Dictate: Audio.StartCaptureAsync (16 kHz mono pcm16) → StopAsync → RPC `voice.transcribe` (plugin, then
 *     daemon/voice.ts, which calls the provider) → Composer.InsertText. The key never reaches this window.
 *   - Read aloud: the last assistant turn (Timeline.Turns) → RPC `voice.speak` (system voice: no audio back) →
 *     Audio.SpeakAsync.
 *   - Push-to-talk is a toggle here: `ui.button` offers onPress only, so press once to start and again to send.
 *
 * Any edit under gui/ means the person reloads the plugin and approves it again (gui/README.md).
 */

import plugin from "@opencode/plugin"
import ui from "@opencode/ui"
import { RPC_ID } from "./cred-types"

type WindowCtx = Parameters<Parameters<typeof plugin.defineWindow>[0]>[0]
type Obj = Record<string, unknown>
type Lang = "auto" | "es" | "en"
type Capture = AudioCaptureHandle

/** The `voice.status` reply (core/wb-voice-rpc.ts). */
interface VoiceStatus {
  enabled: boolean
  stt: string
  tts: string
  ready: boolean
  maxSeconds: number
  lang: string
}

const LANGS: readonly Lang[] = ["auto", "es", "en"]
/** The clip rate the engines take (core/voice/engine.ts). */
const RATE = 16000
/** Longest clip the daemon path carries (core/voice/select.ts RPC_MAX_SECONDS). */
const MAX_SECONDS = 24

function isObj(value: unknown): value is Obj {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function isLang(value: unknown): value is Lang {
  return typeof value === "string" && (LANGS as readonly string[]).includes(value)
}

/** The RPC method's result inside the HTTP body (`{ output }`, or `{ data: { output } }`). */
function outputOf(res: { ok: boolean; json?: unknown } | undefined): unknown {
  if (!res?.ok || !isObj(res.json)) return undefined
  if ("output" in res.json) return res.json.output
  return isObj(res.json.data) && "output" in res.json.data ? res.json.data.output : undefined
}

const BASE64_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"

/** Bytes → standard base64 (the RPC payload is JSON; the window has no btoa in its typings). */
function toBase64(bytes: Uint8Array): string {
  let out = ""
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i]
    const b = i + 1 < bytes.length ? bytes[i + 1] : 0
    const c = i + 2 < bytes.length ? bytes[i + 2] : 0
    const n = (a << 16) | (b << 8) | c
    out += BASE64_CHARS[(n >> 18) & 63] + BASE64_CHARS[(n >> 12) & 63]
    out += i + 1 < bytes.length ? BASE64_CHARS[(n >> 6) & 63] : "="
    out += i + 2 < bytes.length ? BASE64_CHARS[n & 63] : "="
  }
  return out
}

/** The voice strip of the window: dictation into the composer and read-aloud of the last reply (gui/init.ts is the entry). */
export function attachVoice(ctx: WindowCtx): void {
  const App = ctx.GetService("App")
  const Audio = ctx.GetService("Audio")
  const Composer = ctx.GetService("Composer")
  const Server = ctx.GetService("Server")
  const Timeline = ctx.GetService("Timeline")
  const changed = ctx.CreateSignal()

  let status: VoiceStatus | undefined
  let micOk = false
  let lang: Lang = "auto"
  let langChosen = false
  let recording: { capture: Capture; sessionID: string; directory: string } | undefined
  let busy = false
  let speaking = false
  let message = ""

  const sttOn = (s: VoiceStatus): boolean => s.stt !== "none"
  const ttsOn = (s: VoiceStatus): boolean => s.tts !== "none"
  const showsStrip = (): boolean => !!status && status.enabled && micOk && (sttOn(status) || ttsOn(status))

  async function refresh(): Promise<void> {
    const res = await Server.RpcAsync(RPC_ID, "voice.status", {}).catch(() => undefined)
    const out = outputOf(res)
    status = isObj(out) && typeof out.enabled === "boolean" ? (out as unknown as VoiceStatus) : undefined
    if (status && !langChosen && isLang(status.lang)) lang = status.lang
    changed.Fire()
  }

  async function detectMic(): Promise<void> {
    try {
      micOk = (await Audio.ListInputDevicesAsync()).length > 0
    } catch {
      micOk = false
    }
    changed.Fire()
  }

  async function start(sessionID: string, directory: string): Promise<void> {
    if (recording || busy || !status) return
    const cap = Math.max(1, Math.min(status.maxSeconds || MAX_SECONDS, MAX_SECONDS))
    try {
      const capture = await Audio.StartCaptureAsync({ sampleRate: RATE, channels: 1, format: "pcm16", maxSeconds: cap })
      if (!capture) {
        message = "No microphone is available."
        changed.Fire()
        return
      }
      recording = { capture, sessionID, directory }
      message = ""
      changed.Fire()
      // The capture stops itself at maxSeconds; this only flips the strip back and sends what was recorded.
      setTimeout(() => {
        if (recording?.capture === capture) void finish()
      }, (cap + 1) * 1000)
    } catch {
      message = "The microphone could not start."
      changed.Fire()
    }
  }

  async function finish(): Promise<void> {
    const rec = recording
    if (!rec) return
    recording = undefined
    busy = true
    message = "Transcribing…"
    changed.Fire()
    try {
      const bytes = await rec.capture.StopAsync()
      const res = await Server.RpcAsync(
        RPC_ID,
        "voice.transcribe",
        { audio: toBase64(bytes), rate: RATE, lang, sessionID: rec.sessionID, directory: rec.directory },
        { directory: rec.directory || undefined },
      ).catch(() => undefined)
      const out = outputOf(res)
      if (isObj(out) && typeof out.text === "string") {
        const text = out.text.trim()
        if (text === "") message = "No speech was recognized."
        else if (Composer.Active()) {
          Composer.InsertText(text)
          message = ""
        } else message = "No composer is open to insert the text."
      } else {
        message = isObj(out) && typeof out.error === "string" ? out.error : "Dictation failed."
      }
    } catch {
      message = "Dictation failed."
    }
    busy = false
    changed.Fire()
  }

  function onMic(sessionID: string, directory: string): void {
    if (recording) void finish()
    else void start(sessionID, directory)
  }

  async function speakLast(sessionID: string): Promise<void> {
    if (speaking) {
      Audio.StopSpeaking()
      speaking = false
      changed.Fire()
      return
    }
    const turns = Timeline.Turns(sessionID)
    const last = [...turns].reverse().find((turn) => turn.role === "assistant")
    if (!last || last.text.trim() === "") {
      message = "No assistant message to read."
      changed.Fire()
      return
    }
    const res = await Server.RpcAsync(RPC_ID, "voice.speak", { text: last.text, lang }).catch(() => undefined)
    const out = outputOf(res)
    if (!isObj(out) || out.engine !== "system") {
      message = isObj(out) && typeof out.error === "string" ? out.error : "Read aloud is not available."
      changed.Fire()
      return
    }
    speaking = true
    message = ""
    changed.Fire()
    try {
      await Audio.SpeakAsync(last.text)
    } catch {
      message = "Read aloud failed."
    }
    speaking = false
    changed.Fire()
  }

  ctx.AddSlot({
    id: "voice",
    at: "composer.before",
    // The key carries every field the strip draws from, so a change in any of them redraws it.
    render: (view, props) =>
      view.Memo("apex-voice", `${props.sessionId ?? ""}:${props.directory ?? ""}:${changed.Version()}`, () => {
        if (!status || !showsStrip()) return null
        const sid = props.sessionId ?? ""
        const dir = props.directory ?? ""
        const s = status
        return ui.row({ gap: 8, align: "center" }, [
          sttOn(s)
            ? ui.button({
                text: recording ? "Stop and send" : "Dictate",
                icon: "outline-audio",
                variant: "ghost",
                size: "small",
                pressed: !!recording,
                disabled: busy || (!recording && sid === ""),
                onPress: () => onMic(sid, dir),
              })
            : null,
          sttOn(s)
            ? ui.segmented({
                items: LANGS.map((id) => ({ id, label: id === "auto" ? "Auto" : id.toUpperCase() })),
                value: lang,
                onChange: (event) => {
                  const picked = event.value
                  if (!isLang(picked)) return
                  lang = picked
                  langChosen = true
                  changed.Fire()
                },
              })
            : null,
          ttsOn(s) && sid !== ""
            ? ui.button({
                text: speaking ? "Stop reading" : "Read aloud",
                icon: "waveform",
                variant: "ghost",
                size: "small",
                pressed: speaking,
                disabled: busy,
                onPress: () => void speakLast(sid),
              })
            : null,
          message ? ui.text(message, { size: 12, color: "text-weak" }) : null,
        ])
      }),
  })

  void refresh()
  void detectMic()
  App.RouteChanged.Connect(() => void refresh())
}
