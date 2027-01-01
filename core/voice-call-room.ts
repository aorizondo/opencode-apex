/**
 * The plugin's part of the room (daemon/call-room.ts): when the settings ask for it, the daemon must be there from the moment apex loads, since a
 * proxy may send the address of OpenCode to it. Only that: the daemon, one per person, owns the port, so any number of OpenCode servers and
 * folders may ask without getting in each other's way.
 */

import type { ApexConfig } from "./config.js"
import { singleFlight } from "./single-flight.js"
import type { CallDaemonPort } from "./voice-call-client.js"

/** Only with an address and a port for a proxy: without them there is no OpenCode beside the page. */
export function wantsRoom(voice: ApexConfig["voice"]): boolean {
  const { enabled, web } = voice.call
  return voice.enabled && enabled && web.enabled && web.url !== undefined && web.port !== undefined
}

const HELD_MS = 10_000
const sleep = (ms: number): Promise<void> => new Promise((done) => void (setTimeout(done, ms) as { unref?: () => void }).unref?.())
export interface RoomWait {
  /** An older daemon holds a call (core/daemon-client.ts `daemonHeldByCall`). */
  readonly held?: () => Promise<boolean>
  /** The plugin was closed meanwhile. */
  readonly stopped?: () => boolean
  readonly sleep?: (ms: number) => Promise<void>
}

/** Starts the daemon if it is not running and has it open the room. Nothing is done, and no daemon is started, when the settings do not ask. */
export async function askForRoom(voice: ApexConfig["voice"], daemon: CallDaemonPort, warn: (line: string) => void, wait: RoomWait = {}): Promise<void> {
  if (!wantsRoom(voice)) return
  // An older daemon in a call, maybe of another OpenCode, goes on until it is hung up: it has no room, and replacing it would cut the call.
  while (!wait.stopped?.() && (await wait.held?.())) await (wait.sleep ?? sleep)(HELD_MS)
  if (wait.stopped?.()) return
  const reply = await singleFlight("voice-call-room", () => daemon.post<{ ok?: boolean }>("room", {}, true))
  if (reply?.ok !== true) warn(`the call page is not served on port ${voice.call.web.port} (voice.call.web.port): the daemon did not open it yet, and goes on trying while it runs`)
}
