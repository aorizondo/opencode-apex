/**
 * apex · workbench page in the TUI (WORKBENCH.md D6, W9). A router page, `apex.workbench`, with a tab bar: Models, Tools,
 * Failures, Stuck, Memory, Proposals. `/apex-workbench` opens it only while `workbench.enabled` is on (`workbench.status`),
 * as `/apex-settings` does. The Memory and Proposals tabs live in client/tui-wb-memory.tsx and client/tui-wb-proposals.tsx;
 * Models, Tools, Failures and Stuck live in client/tui-wb-models.tsx, -tools, -failures and -stuck (formatting in
 * client/tui-wb-format.ts). The tab interface is client/tui-wb-tab.ts.
 *
 *   - ←/→ previous and next tab · 1-6 pick a tab · esc back.
 *
 * Build: client/build.mjs writes dist/tui-workbench.js, which client/tui.tsx imports (workbenchPage, openWorkbench).
 */

import { createSignal, For, onCleanup, Show } from "solid-js"
import type { JSX } from "solid-js"
import type { Plugin } from "@opencode/plugin/tui"
import { TextAttributes } from "@opentui/core"
import { UI_RPC_DEFINITION } from "../rpc-ui.js"
import { wbFailuresTuiTab } from "./tui-wb-failures.js"
import { wbMemoryTuiTab } from "./tui-wb-memory.js"
import { wbModelsTuiTab } from "./tui-wb-models.js"
import { wbProposalsTuiTab } from "./tui-wb-proposals.js"
import { wbStuckTuiTab } from "./tui-wb-stuck.js"
import { wbToolsTuiTab } from "./tui-wb-tools.js"
import type { WbTuiEvent, WbTuiHost, WbTuiTab } from "./tui-wb-tab.js"
import { LOCALE, say } from "./tui-text.js"

type Context = Plugin.Context
type Reply = Record<string, unknown>
type Call = (input: unknown, options: { location: unknown }) => unknown

/** The router page's name (`ui.router.navigate({ type: "plugin", name })`). */
export const WORKBENCH_PAGE = "apex.workbench"

/** The event names the page subscribes to (the TUI names of WB_EVENTS in gui/wb-tab.ts). */
const WB_TUI_EVENTS: WbTuiEvent[] = ["usage.updated", "maint.alert", "memory.updated", "proposals.updated", "learn.pending"]

const TABS: WbTuiTab[] = [
  wbModelsTuiTab,
  wbToolsTuiTab,
  wbFailuresTuiTab,
  wbStuckTuiTab,
  wbMemoryTuiTab,
  wbProposalsTuiTab,
]

/** Calls an apex-ui method. A rejected call becomes `{ error, code }`, never a throw. */
function reply(promise: unknown): Promise<Reply> {
  return Promise.resolve(promise as Promise<unknown>).then(
    (value) => (value && typeof value === "object" ? (value as Reply) : {}),
    (error: unknown) => rpcFailure(error),
  )
}

/**
 * The text of a rejected RPC. OpenCode's RpcError is a plain object `{ type, message }` (packages/core/src/rpc.ts), not an
 * Error, so `String(error)` printed "[object Object]". Shows `type: message` when both are there.
 */
export function rpcFailure(error: unknown): Reply {
  if (error instanceof Error) return { error: error.message, code: "rpc" }
  if (error && typeof error === "object") {
    const { type, message } = error as { type?: unknown; message?: unknown }
    if (typeof message === "string") return { error: typeof type === "string" ? `${type}: ${message}` : message, code: "rpc" }
  }
  return { error: typeof error === "string" ? error : say(LOCALE, "wb.noAnswer"), code: "rpc" }
}

/** The page: the tab bar and the open tab. Keys live while the page is shown: the layer goes with the component. */
function WorkbenchPage(ctx: Context): JSX.Element {
  const apex = () => ctx.client.rpc(UI_RPC_DEFINITION)
  const [current, setCurrent] = createSignal(0)
  const listeners = new Set<(event: WbTuiEvent) => void>()

  const host: WbTuiHost = {
    ctx,
    // A null input goes as `{}`: apex answers a bare body with rpc.invalid_input.
    call: (method, input) => reply((apex() as unknown as Record<string, Call>)[method]?.(input ?? {}, { location: ctx.location })),
    onEvent: (handler) => {
      listeners.add(handler)
    },
  }

  // Each workbench event reaches the open tab's handlers. The subscriptions go with the page.
  const offs: unknown[] = WB_TUI_EVENTS.map((name) =>
    apex().events.on(name, () => listeners.forEach((handler) => handler(name))),
  )
  onCleanup(() => {
    for (const off of offs) if (typeof off === "function") (off as () => void)()
    listeners.clear()
  })

  const pick = (index: number) => setCurrent(Math.min(Math.max(index, 0), TABS.length - 1))

  ctx.keymap.layer(() => ({
    mode: "global",
    commands: [
      { bind: "left", title: say(LOCALE, "wb.prevTab"), run: () => pick(current() - 1) },
      { bind: "right", title: say(LOCALE, "wb.nextTab"), run: () => pick(current() + 1) },
      ...TABS.map((_, index) => ({ bind: String(index + 1), title: say(LOCALE, "wb.tabN", { n: index + 1 }), run: () => pick(index) })),
      { bind: "escape", title: say(LOCALE, "wb.back"), run: () => ctx.ui.router.navigate({ type: "home" }) },
    ],
  }))

  return (
    <box flexDirection="column" flexGrow={1} minHeight={0} paddingLeft={2} paddingRight={2} paddingTop={1}>
      <text fg={ctx.theme.text.base} attributes={TextAttributes.BOLD}>
        {say(LOCALE, "wb.title")}
      </text>
      <box flexDirection="row" gap={2} paddingTop={1} flexShrink={0}>
        <For each={TABS}>
          {(tab, index) => (
            <text
              fg={index() === current() ? ctx.theme.text.action.primary.focused : ctx.theme.text.muted}
              attributes={index() === current() ? TextAttributes.BOLD : undefined}
            >
              {`${index() + 1} ${tab.title}`}
            </text>
          )}
        </For>
      </box>
      <box flexDirection="column" flexGrow={1} minHeight={0} paddingTop={1}>
        <For each={TABS}>
          {(tab, index) => (
            <Show when={index() === current()}>
              <tab.Body host={host} />
            </Show>
          )}
        </For>
      </box>
      <text fg={ctx.theme.text.muted} flexShrink={0} paddingTop={1}>
        {say(LOCALE, "wb.hint")}
      </text>
    </box>
  )
}

/** The page's render function, for `ctx.ui.router.register`. */
export function workbenchPage(ctx: Context): () => JSX.Element {
  return () => WorkbenchPage(ctx)
}

/** Opens the page while `workbench.enabled` is on; otherwise a toast says so (the switch gate of `/apex-settings`). */
export function openWorkbench(ctx: Context): void {
  void Promise.resolve(ctx.client.rpc(UI_RPC_DEFINITION)["workbench.status"]({}, { location: ctx.location }))
    .then((out) => {
      if ((out as { enabled?: unknown }).enabled === true) ctx.ui.router.navigate({ type: "plugin", name: WORKBENCH_PAGE })
      else ctx.ui.toast.show({ message: say(LOCALE, "wb.experimental"), variant: "warning" })
    })
    .catch(() => ctx.ui.toast.show({ message: say(LOCALE, "wb.noAnswer"), variant: "warning" }))
}
