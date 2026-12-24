/**
 * Voice strip of the Desktop plugin (WORKBENCH.md D11, V1): push-to-talk dictation into the composer and read-aloud.
 *
 * The strip sits above the composer (slot `composer.before`, next to the credential card) and shows only when
 * `voice.enabled` is on (RPC `voice.status`) and there is dictation with an input device, or a read-aloud message.
 *   - Dictate: Audio.StartCaptureAsync (16 kHz mono pcm16) → StopAsync → RPC `voice.transcribe` (plugin, then
 *     daemon/voice.ts, which calls the provider) → Composer.InsertText. The key never reaches this window.
 *   - Read aloud: an icon in the composer's toolbar, next to the mic (last assistant turn, Timeline.Turns) and the "Read aloud" message menu item
 *     (session.message) → RPC `voice.speak`. System voice: Audio.SpeakAsync on the cleaned text. Speech model (opt-in,
 *     voice.tts.engine "model" or "openai"): `voice.speak` answers a read with its parts; each part is fetched with `voice.part`
 *     (one request each, the next one generated while the current one plays) and played with Audio.PlayBytesAsync.
 *     A model failure is shown in the strip with its reason; the system voice never reads instead.
 *   - Stop: stops the system voice and the clip, and ends the model read on the server (`voice.stop`).
 *   - Push-to-talk is a toggle here: `ui.button` offers onPress only, so press once to start and again to send.
 *
 * Any edit under gui/ means the person reloads the plugin and approves it again (gui/README.md).
 */

import plugin from "@opencode/plugin"
import ui from "@opencode/ui"
import { RPC_ID } from "./cred-types"
import { BASE64_ALPHABET, base64Decoder, lastSpokenText, modelReadOf, partOf, pickSystemVoice, speakOptions, statusRetrySeconds, ttsOn, type SystemPart } from "./voice-model"

type WindowCtx = Parameters<Parameters<typeof plugin.defineWindow>[0]>[0]
type Obj = Record<string, unknown>
type Lang = "auto" | "es" | "en"
type Capture = AudioCaptureHandle
/** One read-aloud turn: its directory, and the server's read ID once the model has one. */
interface Turn {
  directory: string
  readID?: string
}

/** The `voice.status` reply (core/wb-voice-rpc.ts). */
interface VoiceStatus {
  enabled: boolean
  stt: string
  tts: string
  ready: boolean
  maxSeconds: number
  lang: string
  /** Local speech install state (local-whisper only). */
  localSpeech?: { state: string; message: string }
}

const LANGS: readonly Lang[] = ["auto", "es", "en"]
/** Readable text for the daemon's codes that are not errors in the person's words (core/wb-voice-rpc.ts, daemon/voice.ts). */
const CODE_TEXT: Readonly<Record<string, string>> = {
  preparing: "Local speech is still installing. Try again when it is ready.",
  "runtime-missing": "Local speech is not installed. Turn local speech on to install it.",
}
/** Gap between status refreshes while the local runtime installs. */
const INSTALL_POLL_MS = 15_000
/** The clip rate the engines take (core/voice/engine.ts). */
const RATE = 16000
/** Longest clip the daemon path carries (core/voice/select.ts RPC_MAX_SECONDS). */
const MAX_SECONDS = 24
/** Read-aloud consent waits for the person (once per session), so the speak call allows 5 minutes. */
const SPEAK_TIMEOUT_S = 300
/** One part's generation: a 250-400 character part takes seconds; the server caps each request at 60 s. */
const PART_TIMEOUT_S = 120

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

const BASE64_CHARS = BASE64_ALPHABET

/** Characters decoded per frame: a part's audio (about 1 MB of base64) takes a few frames, never one long run. */
const DECODE_STEP = 65536

/**
 * Standard base64 → bytes (read-aloud audio), a step per frame. Decoding a part in one go (a char-by-char lookup
 * into a growing array) took the window's VM long enough that read-aloud stayed silent and the strip went away.
 */
async function fromBase64(text: string): Promise<Uint8Array> {
  const decoder = base64Decoder(text)
  while (!decoder.step(DECODE_STEP)) await task.wait()
  return decoder.bytes()
}

/**
 * Bytes → standard base64 (the RPC payload is JSON; the window has no btoa in its typings). A dictated clip is up to
 * a megabyte, so it is encoded a chunk per frame, like the decoder, and the chunks are joined once.
 */
async function toBase64(bytes: Uint8Array): Promise<string> {
  const chunks: string[] = []
  const STEP = 49152 // a multiple of 3: no padding inside the text
  for (let start = 0; start < bytes.length; start += STEP) {
    const end = Math.min(bytes.length, start + STEP)
    let out = ""
    for (let i = start; i < end; i += 3) {
      const a = bytes[i]
      const b = i + 1 < end ? bytes[i + 1] : 0
      const c = i + 2 < end ? bytes[i + 2] : 0
      const n = (a << 16) | (b << 8) | c
      out += BASE64_CHARS[(n >> 18) & 63] + BASE64_CHARS[(n >> 12) & 63]
      out += i + 1 < end ? BASE64_CHARS[(n >> 6) & 63] : "="
      out += i + 2 < end ? BASE64_CHARS[n & 63] : "="
    }
    chunks.push(out)
    if (end < bytes.length) await task.wait()
  }
  return chunks.join("")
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
  /** The read in progress. Stop clears it, so the reply that arrives later is dropped. */
  let current: Turn | undefined
  let message = ""
  let pollPending = false

  const sttOn = (s: VoiceStatus): boolean => s.stt !== "none"
  // Dictation needs a microphone; read-aloud does not.
  const showsStrip = (): boolean =>
    !!status && status.enabled && ((micOk && sttOn(status)) || (ttsOn(status) && message !== ""))

  /**
   * Failed `voice.status` reads in a row (apex reloading answers 400 for a moment). Each failure keeps the last status
   * and schedules one retry (statusRetrySeconds: a growing pause, then every 30 s while the window lives). A retry
   * already scheduled is not doubled by a route change, so the reads never run in parallel loops.
   */
  let statusFailures = 0
  let statusRetryPending = false

  async function refresh(): Promise<void> {
    const res = await Server.RpcAsync(RPC_ID, "voice.status", {}).catch(() => undefined)
    const out = outputOf(res)
    if (!(isObj(out) && typeof out.enabled === "boolean")) {
      // A failed read used to clear the status, and the strip vanished until the window reloaded. Keep the last one.
      statusFailures++
      if (!statusRetryPending) {
        statusRetryPending = true
        task.delay(statusRetrySeconds(statusFailures), () => {
          statusRetryPending = false
          void refresh()
        })
      }
      return
    }
    statusFailures = 0
    status = out as unknown as VoiceStatus
    if (status && !langChosen && isLang(status.lang)) lang = status.lang
    changed.Fire()
    // While the local runtime installs, the strip's progress line is refreshed; one pending refresh at a time.
    if (status?.localSpeech?.state === "installing" && !pollPending) {
      pollPending = true
      setTimeout(() => {
        pollPending = false
        void refresh()
      }, INSTALL_POLL_MS)
    }
  }

  /** The strip's line for local speech: the daemon's own text, with its install progress. */
  const localLine = (s: VoiceStatus): string => (s.localSpeech ? s.localSpeech.message : "")

  /** An installed system voice in the language (`es` or `en`), or undefined: the platform default then speaks. */
  async function systemVoice(language: string | undefined): Promise<string | undefined> {
    if (language !== "es" && language !== "en") return undefined
    const voices = await Promise.resolve().then(() => Audio.VoicesAsync()).catch(() => [])
    return pickSystemVoice(voices, language)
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
        { audio: await toBase64(bytes), rate: RATE, lang, sessionID: rec.sessionID, directory: rec.directory },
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
        const code = isObj(out) && typeof out.code === "string" ? out.code : ""
        message = CODE_TEXT[code] ?? (isObj(out) && typeof out.error === "string" ? out.error : "Dictation failed.")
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

  /** Stops what is read: the system voice, the clip, and the model read on the server (its requests stop with it). */
  function stopReading(): void {
    const turn = current
    current = undefined
    speaking = false
    Audio.StopSpeaking()
    Audio.Stop()
    if (turn?.readID) {
      void Server.RpcAsync(RPC_ID, "voice.stop", { readID: turn.readID }, { directory: turn.directory || undefined }).catch(() => undefined)
    }
    changed.Fire()
  }

  /** Reads `text` aloud. A second call while reading stops it. System voice: spoken here. Speech model: parts, in order. */
  async function speakText(sessionID: string, directory: string, text: string): Promise<void> {
    if (speaking) {
      stopReading()
      return
    }
    if (text.trim() === "") {
      message = "No assistant message to read."
      changed.Fire()
      return
    }
    const turn: Turn = { directory }
    current = turn
    speaking = true
    message = ""
    changed.Fire()
    try {
      await readTurn(turn, sessionID, text)
    } finally {
      if (current === turn) {
        current = undefined
        speaking = false
      }
      changed.Fire()
    }
  }

  /** One reply. Stopped meanwhile (`current` moved on): nothing more is done for it. */
  async function readTurn(turn: Turn, sessionID: string, text: string): Promise<void> {
    // The speak call waits for the person's consent (once per session), hence the long timeout.
    const res = await Server.RpcAsync(RPC_ID, "voice.speak", { text, lang, sessionID, directory: turn.directory }, { directory: turn.directory || undefined, timeout: SPEAK_TIMEOUT_S }).catch(() => undefined)
    const out = outputOf(res)
    if (current !== turn) {
      // Stopped while the consent form was open: the read the server made now ends, not at its TTL.
      const stale = modelReadOf(out)
      if (stale) void Server.RpcAsync(RPC_ID, "voice.stop", { readID: stale.readID }, { directory: turn.directory || undefined }).catch(() => undefined)
      return
    }
    if (!isObj(out)) {
      message = "Read aloud is not available."
      return
    }
    if (typeof out.error === "string") {
      message = out.error
      return
    }
    if (out.engine === "none") {
      message = "Read aloud is off (voice.tts.engine)."
      return
    }
    const model = modelReadOf(out)
    if (model) {
      turn.readID = model.readID
      // Another engine than the main one reads from the start (the main one could not): said once, here.
      if (model.notice) {
        message = model.notice
        changed.Fire()
      }
      await playParts(turn, model.parts)
      return
    }
    // System voice. The daemon's lang (auto asked the text) picks the voice; the platform default when none matches.
    if (typeof out.notice === "string" && out.notice !== "") {
      message = out.notice
      changed.Fire()
    }
    // The rate is the config's voice.tts.rate (core/wb-voice-rpc.ts); a reply without one passes none.
    await speakSystem(turn, {
      text: typeof out.text === "string" ? out.text : text,
      ...(typeof out.lang === "string" ? { lang: out.lang } : {}),
      ...(typeof out.rate === "number" ? { rate: out.rate } : {}),
    })
  }

  /**
   * Speaks a text with the system voice, here. Used for the whole reply (engine system) and for a part the server
   * handed over after a fallback. Returns false when nothing spoke (the message says why); a stopped read returns true.
   */
  async function speakSystem(turn: Turn, part: SystemPart): Promise<boolean> {
    const voice = await systemVoice(part.lang)
    if (current !== turn) return true
    const speakOpts = speakOptions(voice, part.rate)
    // SpeakAsync answers false (it does not throw) when the host refuses the voice or no TTS program runs.
    let said = await Audio.SpeakAsync(part.text, speakOpts)
    if (!said && current === turn && speakOpts?.voice !== undefined) said = await Audio.SpeakAsync(part.text, speakOptions(undefined, part.rate))
    if (!said && current === turn) message = "Read aloud failed: no system voice spoke. On Linux, install speech-dispatcher or espeak-ng."
    return said || current !== turn
  }

  /**
   * Plays the model read's parts in order. Part i+1 is asked for before part i plays, so it is generated while
   * part i plays. A part that fails ends the read, and its reason stays in the strip.
   */
  async function playParts(turn: Turn, parts: number): Promise<void> {
    const readID = turn.readID ?? ""
    // A part is fetched and decoded together, so the next part's decoding also runs while the current one plays.
    type Fetched = { bytes: Uint8Array; mime: string; notice?: string } | { system: SystemPart; notice?: string } | { error: string }
    const fetchPart = async (index: number): Promise<Fetched> => {
      const res = await Server.RpcAsync(RPC_ID, "voice.part", { readID, index }, { directory: turn.directory || undefined, timeout: PART_TIMEOUT_S }).catch(() => undefined)
      const part = partOf(outputOf(res))
      if ("error" in part || "system" in part) return part
      return { bytes: await fromBase64(part.audio), mime: part.mime, ...(part.notice ? { notice: part.notice } : {}) }
    }
    // A failed read ends on the server now, not at its TTL: `voice.stop` is fire and forget, as in stopReading.
    const endRead = (): void => {
      void Server.RpcAsync(RPC_ID, "voice.stop", { readID }, { directory: turn.directory || undefined }).catch(() => undefined)
    }
    let pending = fetchPart(0)
    for (let index = 0; index < parts; index++) {
      const part = await pending
      if (current !== turn) return
      if ("error" in part) {
        message = part.error
        endRead()
        return
      }
      if (index + 1 < parts) pending = fetchPart(index + 1)
      // Said once per read: another voice is reading, and why (the server sends it with the first part after the switch).
      if (part.notice) {
        message = part.notice
        changed.Fire()
      }
      if ("system" in part) {
        // The read fell back to the system voice: this part's text is spoken here, and never left the machine.
        if (!(await speakSystem(turn, part.system))) {
          endRead()
          return
        }
        if (current !== turn) return
        continue
      }
      const played = await Audio.PlayBytesAsync(part.bytes, part.mime)
      if (current !== turn) return
      if (!played) {
        message = "The audio could not play."
        endRead()
        return
      }
    }
  }

  async function speakLast(sessionID: string, directory: string): Promise<void> {
    if (speaking) return speakText(sessionID, directory, "")
    // The newest assistant turn with text: a turn that only has tool calls (a pending question) is skipped.
    await speakText(sessionID, directory, lastSpokenText(Timeline.Turns(sessionID)))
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
          sttOn(s) && micOk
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
          sttOn(s) && micOk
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
          s.localSpeech && sttOn(s) ? ui.text(localLine(s), { size: 12, color: "text-weak" }) : null,
          message ? ui.text(message, { size: 12, color: "text-weak" }) : null,
        ])
      }),
  })

  // Read aloud is one icon in the composer's own toolbar. The slot sits before the toolbar's spacer (grow 1), so the
  // row takes nearly all the free width and the icon ends up next to the mic.
  ctx.AddSlot({
    id: "read-aloud",
    at: "composer.toolbar",
    render: (_view, props) => {
      changed.Version()
      const sid = props.sessionId ?? ""
      if (!status || !status.enabled || !ttsOn(status) || sid === "") return null
      return ui.row({ grow: 1000, justify: "end", align: "center" }, [
        ui.iconButton({
          icon: speaking ? "stop" : "waveform",
          label: speaking ? "Stop reading" : "Read aloud",
          help: speaking ? "Stop reading" : "Read the last reply aloud",
          variant: "ghost",
          pressed: speaking,
          disabled: busy,
          onPress: () => void speakLast(sid, props.directory ?? ""),
        }),
      ])
    },
  })

  // Message menu: "Read aloud" on assistant replies. Same path as the toolbar's icon.
  ctx.AddMenuItem({
    id: "read-aloud",
    menu: "session.message",
    title: "Read aloud",
    order: 50,
    icon: "waveform",
    when: (_messageId, context) => context?.role === "assistant" && !!status && status.enabled && ttsOn(status),
    enabled: () => !busy,
    run: (_messageId, context) => {
      if (!context) return
      // The message menu's context has no directory: the routed session's is used when it is the message's session.
      const route = App.Route()
      const directory = route.kind === "session" && route.sessionId === context.sessionId ? (route.directory ?? "") : ""
      void speakText(context.sessionId, directory, context.text)
    },
  })

  void refresh()
  void detectMic()
  App.RouteChanged.Connect(() => void refresh())
}
