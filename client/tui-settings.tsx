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
import { sayCount } from "../gui/i18n.js"
import { UI_RPC_DEFINITION } from "../rpc-ui.js"
import {
  autonomyLines,
  autonomyViewOf,
  type AutonomyView,
  changeFor,
  editKindOf,
  errorOf,
  isRetryable,
  isRpcUnavailable,
  keyedChangeFor,
  listItems,
  helpOf,
  type ListItem,
  moveCursor,
  nonceOf,
  outcomeOf,
  restartNeededFor,
  rowLine,
  titleOf,
  word,
  type SettingRow,
  type SettingsScope,
  type WriteOutcome,
} from "../gui/settings-model.js"
import { LOCALE, say } from "./tui-text.js"

type Context = Plugin.Context
type Reply = Record<string, unknown>
type ReviewOutcome = Extract<WriteOutcome, { kind: "review" }>

/** The router page's name (`ui.router.navigate({ type: "plugin", name })`). */
const PAGE = "apex.settings"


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
    /** What each function does now under `autonomy`: listed while that key is selected. */
    const [autonomy, setAutonomy] = createSignal<AutonomyView | undefined>(undefined)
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
        setLoadError(isRpcUnavailable(out) ? word(LOCALE, "moduleUi") : failure.message)
        return
      }
      setLoadError(undefined)
      setRows((out.entries as SettingRow[] | undefined) ?? [])
      setAutonomy(autonomyViewOf(out))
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
        title: say(LOCALE, "settings.confirmTitle"),
        message: `${pending.lines.join("\n")}\n\n${say(LOCALE, "settings.confirmNote")}`,
        label: { confirm: say(LOCALE, "settings.confirm"), cancel: say(LOCALE, "settings.cancel") },
      })
      if (sure !== true) {
        await reply(apex()["settings.cancel"]({ pendingID: pending.pendingID }, { location: ctx.location }))
        return show(say(LOCALE, "settings.cancelled"))
      }
      if (Date.now() >= pending.expiresAt) return show(say(LOCALE, "settings.expired"), "warning")
      const out = await reply(apex()["settings.confirm"]({ pendingID: pending.pendingID, nonce }, { location: ctx.location }))
      const outcome = outcomeOf(out, restartNeededFor(rows(), pending.paths), LOCALE)
      if (outcome.kind === "error" && isRetryable(outcome.code)) {
        show(outcome.message, "warning")
        return confirmFlow(pending, nonce)
      }
      report(outcome)
    }

    /** Settles a settings.set reply: a finished write, a sensitive change to confirm, or a failure. */
    const settle = async (row: SettingRow, out: Reply): Promise<void> => {
      const outcome = outcomeOf(out, restartNeededFor(rows(), [row.path]), LOCALE)
      if (outcome.kind === "review") {
        const nonce = nonceOf(out)
        if (!nonce) return show(say(LOCALE, "settings.notConfirmed"), "warning")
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
      if (kind.kind === "readonly") return show(say(LOCALE, "settings.readOnly", { title: titleOf(row.path, LOCALE), reason: kind.reason }), "warning")
      if (kind.kind === "choice") {
        const picked = await ctx.ui.dialog.select<unknown>({
          title: titleOf(row.path, LOCALE),
          options: kind.options.map((option) => ({ title: option.title, value: option.value })),
        })
        if (picked === undefined) return
        return save(row, { path: row.path, value: picked })
      }
      if (kind.kind === "text") {
        const text = await ctx.ui.dialog.prompt({
          title: titleOf(row.path, LOCALE),
          description: `${helpOf(row, LOCALE)}\n${kind.placeholder}`,
          value: kind.value,
        })
        if (text === undefined) return
        const draft = changeFor(row, text, LOCALE)
        if (!draft.ok) return show(draft.message, "warning")
        return save(row, draft.change)
      }
      const entries = kind.entries
      const pick = await ctx.ui.dialog.select<number>({
        title: say(LOCALE, "settings.entriesTitle", { title: titleOf(row.path, LOCALE) }),
        options: [
          ...entries.map((entry, index) => ({
            title: entry.label,
            value: index,
            description: entry.kind === "literal" ? say(LOCALE, "settings.entryPlain") : (entry.reference ?? say(LOCALE, "settings.entryRef")),
          })),
          { title: say(LOCALE, "settings.addEntry"), value: -1 },
        ],
      })
      if (pick === undefined) return
      const existing = entries[pick]
      let key: string[] = []
      if (existing) {
        key = existing.key
      } else {
        const name = await ctx.ui.dialog.prompt({ title: say(LOCALE, "settings.nameTitle", { title: titleOf(row.path, LOCALE) }), description: say(LOCALE, "settings.nameHelp") })
        if (name === undefined) return
        key = [name]
      }
      const text = await ctx.ui.dialog.prompt({
        title: `${titleOf(row.path, LOCALE)} · ${key.join(" · ")}`,
        description: say(LOCALE, "settings.refHelp"),
        placeholder: say(LOCALE, "settings.refHint"),
        value: existing?.reference ?? "",
      })
      if (text === undefined) return
      const draft = keyedChangeFor(row.path, key, text, LOCALE)
      if (!draft.ok) return show(draft.message, "warning")
      return save(row, draft.change)
    }

    const askFilter = async () => {
      const text = await ctx.ui.dialog.prompt({
        title: say(LOCALE, "settings.filter"),
        description: say(LOCALE, "settings.filterHelp"),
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
        { bind: "up", title: say(LOCALE, "settings.prev"), run: () => setCursor(moveCursor(items(), active(), -1)) },
        { bind: "k", title: say(LOCALE, "settings.prev"), run: () => setCursor(moveCursor(items(), active(), -1)) },
        { bind: "down", title: say(LOCALE, "settings.next"), run: () => setCursor(moveCursor(items(), active(), 1)) },
        { bind: "j", title: say(LOCALE, "settings.next"), run: () => setCursor(moveCursor(items(), active(), 1)) },
        {
          bind: "return",
          title: say(LOCALE, "settings.edit"),
          run: () => {
            const row = selected()
            if (row) void edit(row)
          },
        },
        { bind: "/", title: say(LOCALE, "settings.filter"), run: () => void askFilter() },
        {
          bind: "c",
          title: say(LOCALE, "settings.clearFilter"),
          run: () => {
            setFilter("")
            setCursor(moveCursor(items(), undefined, 1))
          },
        },
        {
          bind: "d",
          title: say(LOCALE, "settings.onlyChanged"),
          run: () => {
            setOnlyChanged(!onlyChanged())
            setCursor(moveCursor(items(), undefined, 1))
          },
        },
        { bind: "s", title: say(LOCALE, "settings.scope"), run: () => switchScope() },
        { bind: "r", title: say(LOCALE, "settings.reload"), run: () => void load() },
        { bind: "escape", title: say(LOCALE, "settings.back"), run: () => ctx.ui.router.navigate({ type: "home" }) },
      ],
    }))

    void load()

    return (
      <box flexDirection="column" flexGrow={1} minHeight={0} paddingLeft={2} paddingRight={2} paddingTop={1}>
        <text fg={ctx.theme.text.base} attributes={TextAttributes.BOLD}>
          {[
            say(LOCALE, "settings.title"),
            word(LOCALE, scope()),
            ...(filter() === "" ? [] : [say(LOCALE, "settings.filterTag", { filter: filter() })]),
            ...(onlyChanged() ? [say(LOCALE, "settings.onlyChangedTag")] : []),
            sayCount(say, LOCALE, "settings.count", rows().length),
          ].join(" · ")}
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
            {`${selected() ? helpOf(selected()!, LOCALE) : ""}${selected()?.requiresRestart ? ` · ${word(LOCALE, "restartNote")}` : ""}`}
          </text>
        </Show>
        <Show when={selected()?.path === "autonomy" && autonomy()}>
          <box flexDirection="column" flexShrink={0}>
            <For each={autonomyLines(autonomy()!, LOCALE)}>{(line) => <text fg={ctx.theme.text.muted}>{`  ${line.title}: ${line.value} · ${line.note}`}</text>}</For>
          </box>
        </Show>
        <Show when={notice()}>
          <text fg={ctx.theme.text.muted} flexShrink={0} paddingTop={1}>
            {notice()}
          </text>
        </Show>
        <text fg={ctx.theme.text.muted} flexShrink={0} paddingTop={1}>
          {say(LOCALE, "settings.hint")}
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
        title: say(LOCALE, "cmd.settings"),
        group: "apex",
        palette: true,
        slash: { name: "apex-settings" },
        // Experimental: the page opens only while `workbench.enabled` is on (core/workbench-gate.ts); otherwise a toast says so.
        run: () =>
          void Promise.resolve(apex()["workbench.status"]({}, { location: ctx.location }))
            .then((out) => {
              if ((out as { enabled?: unknown }).enabled === true) ctx.ui.router.navigate({ type: "plugin", name: PAGE })
              else ctx.ui.toast.show({ message: say(LOCALE, "settings.experimental"), variant: "warning" })
            })
            .catch(() => ctx.ui.toast.show({ message: say(LOCALE, "settings.noAnswer"), variant: "warning" })),
      },
    ],
  }))

  return () => offPage()
}
