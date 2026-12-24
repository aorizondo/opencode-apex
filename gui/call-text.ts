/** The words of the voice call controls, in the interface language (Spanish or English; anything else reads English). */

const EN = {
  call: "Call",
  callHelp: "Start a voice call with this session",
  hangUp: "Hang up",
  hangUpHelp: "End the call",
  mute: "Mute the microphone",
  unmute: "Unmute the microphone",
  muteHelp: "Mute",
  unmuteHelp: "Unmute",
  callDrawer: "Voice call",
  connecting: "Connecting",
  listening: "Listening",
  hearing: "Hearing you",
  thinking: "Thinking",
  speaking: "Speaking",
  ended: "Call ended",
  muted: "muted",
  you: "You",
  voice: "Voice",
  dismiss: "Dismiss",
  noSession: "Open a session first to call it.",
  failed: "The call could not start.",
  busy: "The voice server already has a call. Hang up the other one first.",
  inCall: "A call is already running.",
  off: "Voice calls are off (voice.call.enabled).",
  daemon: "The apex daemon is not available.",
  connect: "Could not connect to the voice server. Is it running?",
  closed: "The call was cut: the voice server closed the connection.",
  mic: "The microphone could not start. Is PulseAudio or PipeWire running?",
  abandoned: "The call ended because the window stopped answering.",
  lost: "The call was lost.",
}

export type CallWord = keyof typeof EN

const ES: Record<CallWord, string> = {
  call: "Llamar",
  callHelp: "Iniciar una llamada de voz con esta sesión",
  hangUp: "Colgar",
  hangUpHelp: "Terminar la llamada",
  mute: "Silenciar el micrófono",
  unmute: "Activar el micrófono",
  muteHelp: "Silenciar",
  unmuteHelp: "Activar",
  callDrawer: "Llamada de voz",
  connecting: "Conectando",
  listening: "Escuchando",
  hearing: "Te oigo",
  thinking: "Pensando",
  speaking: "Hablando",
  ended: "Llamada terminada",
  muted: "silenciado",
  you: "Tú",
  voice: "Voz",
  dismiss: "Cerrar",
  noSession: "Abre primero una sesión para llamarla.",
  failed: "No se pudo iniciar la llamada.",
  busy: "El servidor de voz ya tiene una llamada. Cuelga la otra primero.",
  inCall: "Ya hay una llamada en curso.",
  off: "Las llamadas de voz están apagadas (voice.call.enabled).",
  daemon: "El daemon de apex no está disponible.",
  connect: "No se pudo conectar con el servidor de voz. ¿Está encendido?",
  closed: "Se cortó la llamada: el servidor de voz cerró la conexión.",
  mic: "No se pudo abrir el micrófono. ¿Funciona PulseAudio o PipeWire?",
  abandoned: "La llamada terminó porque la ventana dejó de responder.",
  lost: "Se perdió la llamada.",
}

/** `locale` is Desktop's id for the interface language, such as `"es"` or `"en"`. */
export function callWord(locale: string, word: CallWord): string {
  return (/^es\b/i.test(locale) ? ES : EN)[word]
}

/** The words that have a fixed text for an error code of the daemon (core/voice/call.ts, daemon/call.ts, core/wb-voice-call-rpc.ts). */
export const CODE_WORD: Readonly<Record<string, CallWord>> = {
  busy: "busy",
  "in-call": "inCall",
  off: "off",
  daemon: "daemon",
  connect: "connect",
  closed: "closed",
  mic: "mic",
  abandoned: "abandoned",
  "no-session": "noSession",
  failed: "failed",
}
