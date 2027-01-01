/**
 * What gui/voice.ts (read-aloud) and gui/call.ts (voice call) hand each other. The call wins: a call stops the reading and
 * read-aloud refuses to start during one. Both draw into the composer's one toolbar slot (voice.ts owns it), so the icons keep
 * their order. No host types here.
 */
import ui from "@opencode/ui"

export type CallNode = ReturnType<typeof ui.iconButton>

export interface CallBridge {
  /** Set by voice.ts. */
  stopReading: () => void
  reading: () => boolean
  /** Asks voice.ts to draw its toolbar again. */
  refresh: () => void
  /** Set by call.ts. */
  callActive: () => boolean
  callIcon: (sessionId: string, directory: string) => CallNode | null
  /** The selector Session | Global next to the call button, before and during a call, or null. */
  callMode: (sessionId: string) => ReturnType<typeof ui.segmented> | null
  /** The composer's toolbar was drawn at least once. OpenCode Web has none on a touch screen (gui/call.ts draws the button elsewhere there). */
  toolbarDrawn: boolean
  /** Whether the call button has its own row above the composer, so the toolbar leaves it out. Set by call.ts. */
  callApart: () => boolean
  /** Changes when the call icon has to look different (voice.ts then adds its slot again). */
  callKey: () => string
}

export function createCallBridge(): CallBridge {
  return { stopReading: () => {}, reading: () => false, refresh: () => {}, callActive: () => false, callIcon: () => null, callMode: () => null, toolbarDrawn: false, callApart: () => false, callKey: () => "" }
}
