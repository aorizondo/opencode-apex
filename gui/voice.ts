/**
 * Voice strip of the Desktop plugin (WORKBENCH.md D11, V1): push-to-talk dictation into the composer and read-aloud.
 *
 * The strip sits above the composer (slot `composer.before`, next to the credential card) and shows only when
 * `voice.enabled` is on (RPC `voice.status`) and there is dictation with an input device, or a read-aloud message.
 *   - Dictate: Audio.StartCaptureAsync (16 kHz mono pcm16) → StopAsync → RPC `voice.transcribe` (plugin, then
 *     daemon/voice.ts, which calls the provider) → Composer.InsertText. The key never reaches this window.
 *   - Read aloud: an icon in the composer's toolbar, next to the mic (the selected text, else the last assistant turn, Timeline.Turns) and two message menu items, whole message and selection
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
import { BASE64_ALPHABET, base64Decoder, lastSpokenText, modelReadOf, partOf, pickSystemVoice, readingTitle, readProgress, resumeAt, selectionIn, selectionToRead, speakOptions, speechChunks, statusRetrySeconds, ttsOn, wavFrom, wavInfo, type SystemPart } from "./voice-model"
import { voiceWord, type VoiceWord } from "./voice-text"
import type { CallBridge } from "./call-bridge"

type WindowCtx = Parameters<Parameters<typeof plugin.defineWindow>[0]>[0]
type Obj = Record<string, unknown>
type Lang = "auto" | "es" | "en"
type Capture = AudioCaptureHandle
/** One read-aloud turn: its directory, and the server's read ID once the model has one. */
interface Turn {
  directory: string
  sessionID: string
  /** The start of the text, for the drawer. */
  title: string
  readID?: string
  paused: boolean
  /** Its sound was stopped by a pause, not by its end. */
  cut: boolean
  /** Set while paused: goes on. */
  wake?: () => void
  /** The part that sounds, of how many. */
  index: number
  parts: number
  /** Since when it sounds (undefined: loading or paused), from which second of the clip, and the clip's length (0: unknown). */
  soundAt?: number
  offset: number
  seconds: number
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
/** How often the reader's progress line moves. */
const TICK_SECONDS = 0.5
/** What prints the selected text on Linux: Wayland first, then X11. */
const SELECTION_READERS: readonly (readonly [string, readonly string[]])[] = [
  ["wl-paste", ["--primary", "--no-newline"]],
  ["xclip", ["-selection", "primary", "-o"]],
  ["xsel", ["--primary", "--output"]],
]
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
export function attachVoice(ctx: WindowCtx, bridge?: CallBridge): void {
  const App = ctx.GetService("App")
  const Audio = ctx.GetService("Audio")
  const Composer = ctx.GetService("Composer")
  const Server = ctx.GetService("Server")
  const Timeline = ctx.GetService("Timeline")
  const changed = ctx.CreateSignal()
  /** Only the reader's drawer listens: its progress moves without redrawing the rest. */
  const ticked = ctx.CreateSignal()

  let status: VoiceStatus | undefined
  let micOk = false
  let lang: Lang = "auto"
  let langChosen = false
  let recording: { capture: Capture; sessionID: string; directory: string } | undefined
  let busy = false
  /** The read in progress. Stop clears it, so the reply that arrives later is dropped. */
  let current: Turn | undefined
  let message = ""
  /** What read-aloud has to say (its drawer shows it), and in which session. */
  let readMessage = ""
  /** The selection the icon read last, and when: the desktop keeps a selection long after it is gone from the screen. */
  let lastSelection: { text: string; at: number } | undefined
  const say = (word: VoiceWord): string => voiceWord(App.Locale(), word)
  let messageSession = ""
  let pollPending = false

  const sttOn = (s: VoiceStatus): boolean => s.stt !== "none"
  // Dictation needs a microphone; read-aloud does not.
  const showsStrip = (): boolean =>
    !!status && status.enabled && micOk && sttOn(status)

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

  /** What is being read right now, for the reader's little drawer. */
  function progressOf(turn: Turn): number {
    const since = turn.soundAt === undefined ? 0 : (Date.now() - turn.soundAt) / 1000
    return readProgress(turn.index, turn.parts, turn.seconds > 0 ? (turn.offset + since) / turn.seconds : 0)
  }

  /** Moves the progress line while sound plays. One loop per read; it ends with it. */
  function tick(turn: Turn): void {
    if (current !== turn) return
    if (!turn.paused) ticked.Fire()
    task.delay(TICK_SECONDS, () => tick(turn))
  }

  /** Pause or go on. The host's own Pause does nothing on Linux, so the clip is stopped and later cut where it was. */
  function togglePause(): void {
    const turn = current
    if (!turn) return
    if (turn.paused) {
      turn.paused = false
      const wake = turn.wake
      turn.wake = undefined
      wake?.()
    } else {
      turn.paused = true
      if (turn.soundAt !== undefined) {
        turn.offset = resumeAt(turn.offset, (Date.now() - turn.soundAt) / 1000)
        turn.soundAt = undefined
        turn.cut = true
        Audio.StopSpeaking()
        Audio.Stop()
      }
    }
    changed.Fire()
  }

  /** Waits while the read is paused. */
  async function whilePaused(turn: Turn): Promise<void> {
    while (current === turn && turn.paused) {
      await new Promise<void>((resolve) => {
        turn.wake = resolve
      })
    }
  }

  /**
   * Sounds one clip, or one piece of system voice, through any number of pauses. `play` starts it `offset` seconds in.
   * Returns what the player said; true for a read that was stopped.
   */
  async function sound(turn: Turn, seconds: number, play: (offset: number) => Promise<boolean>): Promise<boolean> {
    turn.offset = 0
    turn.seconds = seconds
    for (;;) {
      await whilePaused(turn)
      if (current !== turn) return true
      turn.cut = false
      turn.soundAt = Date.now()
      const played = await play(turn.offset)
      if (current !== turn) return true
      turn.soundAt = undefined
      if (!turn.cut) return played
      // Paused. A clip of unknown length starts again; one that was at its end is done.
      if (played || (seconds > 0 && turn.offset >= seconds)) {
        await whilePaused(turn)
        return true
      }
      if (seconds === 0) turn.offset = 0
    }
  }

  /** Stops what is read: the system voice, the clip, and the model read on the server (its requests stop with it). */
  function stopReading(): void {
    const turn = current
    current = undefined
    turn?.wake?.()
    Audio.StopSpeaking()
    Audio.Stop()
    if (turn?.readID) {
      void Server.RpcAsync(RPC_ID, "voice.stop", { readID: turn.readID }, { directory: turn.directory || undefined }).catch(() => undefined)
    }
    changed.Fire()
  }

  /** Reads `text` aloud. A second call takes the place of the first. System voice: spoken here. Speech model: parts, in order. */
  async function speakText(sessionID: string, directory: string, text: string): Promise<void> {
    // The call wins: nothing is read during a voice call.
    if (bridge?.callActive()) return
    if (current) stopReading()
    messageSession = sessionID
    if (text.trim() === "") {
      readMessage = say("nothingToRead")
      changed.Fire()
      return
    }
    const turn: Turn = { directory, sessionID, title: readingTitle(text), paused: false, cut: false, index: 0, parts: 1, offset: 0, seconds: 0 }
    current = turn
    readMessage = ""
    changed.Fire()
    tick(turn)
    try {
      await readTurn(turn, sessionID, text)
    } finally {
      if (current === turn) current = undefined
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
      readMessage = say("unavailable")
      return
    }
    if (typeof out.error === "string") {
      readMessage = out.error
      return
    }
    if (out.engine === "none") {
      readMessage = say("off")
      return
    }
    const model = modelReadOf(out)
    if (model) {
      turn.readID = model.readID
      // Another engine than the main one reads from the start (the main one could not): said once, here.
      if (model.notice) {
        readMessage = model.notice
        changed.Fire()
      }
      await playParts(turn, model.parts, sessionID, text)
      return
    }
    // System voice. The daemon's lang (auto asked the text) picks the voice; the platform default when none matches.
    if (typeof out.notice === "string" && out.notice !== "") {
      readMessage = out.notice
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
    const chunks = speechChunks(part.text)
    // A whole reply in the system voice: its pieces are the parts the drawer counts.
    const whole = turn.readID === undefined
    if (whole) turn.parts = Math.max(1, chunks.length)
    let said = true
    for (let i = 0; i < chunks.length && said; i++) {
      if (whole) turn.index = i
      const chunk = chunks[i] ?? ""
      // SpeakAsync answers false (it does not throw) when the host refuses the voice or no TTS program runs.
      said = await sound(turn, 0, async () => {
        if (await Audio.SpeakAsync(chunk, speakOpts)) return true
        if (current !== turn || turn.cut || speakOpts?.voice === undefined) return false
        return Audio.SpeakAsync(chunk, speakOptions(undefined, part.rate))
      })
      if (current !== turn) return true
    }
    if (!said) readMessage = say("noVoice")
    return said
  }

  /**
   * Plays the model read's parts in order. Part i+1 is asked for before part i plays, so it is generated while
   * part i plays. A part that fails ends the read, and its reason stays in the strip.
   */
  async function playParts(turn: Turn, parts: number, sessionID: string, text: string): Promise<void> {
    turn.parts = parts
    // A part is fetched and decoded together, so the next part's decoding also runs while the current one plays.
    type Fetched = { bytes: Uint8Array; mime: string; notice?: string } | { system: SystemPart; notice?: string } | { error: string; code?: string }
    const fetchPart = async (index: number): Promise<Fetched> => {
      const part = await askPart(index)
      if (!("code" in part) || part.code !== "gone" || current !== turn) return part
      // The server let the read go during a long pause: the same text is asked for again (its parts are the same).
      const res = await Server.RpcAsync(RPC_ID, "voice.speak", { text, lang, sessionID, directory: turn.directory }, { directory: turn.directory || undefined, timeout: SPEAK_TIMEOUT_S }).catch(() => undefined)
      const again = modelReadOf(outputOf(res))
      if (!again || again.parts !== parts) return part
      turn.readID = again.readID
      return askPart(index)
    }
    const askPart = async (index: number): Promise<Fetched> => {
      const readID = turn.readID ?? ""
      const res = await Server.RpcAsync(RPC_ID, "voice.part", { readID, index }, { directory: turn.directory || undefined, timeout: PART_TIMEOUT_S }).catch(() => undefined)
      const part = partOf(outputOf(res))
      if ("error" in part || "system" in part) return part
      return { bytes: await fromBase64(part.audio), mime: part.mime, ...(part.notice ? { notice: part.notice } : {}) }
    }
    // A failed read ends on the server now, not at its TTL: `voice.stop` is fire and forget, as in stopReading.
    const endRead = (): void => {
      void Server.RpcAsync(RPC_ID, "voice.stop", { readID: turn.readID ?? "" }, { directory: turn.directory || undefined }).catch(() => undefined)
    }
    let pending = fetchPart(0)
    for (let index = 0; index < parts; index++) {
      const part = await pending
      if (current !== turn) return
      if ("error" in part) {
        readMessage = part.error
        endRead()
        return
      }
      turn.index = index
      if (index + 1 < parts) pending = fetchPart(index + 1)
      // Said once per read: another voice is reading, and why (the server sends it with the first part after the switch).
      if (part.notice) {
        readMessage = part.notice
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
      const info = wavInfo(part.bytes)
      const played = await sound(turn, info ? info.dataLength / info.byteRate : 0, (offset) => Audio.PlayBytesAsync(info && offset > 0 ? wavFrom(part.bytes, info, offset) : part.bytes, part.mime))
      if (current !== turn) return
      if (!played) {
        readMessage = say("noPlay")
        endRead()
        return
      }
    }
  }

  /** The composer's icon: the text selected in this conversation, or else the newest reply. */
  async function speakLast(sessionID: string, directory: string): Promise<void> {
    const turns = Timeline.Turns(sessionID)
    const selected = selectionToRead(await selectedText(), turns, lastSelection, Date.now())
    if (selected !== "") {
      const mark = { text: selected, at: Date.now() }
      lastSelection = mark
      await speakText(sessionID, directory, selected)
      // Counted from the end of the read, which may be long.
      if (lastSelection === mark) mark.at = Date.now()
      return
    }
    // The newest assistant turn with text: a turn that only has tool calls (a pending question) is skipped.
    await speakText(sessionID, directory, lastSpokenText(turns))
  }

  /**
   * What the desktop has selected. The plugin API does not say what is selected, but on Linux OpenCode hands it to the
   * desktop as the primary selection (what a middle click pastes). It may come from another program, so callers read it
   * only when it is text of the conversation. Empty elsewhere, or when nothing can tell.
   */
  async function selectedText(): Promise<string> {
    if (App.Platform !== "linux") return ""
    for (const [program, args] of SELECTION_READERS) {
      const out = await ctx.GetService("Process").RunAsync({ program, args: [...args], timeout: 2 }).catch(() => undefined)
      if (out?.ok && out.stdout.trim() !== "") return out.stdout
    }
    return ""
  }

  /** The message menu's "Read selection aloud": only text that is in this very message. */
  async function speakSelection(sessionID: string, directory: string, from: string): Promise<void> {
    if (bridge?.callActive()) return
    const selected = await selectedText()
    if (selectionIn(selected, from)) return speakText(sessionID, directory, selected)
    if (current) stopReading()
    readMessage = say("selectFirst")
    messageSession = sessionID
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

  // The reader's drawer: a small card on the right, over the composer's icons, only while something is read or there
  // is something to say about it. Same measures as Desktop's own secret bar (36 high, quiet fill, thin ring).
  ctx.AddSlot({
    id: "reader",
    at: "composer.before",
    render: (view, props) =>
      view.Memo("apex-reader", `${props.sessionId ?? ""}:${changed.Version()}:${ticked.Version()}`, () => {
        const turn = current
        const sid = props.sessionId ?? ""
        if (!status?.enabled || !ttsOn(status) || sid === "") return null
        if (turn ? turn.sessionID !== sid : readMessage === "" || messageSession !== sid) return null
        const done = turn ? progressOf(turn) : 0
        const waiting = !!turn && !turn.paused && turn.soundAt === undefined
        return ui.row({ w: "full", justify: "end" }, [
          ui.frame({ key: "apex-reader", direction: "col", maxW: 380, shrink: true, radius: 8, fill: "surface-1", border: "border-weak", borderWidth: 1, clip: true, role: "group", label: say("readAloud") }, [
            ui.row({ minH: 34, py: turn ? 0 : 6, pl: 4, pr: 4, gap: 6, align: "center" }, [
              turn
                ? ui.iconButton({
                    key: "apex-reader-pause",
                    icon: turn.paused ? "read-play" : "read-pause",
                    label: say(turn.paused ? "resumeReading" : "pauseReading"),
                    help: say(turn.paused ? "resume" : "pause"),
                    variant: "ghost",
                    onPress: togglePause,
                  })
                : ui.frame({ pl: 8 }, [ui.icon("info", { size: 14, color: "text-weak" })]),
              ui.text(turn ? turn.title : readMessage, { size: 12, color: turn && !turn.paused ? "text-base" : "text-weak", ...(turn ? { truncate: true, shrink: true } : { wrap: true, shrink: true }) }),
              turn ? ui.text(turn.paused ? say("paused") : waiting ? say("loading") : `${turn.index + 1}/${turn.parts}`, { size: 11, color: "text-weak" }) : null,
              ui.iconButton({
                key: "apex-reader-close",
                icon: turn ? "stop" : "xmark-small",
                label: say(turn ? "stopReading" : "dismiss"),
                help: say(turn ? "stop" : "dismiss"),
                variant: "ghost",
                onPress: () => {
                  readMessage = ""
                  if (current) stopReading()
                  else changed.Fire()
                },
              }),
            ]),
            turn
              ? ui.frame({ w: "full", h: 2, direction: "row", fill: "border-weak" }, [
                  ui.frame({ h: 2, grow: Math.max(0.001, done), fill: turn.paused ? "text-weak" : "accent" }, []),
                  ui.frame({ h: 2, grow: Math.max(0.001, 1 - done) }, []),
                ])
              : null,
          ]),
        ])
      }),
  })

  // Read aloud is one icon in the composer's own toolbar: read, then pause and resume; the drawer above has the stop.
  // The slot sits before the toolbar's spacer (grow 1), so the row takes nearly all the free width and the icon ends up
  // next to the mic.
  // Desktop (2.6.7) keeps that toolbar's picture and does not redraw it for a plugin's signals, so the icon stayed as it
  // was after a stop (Contribution.Refresh does not help either). Taking the slot out and adding it again does redraw it;
  // that is done only when the icon has to look different.
  const newIcon = () => ctx.AddSlot({
    id: "read-aloud",
    at: "composer.toolbar",
    render: (_view, props) => {
      const sid = props.sessionId ?? ""
      if (sid === "") return null
      const readable = !!status && status.enabled && ttsOn(status)
      // A read of another session does not turn this one's icon into its pause.
      const here = current?.sessionID === sid ? current : undefined
      const callButton = bridge?.callIcon(sid, props.directory ?? "") ?? null
      const readButton = readable
        ? ui.iconButton({
            key: "apex-read-aloud",
            icon: !here ? "waveform" : here.paused ? "read-play" : "read-pause",
            label: say(!here ? "readAloud" : here.paused ? "resumeReading" : "pauseReading"),
            help: say(!here ? "iconHelp" : here.paused ? "resume" : "pause"),
            variant: "ghost",
            ...(here ? {} : { color: "text-weak" as const }),
            disabled: busy || !!bridge?.callActive(),
            onPress: () => {
              if (here && current === here) togglePause()
              else void speakLast(sid, props.directory ?? "")
            },
          })
        : null
      if (!readButton && !callButton) return null
      return ui.row({ grow: 1000, justify: "end", align: "center" }, [readButton, callButton])
    },
  })
  let icon = newIcon()
  let iconState = ""
  changed.Connect(() => {
    const state = `${App.Locale()}:${!!status && status.enabled && ttsOn(status)}:${busy}:${current ? `${current.sessionID}:${current.paused}` : ""}:${bridge?.callKey() ?? ""}`
    if (state === iconState) return
    iconState = state
    icon.Withdraw()
    icon = newIcon()
  })

  // Message menu. The two items name what they read, so a selection is never confused with the whole message. A title is
  // fixed when the item is added: another interface language adds them again.
  const newMenu = () => {
    const whole = ctx.AddMenuItem({
      id: "read-aloud",
      menu: "session.message",
      title: say("readMessage"),
      order: 51,
      icon: "waveform",
      when: (_messageId, context) => context?.role === "assistant" && !!status && status.enabled && ttsOn(status),
      enabled: () => !busy,
      run: (_messageId, context) => {
        if (context) void speakText(context.sessionId, directoryOf(context.sessionId), context.text)
      },
    })
    // The same menu opens on selected text. Linux only: elsewhere nothing tells a plugin what is selected.
    if (App.Platform !== "linux") return [whole]
    return [whole, ctx.AddMenuItem({
      id: "read-selection",
      menu: "session.message",
      title: say("readSelection"),
      order: 50,
      icon: "outline-text",
      when: () => !!status && status.enabled && ttsOn(status),
      enabled: () => !busy,
      run: (_messageId, context) => {
        if (context) void speakSelection(context.sessionId, directoryOf(context.sessionId), context.text)
      },
    })]
  }
  let menu = newMenu()
  App.LocaleChanged.Connect(() => {
    for (const item of menu) item.Withdraw()
    menu = newMenu()
    changed.Fire()
  })

  /** The message menu's context has no directory: the routed session's is used when it is the message's session. */
  function directoryOf(sessionID: string): string {
    const route = App.Route()
    return route.kind === "session" && route.sessionId === sessionID ? (route.directory ?? "") : ""
  }

  if (bridge) {
    bridge.stopReading = stopReading
    bridge.reading = () => !!current
    bridge.refresh = () => changed.Fire()
  }

  void refresh()
  void detectMic()
  App.RouteChanged.Connect(() => void refresh())
}
