/**
 * Tab interface of the Desktop workbench panel (WORKBENCH.md D6). gui/wb-panel.ts draws the tab bar and the tab the
 * person picked. Each tab lives in its own module and exports one WbTab:
 *   - gui/workbench.ts: `workbenchTabs`, the Models, Tools, Failures and Stuck tabs (W7, W8).
 *   - gui/wb-memory.ts: `wbMemoryTab`, the Memory tab (W11).
 *   - gui/wb-proposals.ts: `wbProposalsTab`, the Proposals tab (W13).
 *
 * Desktop loads gui/ as-is (gui/README.md), so this file has types and one constant only. The events are the names the
 * server sends as `rpc.apex-ui.<name>` (the panel strips the prefix before it calls onEvent). Only the tab on screen
 * gets `show` and events, so a hidden tab never reads.
 */
import type ui from "@opencode/ui"

export const WB_TAB_IDS = ["models", "tools", "failures", "stuck", "memory", "proposals"] as const
export type WbTabId = (typeof WB_TAB_IDS)[number]

/** Events a tab can refresh on. */
export const WB_EVENTS = ["usage.updated", "maint.alert", "memory.updated", "proposals.updated", "learn.pending"] as const
export type WbEvent = (typeof WB_EVENTS)[number]

/** A node of the Desktop UI tree, as `ui.col` or `ui.text` return it. */
export type WbNode = ReturnType<typeof ui.col> | ReturnType<typeof ui.text>

/** A text editor of the window (`ui.field`'s `editor`), from the panel's `ctx.CreateEditor`. */
export type Editor = Parameters<typeof ui.field>[0]["editor"]

/** What the panel gives every tab. The panel keeps one host for all tabs; it reads the route on each call. */
export interface WbTabHost {
  /**
   * Optional: a new text editor for a tab's text field, with `initial` as its text. Only the Memory tab uses it; a host
   * without it leaves that tab's text editing off, and the other tabs ignore it.
   */
  editor?(initial?: string): Editor
  /**
   * Calls an apex-ui RPC method (rpc-ui.ts) on the server and directory of the routed session. Resolves to the method's
   * output, or undefined when the call failed or the window shows no session. Never throws.
   */
  call(method: string, input?: Record<string, unknown>): Promise<Record<string, unknown> | undefined>
  /** Asks the panel to draw again, after the tab's own state changed. */
  redraw(): void
  /** Width of the panel body, in points, as of the last draw. */
  width(): number
  /** The session the window shows, if any. */
  sessionID(): string | undefined
  /** The interface language as the window reports it (`App.Locale()`); the catalogues read Spanish for `es*`, English otherwise. */
  locale(): string
}

export interface WbTab {
  id: WbTabId
  /** The label on the tab bar, in the interface language. */
  title(locale: string): string
  /**
   * Starts the tab: sets up its state. Called once when the switch (`workbench.enabled`) turns on. Returns the disposer,
   * which the panel calls when the switch turns off. It reads and polls nothing: a hidden tab does no work.
   */
  mount(host: WbTabHost): () => void
  /**
   * The tab became the one the person looks at (the panel opened on it, or it was picked): load its data here. Called
   * again each time the panel is shown again. `onEvent` reaches the tab only while it is shown.
   */
  show?(host: WbTabHost): void
  /** The tab body for the current state. Called on each draw; it must not block. */
  render(host: WbTabHost): WbNode
  /** Optional: a workbench event arrived. Refresh the tab's data here, then call `host.redraw()`. */
  onEvent?(event: WbEvent, host: WbTabHost): void
}
