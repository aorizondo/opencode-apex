/** The words of the read-aloud controls, in the interface language (Spanish or English; anything else reads English). */

export const EN = {
  readAloud: "Read aloud",
  readMessage: "Read whole message aloud",
  readSelection: "Read selection aloud",
  iconHelp: "Read the selected text aloud, or the last reply",
  pauseReading: "Pause reading",
  resumeReading: "Resume reading",
  stopReading: "Stop reading",
  pause: "Pause",
  resume: "Resume",
  stop: "Stop",
  dismiss: "Dismiss",
  paused: "Paused",
  loading: "Loading",
  selectFirst: "Select some text of this message first, then choose Read selection aloud.",
  nothingToRead: "No assistant message to read.",
  unavailable: "Read aloud is not available.",
  off: "Read aloud is off (voice.tts.model).",
  noPlay: "The audio could not play.",
}

export type VoiceWord = keyof typeof EN

export const ES: Record<VoiceWord, string> = {
  readAloud: "Leer en voz alta",
  readMessage: "Leer todo el mensaje en voz alta",
  readSelection: "Leer la selección en voz alta",
  iconHelp: "Leer en voz alta el texto seleccionado o la última respuesta",
  pauseReading: "Pausar la lectura",
  resumeReading: "Reanudar la lectura",
  stopReading: "Detener la lectura",
  pause: "Pausar",
  resume: "Reanudar",
  stop: "Detener",
  dismiss: "Cerrar",
  paused: "En pausa",
  loading: "Cargando",
  selectFirst: "Selecciona primero un texto de este mensaje y elige Leer la selección en voz alta.",
  nothingToRead: "No hay ninguna respuesta que leer.",
  unavailable: "La lectura en voz alta no está disponible.",
  off: "La lectura en voz alta está apagada (voice.tts.model).",
  noPlay: "No se pudo reproducir el audio.",
}

/** `locale` is Desktop's id for the interface language, such as `"es"` or `"en"`. */
export function voiceWord(locale: string, word: VoiceWord): string {
  return (/^es\b/i.test(locale) ? ES : EN)[word]
}
