/**
 * apex · settings in the TUI (WORKBENCH.md D4, W2). A router page, `/apex-settings`, that lists the groups and keys of
 * `settings.get` and edits one key through a dialog. The pure logic (the list and its filter, how a key is edited, what a
 * write reply means) is in gui/settings-model.ts, which the Desktop page shares; this file draws it and calls the
 * apex-ui RPC (rpc-ui.ts).
 *
 *   - ↑↓ / j k move · enter edit · / filter · c clear the filter · s scope (global, project, personal) · r reload · esc back.
 *   - A sensitive change comes back `pending`: a confirm dialog lists it, then `settings.confirm` or `settings.cancel`.
 *     The nonce is a local of that flow. The page state and the toasts never hold it, or any value.
 *   - A key that needs a restart says so in its line and in the result.
 *
 * Build: client/build.mjs writes dist/tui-settings.js and dist/settings-model.js, which this file imports.
 */

import { createSignal, For, Show } from "solid-js"
import type { Plugin } from "@opencode/plugin/tui"
import { TextAttributes } from "@opentui/core"
import { UI_RPC_DEFINITION } from "../rpc-ui.js"
import {
  changeFor,
  editKindOf,
  errorOf,
  isRetryable,
  isRpcUnavailable,
  keyedChangeFor,
  listItems,
  localeOf,
  helpOf,
  type ListItem,
  MODULE_UI_NOTICE,
  moveCursor,
  nonceOf,
  outcomeOf,
  restartNeededFor,
  rowLine,
  type SettingRow,
  type SettingsScope,
  type WriteOutcome,
} from "../gui/settings-model.js"

type Context = Plugin.Context
type Reply = Record<string, unknown>
type ReviewOutcome = Extract<WriteOutcome, { kind: "review" }>

/** The router page's name (`ui.router.navigate({ type: "plugin", name })`). */
const PAGE = "apex.settings"

/** The terminal reads the environment language: Spanish for es, else English. */
const LOCALE = localeOf(process.env.LC_ALL || process.env.LC_MESSAGES || process.env.LANG)

/** Placeholder of a secret's reference prompt. */
const REFERENCE_HINT = "env:NAME, {env:NAME}, ${NAME}, file:PATH or {file:PATH}"

/** An RPC reply as a plain object. A rejected call becomes `{ error, code }`, never a throw. */
function reply(promise: unknown): Promise<Reply> {
  return Promise.resolve(promise as Promise<unknown>).then(
    (value) => (value && typeof value === "object" ? (value as Reply) : {}),
    (error: unknown) => ({ error: error instanceof Error ? error.message : String(error), code: "rpc" }),
  )
}

/** Registers the settings page and the `/apex-settings` command. Returns the cleanup. */
export function setupSettings(ctx: Context): () => void {
  const apex = () => ctx.client.rpc(UI_RPC_DEFINITION)

  const SettingsPage = () => {
    const [scope, setScope] = createSignal<SettingsScope>("global")
    const [rows, setRows] = createSignal<SettingRow[]>([])
    const [filter, setFilter] = createSignal("")
    const [onlyChanged, setOnlyChanged] = createSignal(false)
    const [cursor, setCursor] = createSignal<string | undefined>(undefined)
    const [notice, setNotice] = createSignal<string | undefined>(undefined)
    const [loadError, setLoadError] = createSignal<string | undefined>(undefined)

    const items = (): ListItem[] => listItems(rows(), filter(), LOCALE, onlyChanged())
    /** The key under the cursor, kept when it is still listed. */
    const active = () => moveCursor(items(), cursor(), 0)
    const selected = (): SettingRow | undefined => {
      const path = active()
      const item = items().find((candidate) => candidate.kind === "row" && candidate.row.path === path)
      return item?.kind === "row" ? item.row : undefined
    }

    /** A notice in the page and as a toast. Notices carry the backend's words or fixed text, never a value. */
    const show = (message: string, variant: "info" | "success" | "warning" = "info") => {
      setNotice(message)
      ctx.ui.toast.show({ message, variant })
    }

    const load = async (next: SettingsScope = scope()) => {
      const out = await reply(apex()["settings.get"]({ scope: next }, { location: ctx.location }))
      const failure = errorOf(out)
      if (failure) {
        setRows([])
        setLoadError(isRpcUnavailable(out) ? MODULE_UI_NOTICE : failure.message)
        return
      }
      setLoadError(undefined)
      setRows((out.entries as SettingRow[] | undefined) ?? [])
      setCursor(moveCursor(items(), cursor(), 0))
    }

    /** A finished write is shown and the rows reloaded; a failure is shown and changes nothing. */
    const report = (outcome: WriteOutcome) => {
      if (outcome.kind === "done") {
        show(outcome.message, "success")
        void load()
      } else if (outcome.kind === "error") {
        show(outcome.message, "warning")
      }
    }

    /** The confirm dialog of a sensitive change. Confirm sends the nonce; a retryable failure asks again. */
    const confirmFlow = async (pending: ReviewOutcome, nonce: string): Promise<void> => {
      const sure = await ctx.ui.dialog.confirm({
        title: "Confirm the change",
        message: `${pending.lines.join("\n")}\n\nNothing is written until you confirm.`,
        label: { confirm: "Confirm", cancel: "Cancel" },
      })
      if (sure !== true) {
        await reply(apex()["settings.cancel"]({ pendingID: pending.pendingID }, { location: ctx.location }))
        return show("Change cancelled.")
      }
      if (Date.now() >= pending.expiresAt) return show("The pending change expired: change the value again.", "warning")
      const out = await reply(apex()["settings.confirm"]({ pendingID: pending.pendingID, nonce }, { location: ctx.location }))
      const outcome = outcomeOf(out, restartNeededFor(rows(), pending.paths))
      if (outcome.kind === "error" && isRetryable(outcome.code)) {
        show(outcome.message, "warning")
        return confirmFlow(pending, nonce)
      }
      report(outcome)
    }

    /** Settles a settings.set reply: a finished write, a sensitive change to confirm, or a failure. */
    const settle = async (row: SettingRow, out: Reply): Promise<void> => {
      const outcome = outcomeOf(out, restartNeededFor(rows(), [row.path]))
      if (outcome.kind === "review") {
        const nonce = nonceOf(out)
        if (!nonce) return show("The change could not be confirmed: nothing was written.", "warning")
        return confirmFlow(outcome, nonce)
      }
      report(outcome)
    }

    const save = async (row: SettingRow, change: { path: string; key?: string[]; value: unknown }): Promise<void> => {
      const out = await reply(apex()["settings.set"]({ scope: scope(), changes: [change] }, { location: ctx.location }))
      return settle(row, out)
    }

    /** Edits the key: a choice or a text draft through a dialog; a keyed secret one entry at a time. */
    const edit = async (row: SettingRow): Promise<void> => {
      const kind = editKindOf(row, scope())
      if (kind.kind === "readonly") return show(`${row.path} is read-only: ${kind.reason}`, "warning")
      if (kind.kind === "choice") {
        const picked = await ctx.ui.dialog.select<unknown>({
          title: row.path,
          options: kind.options.map((option) => ({ title: option.title, value: option.value })),
        })
        if (picked === undefined) return
        return save(row, { path: row.path, value: picked })
      }
      if (kind.kind === "text") {
        const text = await ctx.ui.dialog.prompt({
          title: row.path,
          description: `${row.description}\n${kind.placeholder}`,
          value: kind.value,
        })
        if (text === undefined) return
        const draft = changeFor(row, text)
        if (!draft.ok) return show(draft.message, "warning")
        return save(row, draft.change)
      }
      const entries = kind.entries
      const pick = await ctx.ui.dialog.select<number>({
        title: `${row.path} · entries`,
        options: [
          ...entries.map((entry, index) => ({
            title: entry.label,
            value: index,
            description: entry.kind === "literal" ? "literal: replace it with a reference" : (entry.reference ?? "reference"),
          })),
          { title: "+ add entry", value: -1 },
        ],
      })
      if (pick === undefined) return
      const existing = entries[pick]
      let key: string[] = []
      if (existing) {
        key = existing.key
      } else {
        const name = await ctx.ui.dialog.prompt({ title: `${row.path} · name`, description: "header or variable name" })
        if (name === undefined) return
        key = [name]
      }
      const text = await ctx.ui.dialog.prompt({
        title: `${row.path} · ${key.join(" · ")}`,
        description: "a reference, or empty to remove it",
        placeholder: REFERENCE_HINT,
        value: existing?.reference ?? "",
      })
      if (text === undefined) return
      const draft = keyedChangeFor(row.path, key, text)
      if (!draft.ok) return show(draft.message, "warning")
      return save(row, draft.change)
    }

    const askFilter = async () => {
      const text = await ctx.ui.dialog.prompt({
        title: "Filter keys",
        description: "Every word must match a key's title, help, name, group or choices. Empty clears it.",
        value: filter(),
      })
      if (text === undefined) return
      setFilter(text.trim())
      setCursor(moveCursor(items(), undefined, 1))
    }

    const switchScope = () => {
      const next: SettingsScope = scope() === "global" ? "project" : scope() === "project" ? "personal" : "global"
      setScope(next)
      setCursor(undefined)
      void load(next)
    }

    // Keys live while the page is shown: the layer is removed with the component.
    ctx.keymap.layer(() => ({
      mode: "global",
      commands: [
        { bind: "up", title: "Previous key", run: () => setCursor(moveCursor(items(), active(), -1)) },
        { bind: "k", title: "Previous key", run: () => setCursor(moveCursor(items(), active(), -1)) },
        { bind: "down", title: "Next key", run: () => setCursor(moveCursor(items(), active(), 1)) },
        { bind: "j", title: "Next key", run: () => setCursor(moveCursor(items(), active(), 1)) },
        {
          bind: "return",
          title: "Edit key",
          run: () => {
            const row = selected()
            if (row) void edit(row)
          },
        },
        { bind: "/", title: "Filter keys", run: () => void askFilter() },
        {
          bind: "c",
          title: "Clear filter",
          run: () => {
            setFilter("")
            setCursor(moveCursor(items(), undefined, 1))
          },
        },
        {
          bind: "d",
          title: "Only changed",
          run: () => {
            setOnlyChanged(!onlyChanged())
            setCursor(moveCursor(items(), undefined, 1))
          },
        },
        { bind: "s", title: "Switch scope", run: () => switchScope() },
        { bind: "r", title: "Reload", run: () => void load() },
        { bind: "escape", title: "Back", run: () => ctx.ui.router.navigate({ type: "home" }) },
      ],
    }))

    void load()

    return (
      <box flexDirection="column" flexGrow={1} minHeight={0} paddingLeft={2} paddingRight={2} paddingTop={1}>
        <text fg={ctx.theme.text.base} attributes={TextAttributes.BOLD}>
          {`apex settings · ${scope()}${filter() === "" ? "" : ` · filter: ${filter()}`}${onlyChanged() ? " · only changed" : ""} · ${rows().length} keys`}
        </text>
        <Show when={loadError()}>
          <text fg={ctx.theme.text.feedback.warning.base}>{loadError()}</text>
        </Show>
        <scrollbox flexGrow={1} minHeight={0} paddingTop={1}>
          <box flexDirection="column">
            <For each={items()}>
              {(item) =>
                item.kind === "group" ? (
                  <text fg={ctx.theme.text.muted} attributes={TextAttributes.BOLD} paddingTop={1}>
                    {item.title}
                  </text>
                ) : (
                  <text fg={active() === item.row.path ? ctx.theme.text.action.primary.focused : ctx.theme.text.base}>
                    {`${active() === item.row.path ? "› " : "  "}${rowLine(item.row, LOCALE)}`}
                  </text>
                )
              }
            </For>
          </box>
        </scrollbox>
        <Show when={selected()}>
          <text fg={ctx.theme.text.muted} flexShrink={0}>
            {`${selected() ? helpOf(selected()!, LOCALE) : ""}${selected()?.requiresRestart ? " · restart the OpenCode service" : ""}`}
          </text>
        </Show>
        <Show when={notice()}>
          <text fg={ctx.theme.text.muted} flexShrink={0} paddingTop={1}>
            {notice()}
          </text>
        </Show>
        <text fg={ctx.theme.text.muted} flexShrink={0} paddingTop={1}>
          ↑↓ key · enter edit · / filter · c clear · d only changed · s scope · r reload · esc back
        </text>
      </box>
    )
  }

  const offPage = ctx.ui.router.register({ name: PAGE, render: () => <SettingsPage /> })
  ctx.keymap.layer(() => ({
    mode: "global",
    commands: [
      {
        id: "apex-tui-settings.open",
        title: "apex: settings",
        group: "apex",
        palette: true,
        slash: { name: "apex-settings" },
        // Experimental: the page opens only while `workbench.enabled` is on (core/workbench-gate.ts); otherwise a toast says so.
        run: () =>
          void Promise.resolve(apex()["workbench.status"]({}, { location: ctx.location }))
            .then((out) => {
              if ((out as { enabled?: unknown }).enabled === true) ctx.ui.router.navigate({ type: "plugin", name: PAGE })
              else ctx.ui.toast.show({ message: "/apex-settings is experimental: set workbench.enabled to true", variant: "warning" })
            })
            .catch(() => ctx.ui.toast.show({ message: "/apex-settings: the apex server did not answer", variant: "warning" })),
      },
    ],
  }))

  return () => offPage()
}
