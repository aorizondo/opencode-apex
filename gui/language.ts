/**
 * Tells the apex of the server which language this window reads (core/language.ts): the server has no language of its own, and command
 * descriptions, command answers, notices and forms are written there. Sent on load, when the language, the session or the visibility
 * change, and once a minute (a restarted server forgets the windows). The answer carries `language` when the person fixed one in the
 * config: the window then uses it too.
 *
 * `onLanguage` is what every part of the window connects to: it fires for the interface language and for the fixed one.
 */

import plugin from "@opencode/plugin"
import { pinLocale } from "./i18n"
import { windowInstance } from "./presence"

type WindowCtx = Parameters<Parameters<typeof plugin.defineWindow>[0]>[0]

/** Not `apex-ui`: that one needs `modules.ui`, and commands exist without it. */
const APEX_RPC = "apex"
const REPORT_EVERY_SECONDS = 60

const listeners: (() => void)[] = []

export function onLanguage(App: { readonly LocaleChanged: { Connect(fn: () => void): unknown } }, fn: () => void): void {
  App.LocaleChanged.Connect(fn)
  listeners.push(fn)
}

export function attachLanguage(ctx: WindowCtx): void {
  const App = ctx.GetService("App")
  const Server = ctx.GetService("Server")
  let activeAt = Date.now()

  function report(): void {
    const route = App.Route()
    const input = {
      client: App.Platform === "web" ? "web" : "desktop",
      instance: windowInstance,
      locale: App.Locale(),
      ...(route.kind === "session" ? { sessionID: route.sessionId } : {}),
      activeAt,
    }
    try {
      void Server.RpcAsync(APEX_RPC, "ui.language", input, { directory: route.directory })
        .then((reply: unknown) => {
          const answer = reply as { status?: string; language?: string } | null | undefined
          // An older apex or a failed call says nothing about it: what was fixed stays.
          if (answer?.status !== "ok") return
          const fixed = answer.language === "es" || answer.language === "en" ? answer.language : undefined
          if (pinLocale(fixed)) for (const listener of listeners) listener()
        })
        .catch(() => undefined)
    } catch {
      // the next beat sends it again
    }
  }
  const used = (): void => {
    activeAt = Date.now()
    report()
  }

  const beat = (): void => {
    report()
    task.delay(REPORT_EVERY_SECONDS, beat)
  }
  App.LocaleChanged.Connect(used)
  App.RouteChanged.Connect(used)
  App.VisibilityChanged.Connect((shown: boolean) => {
    if (shown === true) used()
  })
  beat()
}
