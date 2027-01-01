/**
 * Tells the server of apex which messages the person sent from the box of this window (core/typed-ledger.ts). OpenCode gives a message no
 * author: one typed here and one sent by a program look the same. The window does know: `Composer.Submitted` fires only when the box is sent.
 *
 *   - `Composer.TextChanged` gives the text as it is typed; `Composer.Submitted` says that it was sent, and to which session, without the text.
 *     By then the box may be empty, so the last text that was not is kept, for one send.
 *   - What goes out is the length and the fingerprint of that text, never the text.
 *   - On load and every 20 s, a report with no session says that this window can do it: without one, the server tells the person why it asks more.
 *
 * Window half only. Imports nothing from core/ or client/ (Desktop loads gui/ raw).
 */

import plugin from "@opencode/plugin"
import { RPC_ID } from "./cred-types"
import { windowInstance } from "./presence"
import { typedPrint } from "./typed-hash"

const HELLO_EVERY_SECONDS = 20

type WindowCtx = Parameters<Parameters<typeof plugin.defineWindow>[0]>[0]

/** Attaches the reports of what is sent from this window. Errors are logged by the caller (gui/init.ts). */
export function attachTyped(ctx: WindowCtx): void {
  const App = ctx.GetService("App")
  const Composer = ctx.GetService("Composer")
  const Server = ctx.GetService("Server")
  let last = ""

  const keep = (text: unknown): void => {
    if (typeof text === "string" && text.trim() !== "") last = text
  }
  function send(input: Record<string, unknown>, directory: string | undefined): void {
    try {
      // The window's own server, as gui/presence.ts.
      void Server.RpcAsync(RPC_ID, "typed.attest", { instance: windowInstance, ...input }, { directory }).catch(() => undefined)
    } catch {
      // That message stays unmarked: a risky call asks the person.
    }
  }

  // A draft that was already in the box when the window loaded fires no change.
  try {
    keep(Composer.Text())
  } catch {
    // no box on this page
  }
  Composer.TextChanged.Connect(keep)
  Composer.Submitted.Connect((event) => {
    const route = App.Route()
    const sessionID = event.sessionId ?? (route.kind === "session" ? route.sessionId : undefined)
    // A credential that apex takes out of the message: nothing made from it leaves the window.
    if (sessionID && !last.includes("[secret:")) send({ sessionID, ...typedPrint(last) }, event.directory ?? route.directory)
    last = ""
  })
  const hello = (): void => {
    send({}, App.Route().directory)
    task.delay(HELLO_EVERY_SECONDS, hello)
  }
  hello()
}