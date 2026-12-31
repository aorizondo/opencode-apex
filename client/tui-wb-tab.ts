/**
 * TUI tab interface of the workbench page (WORKBENCH.md D6, W9, W11, W13). client/tui-workbench.tsx draws the tab bar and
 * the tab the person picked. Each tab exports one WbTuiTab: client/tui-wb-memory.tsx (Memory), client/tui-wb-proposals.tsx
 * (Proposals), and the four in client/tui-workbench.tsx.
 *
 * Types only: nothing here is emitted, so client/build.mjs needs no job for this file.
 */
import type { JSX } from "solid-js"
import type { Plugin } from "@opencode/plugin/tui"

export type WbTuiTabId = "models" | "tools" | "failures" | "stuck" | "memory" | "proposals"

/** Events a tab can refresh on (the names the TUI subscribes to through the apex-ui RPC events). */
export type WbTuiEvent = "usage.updated" | "maint.alert" | "memory.updated" | "proposals.updated" | "learn.pending"

/** What the page gives every tab. One host per page; it lives as long as the page is open. */
export interface WbTuiHost {
  ctx: Plugin.Context
  /**
   * Calls an apex-ui RPC method (rpc-ui.ts) on this project. Resolves to the reply; a failed call resolves to
   * `{ error, code }`, never throws, and carries no values.
   */
  call(method: string, input?: Record<string, unknown>): Promise<Record<string, unknown>>
  /** Runs `handler` on each workbench event while the page is open. The page drops the handler when it closes. */
  onEvent(handler: (event: WbTuiEvent) => void): void
}

export interface WbTuiTab {
  id: WbTuiTabId
  /** The label on the tab bar. */
  title: string
  /** The tab body: a Solid component. It draws with `host.ctx.theme` and keeps its state in signals. */
  Body: (props: { host: WbTuiHost }) => JSX.Element
}
