/**
 * apex settings for OpenCode Desktop (contract 1.22): the settings page «apex» (Settings › Plugins). Schema-driven over
 * the apex-ui `settings.*` RPC (core/settings-rpc.ts). Every value is read and written there; the pure view-model is
 * gui/settings-model.ts, which the TUI page shares.
 *
 *   - Booleans and enums save at once. Other keys open one edit card with one host editor: Save, Reset, Cancel.
 *   - Secret keys take references only. A keyed secret (headers, variables) lists its entries, each edited on its own.
 *   - A sensitive change comes back `pending`: the review card lists it, then Confirm (settings.confirm) or Cancel
 *     (settings.cancel). The nonce lives in this closure only, never in the page state.
 *   - Desktop's settings search finds keys through the page's entries, which come from settings.schema. A page's
 *     entries are fixed when it is added, so the page is added again once the schema has arrived.
 *
 * Wire shapes as in gui/cred.ts: `RpcAsync` resolves with the HTTP body (the method's result is `json.output`). A failed
 * call carries `json.type` (the host's `rpc.unavailable`, or a backend code) and `json.message`.
 */

import plugin from "@opencode/plugin"
import ui from "@opencode/ui"
import { RPC_ID } from "./cred-types"
import {
  badgeFor,
  changeFor,
  draftOf,
  editKindOf,
  errorOf,
  groupSettings,
  isRetryable,
  isRpcUnavailable,
  keyedChangeFor,
  MODULE_UI_NOTICE,
  nonceOf,
  outcomeOf,
  placeholderOf,
  restartNeededFor,
  searchEntries,
  secretEntries,
  shownValue,
  type SearchEntry,
  type SecretEntry,
  type SettingRow,
  type SettingsScope,
  type WriteOutcome,
} from "./settings-model"

type WindowCtx = Parameters<Parameters<typeof plugin.defineWindow>[0]>[0]
type Node = ReturnType<typeof ui.text>
type Page = ReturnType<WindowCtx["AddSettingsPage"]>
type Obj = Record<string, unknown>

/** The edit card: one key in one of its modes. `key` is the keyed secret's entry being edited. */
interface Editing {
  readonly row: SettingRow
  readonly mode: "value" | "entries" | "entry" | "add"
  readonly key?: string[]
}

/** The confirm card of a sensitive change. The nonce is kept here only, never in the model or in a render. */
interface Review {
  readonly pendingID: string
  readonly nonce: string
  readonly expiresAt: number
  readonly lines: string[]
  readonly paths: string[]
}

function isObj(value: unknown): value is Obj {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined
}

/** The RPC method's result inside the HTTP body (`{ output }`, or `{ data: { output } }`). */
function outputOf(res: { ok: boolean; json?: unknown } | undefined): unknown {
  if (!res?.ok || !isObj(res.json)) return undefined
  if ("output" in res.json) return res.json.output
  return isObj(res.json.data) && "output" in res.json.data ? res.json.data.output : undefined
}

/** The apex settings page of the window (gui/init.ts calls it). */
export function attachSettings(ctx: WindowCtx): void {
  const App = ctx.GetService("App")
  const Server = ctx.GetService("Server")
  const Store = ctx.GetService("Store")
  const Toast = ctx.GetService("Toast")
  const changed = ctx.CreateSignal()
  /** The edit card's text: a value, a reference, or a new entry's reference. */
  const valueEditor = ctx.CreateEditor()
  /** A new keyed entry's name. */
  const nameEditor = ctx.CreateEditor()
  const scopeValue = Store.Value<SettingsScope>("settings.scope", "global")

  let scope: SettingsScope = scopeValue.Get() === "project" ? "project" : scopeValue.Get() === "personal" ? "personal" : "global"
  let rows: SettingRow[] = []
  let loadError: string | undefined
  let notice: string | undefined
  let editing: Editing | undefined
  let review: Review | undefined
  let schemaLoaded = false
  let page: Page | undefined

  /** One apex-ui call. A failure is `{ error, code }`, so every caller reads one shape. */
  async function rpc(method: string, input: Obj | null = {}): Promise<Obj> {
    // A null input goes as `{}`: the host sends a bare body otherwise, and apex answers rpc.invalid_input.
    const res = await Server.RpcAsync(RPC_ID, method, input ?? {}, { directory: App.Route().directory }).catch((e: unknown) => ({
      ok: false,
      json: undefined,
      error: e instanceof Error ? e.message : String(e),
    }))
    const out = outputOf(res)
    if (isObj(out)) return out
    const json = isObj(res.json) ? res.json : {}
    const message = str(json.message) ?? res.error ?? "could not reach apex"
    return { error: str(json.type) ? `${str(json.type)}: ${message}` : message, code: str(json.type) ?? "rpc" }
  }

  async function load(): Promise<void> {
    const reply = await rpc("settings.get", { scope })
    const failure = errorOf(reply)
    if (failure) {
      rows = []
      loadError = isRpcUnavailable(reply) ? MODULE_UI_NOTICE : failure.message
    } else {
      rows = (reply.entries as SettingRow[] | undefined) ?? []
      loadError = undefined
    }
    changed.Fire()
  }

  async function loadSchema(): Promise<void> {
    if (schemaLoaded) return
    const reply = await rpc("settings.schema")
    if (errorOf(reply)) return
    schemaLoaded = true
    publish(searchEntries((reply.entries as SettingRow[] | undefined) ?? []))
  }

  /** Adds the page with these search entries. A page already added is withdrawn first. */
  function publish(entries: readonly SearchEntry[]): void {
    page?.Withdraw()
    page = ctx.AddSettingsPage({
      id: "apex-settings",
      title: "apex",
      description: "apex settings. Each key is written to its config file and applies as its row says.",
      entries: [...entries],
      render: (view) =>
        view.Memo("apex-settings", `${changed.Version()}:${valueEditor.Version()}:${nameEditor.Version()}:${scope}`, () => body()),
    })
  }

  // --- Writes ------------------------------------------------------------------------------------------------------

  /** Shows a finished or failed write. A finished one closes the edit card and reloads the rows. */
  function report(outcome: WriteOutcome): void {
    if (outcome.kind === "done") {
      editing = undefined
      notice = outcome.message
      Toast.Success("apex settings", outcome.message)
      void load()
    } else if (outcome.kind === "error") {
      notice = outcome.message
      Toast.Error("apex settings", outcome.message)
    }
    changed.Fire()
  }

  function fail(message: string): void {
    notice = message
    changed.Fire()
  }

  /** settings.set with one change, then the page's answer: a sensitive change opens the review card. */
  async function write(row: SettingRow, change: Obj): Promise<void> {
    const reply = await rpc("settings.set", { scope, changes: [change] })
    const outcome = outcomeOf(reply, restartNeededFor(rows, [row.path]))
    if (outcome.kind === "review") {
      const nonce = nonceOf(reply)
      if (!nonce) return fail("The change could not be confirmed: nothing was written.")
      review = { pendingID: outcome.pendingID, nonce, expiresAt: outcome.expiresAt, lines: outcome.lines, paths: outcome.paths }
      notice = undefined
      changed.Fire()
      return
    }
    report(outcome)
  }

  async function confirmReview(): Promise<void> {
    const current = review
    if (!current) return
    if (Date.now() >= current.expiresAt) {
      review = undefined
      return fail("The pending change expired: change the value again.")
    }
    const reply = await rpc("settings.confirm", { pendingID: current.pendingID, nonce: current.nonce })
    const outcome = outcomeOf(reply, restartNeededFor(rows, current.paths))
    // A retryable failure leaves the change pending in the backend, so the card stays open for another Confirm.
    if (outcome.kind === "error" && isRetryable(outcome.code)) return report(outcome)
    review = undefined
    report(outcome)
  }

  async function cancelReview(): Promise<void> {
    const current = review
    if (!current) return
    review = undefined
    notice = "Change cancelled."
    changed.Fire()
    await rpc("settings.cancel", { pendingID: current.pendingID })
  }

  /** The edit card's Save: the value (or reference) of the key, or the entry it names. */
  async function save(): Promise<void> {
    const current = editing
    if (!current) return
    if (current.mode === "entry" || current.mode === "add") {
      const key = current.mode === "add" ? [nameEditor.Text()] : (current.key ?? [])
      const draft = keyedChangeFor(current.row.path, key, valueEditor.Text())
      if (!draft.ok) return fail(draft.message)
      return write(current.row, { ...draft.change })
    }
    const draft = changeFor(current.row, valueEditor.Text())
    if (!draft.ok) return fail(draft.message)
    return write(current.row, { ...draft.change })
  }

  function setScope(next: SettingsScope): void {
    if (next === scope) return
    scope = next
    scopeValue.Set(next)
    editing = undefined
    void load()
  }

  function beginEdit(row: SettingRow): void {
    const kind = editKindOf(row, scope)
    editing = { row, mode: "value" }
    valueEditor.SetText(kind.kind === "text" ? kind.value : "")
    nameEditor.SetText("")
    changed.Fire()
  }

  function beginEntries(row: SettingRow): void {
    editing = { row, mode: "entries" }
    changed.Fire()
  }

  function beginEntry(row: SettingRow, entry: SecretEntry | undefined): void {
    editing = entry ? { row, mode: "entry", key: entry.key } : { row, mode: "add" }
    valueEditor.SetText(entry?.reference ?? "")
    nameEditor.SetText("")
    changed.Fire()
  }

  function closeEdit(): void {
    editing = undefined
    changed.Fire()
  }

  // --- Drawing -----------------------------------------------------------------------------------------------------

  function card(children: Node[]): Node {
    return ui.frame({ direction: "col", w: "full", px: 12, py: 10, gap: 8, fill: "surface-1", border: "border-weak", borderWidth: 1, radius: 8 }, children)
  }

  function body(): Node {
    const children: Node[] = [
      ui.row({ gap: 8, align: "center" }, [
        ui.segmented({
          key: "scope",
          items: [
            { id: "global", label: "Global" },
            { id: "project", label: "Project" },
            { id: "personal", label: "Personal" },
          ],
          value: scope,
          onChange: (event) => setScope(event.value === "project" ? "project" : event.value === "personal" ? "personal" : "global"),
        }),
        ui.text(`${rows.length} keys · search settings for any key`, { size: 12, color: "text-weak" }),
      ]),
    ]
    if (loadError) children.push(ui.text(loadError, { color: "status-danger" }))
    if (notice) children.push(ui.text(notice, { size: 12, color: "text-weak" }))
    if (review) children.push(reviewCard(review))
    if (editing) children.push(editCard(editing))
    for (const group of groupSettings(rows)) {
      children.push(ui.settingsList({ key: `group-${group.id}`, title: group.title }, group.rows.map(rowNode)))
    }
    return ui.col({ gap: 12 }, children)
  }

  /** The row's second line: description, default, where it is set, and the restart and read-only notes. */
  function describe(row: SettingRow): string {
    const parts = [row.description]
    if (!row.secret) parts.push(`default ${draftOf({ value: row.default, default: undefined, secret: false }) || "empty"}`)
    parts.push(badgeFor(row.origin).label)
    if (row.requiresRestart) parts.push("restart needed")
    if (row.readOnly) parts.push(`read-only${row.readOnlyReason ? `: ${row.readOnlyReason}` : ""}`)
    return parts.filter((part) => part !== "").join(" · ")
  }

  function rowNode(row: SettingRow): Node {
    return ui.settingsRow({ id: row.path, title: row.path, description: describe(row) }, control(row))
  }

  /** The row's control: a switch or a select (saved at once), or the current value and an Edit or Entries button. */
  function control(row: SettingRow): Node {
    const kind = editKindOf(row, scope)
    if (kind.kind === "readonly") return ui.text(shownValue(row) || "empty", { size: 12, color: "text-weak", mono: true })
    if (row.type === "boolean") {
      return ui.switch({
        key: row.path,
        checked: (row.value ?? row.default) === true,
        onChange: (event) => void write(row, { path: row.path, value: event.checked === true }),
      })
    }
    if (row.type === "enum") {
      return ui.row({ gap: 8, align: "center" }, [
        ui.select({
          key: row.path,
          value: String(row.value ?? row.default ?? ""),
          options: (row.values ?? []).map((value) => ({ value, label: value })),
          onChange: (event) => void write(row, { path: row.path, value: event.value ?? null }),
        }),
        ui.button({ text: "Reset", variant: "ghost", size: "small", onPress: () => void write(row, { path: row.path, value: null }) }),
      ])
    }
    const keyed = kind.kind === "keyed"
    return ui.row({ gap: 8, align: "center" }, [
      ui.text(shownValue(row) || "empty", { size: 12, color: "text-weak", mono: true, truncate: true }),
      ui.button({
        text: keyed ? "Entries" : "Edit",
        variant: "ghost",
        size: "small",
        onPress: () => (keyed ? beginEntries(row) : beginEdit(row)),
      }),
    ])
  }

  function reviewCard(current: Review): Node {
    return card([
      ui.text("Confirm the change", { weight: "semibold" }),
      ...current.lines.map((line) => ui.text(line, { mono: true, size: 12, wrap: true })),
      ui.text("Nothing is written until you confirm.", { size: 12, color: "text-weak" }),
      ui.row({ gap: 8, justify: "end" }, [
        ui.button({ text: "Cancel", variant: "ghost", size: "small", onPress: () => void cancelReview() }),
        ui.button({ text: "Confirm", variant: "submit", size: "small", onPress: () => void confirmReview() }),
      ]),
    ])
  }

  function entryNode(row: SettingRow, entry: SecretEntry): Node {
    return ui.row({ gap: 8, align: "center" }, [
      ui.text(entry.label, { mono: true, size: 12, grow: 1, truncate: true }),
      ui.text(entry.kind === "literal" ? "literal: replace it" : (entry.reference ?? "reference"), { size: 12, color: "text-weak" }),
      ui.button({ text: "Edit", variant: "ghost", size: "small", onPress: () => beginEntry(row, entry) }),
      ui.button({ text: "Remove", variant: "ghost", size: "small", onPress: () => void write(row, { path: row.path, key: entry.key, value: null }) }),
    ])
  }

  function editCard(current: Editing): Node {
    const { row } = current
    if (current.mode === "entries") {
      return card([
        ui.text(row.path, { weight: "semibold" }),
        ui.text("Each entry takes a reference: env:NAME, {env:NAME}, ${NAME}, file:PATH or {file:PATH}.", { size: 12, color: "text-weak" }),
        ...secretEntries(row.value).map((entry) => entryNode(row, entry)),
        ui.row({ gap: 8, justify: "end" }, [
          ui.button({ text: "Add entry", variant: "ghost", size: "small", onPress: () => beginEntry(row, undefined) }),
          ui.button({ text: "Close", variant: "ghost", size: "small", onPress: () => closeEdit() }),
        ]),
      ])
    }
    const title = current.mode === "value" ? row.path : current.mode === "add" ? `${row.path} · new entry` : `${row.path} · ${(current.key ?? []).join(" · ")}`
    const fields: Node[] = []
    if (current.mode === "add") {
      fields.push(
        ui.col({ gap: 4 }, [
          ui.text("Name", { size: 12, color: "text-weak" }),
          ui.field({ editor: nameEditor, placeholder: "header or variable name", onSubmit: () => void save() }),
        ]),
      )
    }
    fields.push(
      ui.col({ gap: 4 }, [
        ui.text(current.mode === "value" ? "Value" : "Reference", { size: 12, color: "text-weak" }),
        ui.field({ editor: valueEditor, secure: row.secret, placeholder: placeholderOf(row), onSubmit: () => void save() }),
      ]),
    )
    const actions: Node[] = []
    if (current.mode !== "value") {
      actions.push(ui.button({ text: "Back", variant: "ghost", size: "small", onPress: () => beginEntries(row) }))
    } else {
      actions.push(ui.button({ text: "Reset", variant: "ghost", size: "small", onPress: () => void write(row, { path: row.path, value: null }) }))
    }
    actions.push(ui.button({ text: "Cancel", variant: "ghost", size: "small", onPress: () => closeEdit() }))
    actions.push(ui.button({ text: "Save", variant: "submit", size: "small", onPress: () => void save() }))
    return card([
      ui.text(title, { weight: "semibold" }),
      ui.text(row.description, { size: 12, color: "text-weak" }),
      ...fields,
      ui.row({ gap: 8, justify: "end" }, actions),
    ])
  }

  // --- Start -------------------------------------------------------------------------------------------------------

  // The page is there at once; its search entries and rows arrive when the server answers (and again on reconnect).
  publish([])
  void loadSchema()
  void load()
  Server.Connected.Connect((up) => {
    if (!up) return
    void loadSchema()
    void load()
  })
}
