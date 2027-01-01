/** For the suites: a message that the person typed, as a window vouches for it (gui/typed.ts, core/typed-ledger.ts). */

import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { attestTyped, notePrompt } from "../core/typed-ledger.js"
import { useInbox } from "../core/inbox.js"
import { typedPrint } from "../gui/typed-hash.js"

// No server in a suite: nothing waits in the queue.
useInbox(async () => [])

/** The ledger's file of the suite: never the person's own. */
const dir = mkdtempSync(join(tmpdir(), "apex-typed-"))
process.on("exit", () => rmSync(dir, { recursive: true, force: true }))

/** Both halves arrive: the server sees the message, and the window says that its box was sent with that text. */
export function vouch(id: string, text: string): void {
  notePrompt({ sessionID: "ses_box", messageID: id, prompt: { text } }, Date.now(), dir)
  attestTyped({ instance: "window-test", sessionID: "ses_box", ...typedPrint(text) }, { isPresent: () => true, dir })
}
