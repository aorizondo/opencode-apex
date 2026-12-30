/**
 * apex settings for OpenCode Desktop (contract 1.22): the settings page «apex» (Settings › Plugins). Schema-driven over
 * the apex-ui `settings.*` RPC (core/settings-rpc.ts). The pure view-model is gui/settings-model.ts (shared with the
 * TUI), the layout of the keys gui/settings-layout.ts, the fold rules and plurals gui/settings-fold.ts, and the words
 * (English and Spanish) gui/settings-text.ts.
 *
 *   - The page opens on a search field, then one card per section: Overview and Autonomy (open at first), then one per
 *     group. Every card has the same header (title, a pill and a count in fixed slots, a chevron at the right edge) and the
 *     same inset; rows sit inside their group's card. Inside a group the keys people really change come first, then one
 *     lighter "Advanced" fold with the rest. Only open cards are drawn.
 *   - Every row has the same shape: the title, the help sentence, one muted line (the key, then the badges), and a value
 *     column at the right of one width: a control when the setting can be written, the value as text when it cannot.
 *     A long value opens below the text, formatted.
 *   - The search field filters live over the key, the titles and the help in both languages. A search opens every card
 *     with a match and its Advanced parts, hides the rest, and says how many settings match; clearing it brings back the
 *     fold state the person left.
 *   - Nothing is written as you click. Switches, choices and typed text are staged; one bar says how many changes are
 *     ready and applies them in a single write (saving opencode.json reloads OpenCode's plugins in every window).
 *   - Secret keys take references only. A keyed secret (headers, variables) lists its entries, each staged on its own.
 *   - A sensitive change comes back `pending`: the review card lists it, then Confirm (settings.confirm) or Cancel
 *     (settings.cancel). The nonce lives in this closure only, never in the page state.
 *   - Desktop's settings search finds keys through the page's entries (titles and help in the page language); the page
 *     opens the group of the key search reveals. Entries are fixed when a page is added, so it is added again once the
 *     schema has arrived or the language changes.
 *
 * Wire shapes as in gui/cred.ts: `RpcAsync` resolves with the HTTP body (the method's result is `json.output`). A failed
 * call carries `json.type` (the host's `rpc.unavailable`, or a backend code) and `json.message`.
 */

import plugin from "@opencode/plugin"
import { onLanguage } from "./language"
import { freshEditor } from "./fresh-editor"
import ui from "@opencode/ui"
import { RPC_ID } from "./cred-types"
import {
  autonomyLines,
  autonomyOptions,
  autonomyViewOf,
  badgeText,
  draftOf,
  editKindOf,
  errorOf,
  fieldKindOf,
  groupBlurb,
  groupTitle,
  groupViews,
  helpOf,
  isChanged,
  isWritten,
  isRetired,
  isRetryable,
  matchesWords,
  queryWords,
  searchTextOf,
  isRpcUnavailable,
  keyedChangeFor,
  limitsText,
  localeOf,
  moduleState,
  nonceOf,
  oldNote,
  outcomeOf,
  overviewOf,
  readOnlyOf,
  restartNeededFor,
  searchEntries,
  secretEntries,
  stagedChanges,
  untouchedDrafts,
  titleOf,
  unitText,
  valueText,
  VOICE_MODEL_KEYS,
  word,
  type AutonomyView,
  type DeprecatedFiles,
  type EntryChange,
  type ExplainView,
  type GroupView,
  type Locale,
  type SearchEntry,
  type SettingRow,
  type SettingsScope,
  type Word,
  type WriteOutcome,
} from "./settings-model"
import { advancedId, countWord, describedIn, flipFold, headerPress, isOpen, isSearching, joinIds, matchCount, parseIds, type FoldState } from "./settings-fold"
import { SEARCH_ROW_CAP, capRows, isEmptyValue, middleCut, needsView, readOnlyBadge, scopeAllReadOnly, viewLines, viewState, wholeText } from "./settings-view"

type WindowCtx = Parameters<Parameters<typeof plugin.defineWindow>[0]>[0]
type Node = ReturnType<typeof ui.text>
type Page = ReturnType<WindowCtx["AddSettingsPage"]>
type Editor = ReturnType<WindowCtx["CreateEditor"]>
type FieldKind = ReturnType<typeof fieldKindOf>
type Obj = Record<string, unknown>

/** The confirm card of a sensitive change. The nonce is kept here only, never in the model or in a render. */
interface Review {
  readonly pendingID: string
  readonly nonce: string
  readonly expiresAt: number
  readonly lines: string[]
  readonly paths: string[]
}

/** The entry of a keyed secret being typed: a new one (`key` undefined) or an existing one. */
interface EntryEdit {
  readonly path: string
  readonly key?: string[]
}

/** The most models a picker lists: the catalog can hold hundreds. */
const PICKER_MAX = 400
/** How often an open page compares its rows with the files. */
const WATCH_MS = 4000
/** A draw slower than this is reported (once) by the watch loop. */
const SLOW_DRAW_MS = 120
/** The most characters of a caught throw (message and stack together) the callout draws and settings.lastError keeps. */
const FAILURE_TEXT_MAX = 4000

/** A throw of the page body's draw, drawn in place of the page until Retry. `reported`: the watch loop has warned about it. */
interface DrawFailure {
  readonly message: string
  readonly stack: string
  reported: boolean
}

/** Kinds that open an edit area below the row. */
const EDIT_KINDS: ReadonlySet<FieldKind> = new Set<FieldKind>(["model", "voice-model", "long", "json", "list", "secret", "keyed"])

/**
 * One set of spacing and widths for the whole page, read by every card, header, row and editor. At the page's 720 px:
 * the value column is 220 px, so the text column keeps at least 420 px.
 */
const SPACE = {
  /** The one content inset: a header's title, a row's title, a body's text and an editor all start here, inside a card. */
  inset: 20,
  /** Between two items of a row, and between two cards. */
  gap: 10,
  radius: 10,
  /** Vertical padding of a row, of a card header and of a body. */
  rowPy: 10,
  headH: 60,
  partH: 36,
  bodyPy: 12,
  /** The value column at the right of every row: a control, or the value as text. */
  controlW: 220,
  /** A number's field and its unit share the value column. */
  numberW: 160,
  unitW: 52,
  /** A select or a field in an autonomy line. */
  /** The pill slot of a header (start-aligned, so pills share their left edge) and the count slot (end-aligned). */
  pillW: 132,
  countW: 44,
  chevronW: 14,
  /** The module grid: three columns, equal chips. */
  chipCols: 3,
  chipGap: 8,
  chipH: 66,
  chipLabelH: 34,
  /** Glyph insets measured in the window: a chevron and a switch draw this far inside their box, so their row gives it back and they end on the values' edge. */
  chevronInset: 7,
  switchInset: 4,
  chipPx: 10,
  chipPy: 8,
}

const WEAK = Object.freeze({ size: 12, color: "text-weak" as const })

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
  /** A new keyed entry's name, the reference typed for an entry, and the search text. */
  const nameEditor = freshEditor(ctx)
  const entryEditor = freshEditor(ctx)
  const searchEditor = freshEditor(ctx)
  const scopeValue = Store.Value<SettingsScope>("settings.scope", "global")
  /** Fold state: sections and groups unfolded (`settings.open`), and the open-by-default ones folded (`settings.closed`). */
  const openValue = Store.Value<string>("settings.open", "")
  const closedValue = Store.Value<string>("settings.closed", "")
  /** The last throw of a draw (JSON: at, message, stack), written by the watch loop, so it can be read after a reload. */
  const lastErrorValue = Store.Value<string>("settings.lastError", "")

  let scope: SettingsScope = scopeValue.Get() === "project" ? "project" : scopeValue.Get() === "personal" ? "personal" : "global"
  let rows: SettingRow[] = []
  let loaded = false
  let loadError: string | undefined
  let target: { file?: string; exists?: boolean; needsCreateOk?: boolean; refused?: { message?: string } } = {}
  let deprecated: DeprecatedFiles | undefined
  let version = ""
  let explain: ExplainView | undefined
  let autonomy: AutonomyView | undefined
  let notice: string | undefined
  let review: Review | undefined
  let busy = false
  let createOk = false
  let onlyChanged = false
  let schemaLoaded = false
  let page: Page | undefined
  /** Key → lowercase search text of `rows`, built in load() with them (never in a draw, the heaviest one is the first search). */
  let searchIndex: Map<string, string> | undefined
  /** The throw the page shows instead of its body, and the slowest draw since the watch loop last reported. */
  let drawFailure: DrawFailure | undefined
  let slowestDraw: number | undefined
  /** The staged changes of the draw in progress, so each row does not work them out again. */
  let drawnStaged: ReturnType<typeof staged> | undefined
  let revealed: string | undefined
  let rev = 0
  /** When the page was last drawn, and whether the loop that follows the files runs. */
  let lastDrawn = 0
  let watching = false
  /** Which cards are unfolded, and which open-by-default ones are folded. */
  let fold: FoldState = { open: parseIds(openValue.Get()), closed: parseIds(closedValue.Get()) }
  /** Rows whose edit or view area is open. */
  const expanded = new Set<string>()
  /** Staged choices (a switch, a select): value, or null to go back to the default. */
  const picks = new Map<string, unknown>()
  /** Fields of the rows drawn so far, by key. The typed text is the draft. */
  const editors = new Map<string, Editor>()
  /** Staged values of keyed secrets, by `path\0key`. */
  const entries = new Map<string, EntryChange>()
  let entryEdit: EntryEdit | undefined
  /** The speech models `voice.models` lists. */
  let voiceModels: string[] | "loading" | "failed" | undefined
  let schemaRows: SettingRow[] = []
  /** Every row of the scope is read-only: the badge is then left out of the rows (the scope's notice says it once). */
  let everyRowReadOnly = false

  const locale = (): Locale => localeOf(App.Locale())
  const say = (key: Word, vars: Record<string, string | number> = {}): string => word(locale(), key, vars)
  const touch = (): void => {
    rev++
    changed.Fire()
  }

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

  /**
   * Replaces the rows, and their search index with them. Every path that replaces the rows comes here, so first the fields
   * nobody typed in are dropped: a draw made them from the old rows, and their old text would count as a change of the new
   * ones (a staged revert of what was just applied). A field the person typed in keeps its text.
   */
  function setRows(next: SettingRow[]): void {
    const texts = new Map([...editors].map(([path, editor]) => [path, editor.Text()]))
    for (const path of untouchedDrafts(rows, next, texts)) editors.delete(path)
    // A row the new rows lack (a failed read leaves none): an untouched field is made again from the row when it is back.
    const kept = new Set(next.map((row) => row.path))
    for (const row of rows) if (!kept.has(row.path) && texts.get(row.path) === draftOf(row)) editors.delete(row.path)
    rows = next
    searchIndex = new Map(next.map((row) => [row.path, searchTextOf(row)]))
  }

  async function load(): Promise<void> {
    const reply = await rpc("settings.get", { scope })
    const failure = errorOf(reply)
    if (failure) {
      setRows([])
      loadError = isRpcUnavailable(reply) ? say("moduleUi") : failure.message
    } else {
      setRows((reply.entries as SettingRow[] | undefined) ?? [])
      loadError = undefined
      target = isObj(reply.target) ? (reply.target as typeof target) : {}
      deprecated = isObj(reply.deprecated) ? (reply.deprecated as unknown as DeprecatedFiles) : undefined
      version = str(reply.version) ?? version
      autonomy = autonomyViewOf(reply)
    }
    loaded = true
    touch()
    // The overview's warnings come second: they must not hold up the first draw.
    const why = await rpc("settings.explain")
    explain = errorOf(why) ? undefined : (why as ExplainView)
    touch()
  }

  function stagedNow() {
    return drawnStaged ?? staged()
  }

  /** The matcher of a search, over the index load() built with the rows (a row it lacks is read on its own, never kept). */
  function matcherFor(query: string): (row: SettingRow) => boolean {
    const index = searchIndex
    const words = queryWords(query)
    return (row) => matchesWords(index?.get(row.path) ?? searchTextOf(row), words)
  }

  /**
   * Keeps the rows equal to the files while the page is on screen: opencode.json can change by hand, from another window or
   * from an agent. Staged choices stay; a field nobody touched takes the new value.
   */
  async function refreshRows(): Promise<void> {
    if (!loaded || busy) return
    const asked = scope
    const reply = await rpc("settings.get", { scope: asked })
    // A failure is not shown: the plugin is briefly away while OpenCode reloads it, and the next round asks again.
    if (errorOf(reply) || asked !== scope || busy) return
    const next = (reply.entries as SettingRow[] | undefined) ?? []
    if (loadError === undefined && JSON.stringify(next) === JSON.stringify(rows)) return
    // load() drops the untouched fields when it replaces the rows (setRows).
    await load()
  }

  async function watchFiles(): Promise<void> {
    if (watching) return
    watching = true
    try {
      for (;;) {
        await new Promise<void>((done) => setTimeout(done, WATCH_MS))
        reportDraws()
        const before = Date.now()
        changed.Fire()
        await new Promise<void>((done) => setTimeout(done, 250))
        // Not drawn after a change: the page is closed or another one is open. The next draw starts the loop again.
        if (lastDrawn < before) return
        await refreshRows()
      }
    } finally {
      watching = false
    }
  }

  /** From the watch loop, never in a draw (the host fails a page that logs an error while it draws): one warning for a caught throw, one for the slowest slow draw. */
  function reportDraws(): void {
    const failure = drawFailure
    if (failure && !failure.reported) {
      failure.reported = true
      const at = failure.stack.split("\n").map((line) => line.trim()).find((line) => line.startsWith("at ")) ?? ""
      console.warn(`apex: the settings page failed to draw: ${failure.message}${at ? ` (${at})` : ""}`)
      lastErrorValue.Set(JSON.stringify({ at: Date.now(), message: failure.message, stack: failure.stack }))
    }
    if (slowestDraw !== undefined) {
      console.warn(`apex: a settings page draw took ${slowestDraw} ms`)
      slowestDraw = undefined
    }
  }

  async function loadSchema(): Promise<void> {
    if (schemaLoaded) return
    const reply = await rpc("settings.schema")
    if (errorOf(reply)) return
    schemaLoaded = true
    schemaRows = (reply.entries as SettingRow[] | undefined) ?? []
    publish()
  }

  /** The speech models, asked once when a voice model row is opened. */
  async function loadVoiceModels(): Promise<void> {
    if (voiceModels !== undefined) return
    voiceModels = "loading"
    const reply = await rpc("voice.models")
    const list = Array.isArray(reply.models) ? (reply.models as { ref?: unknown; kind?: unknown }[]) : undefined
    voiceModels = list ? list.filter((m) => m.kind === "speech").map((m) => String(m.ref)) : "failed"
    touch()
  }

  /** The chat models OpenCode lists, as `providerID/modelID` with the model's own name. */
  function chatModels(): { value: string; label: string }[] {
    try {
      return ctx
        .GetService("Models")
        .List()
        .slice(0, PICKER_MAX)
        .map((m) => ({ value: `${m.providerId}/${m.modelId}`, label: `${m.providerName ?? m.providerId} · ${m.name}` }))
    } catch {
      return []
    }
  }

  /** Adds the page with its search entries (in the page language). A page already added is withdrawn first. */
  function publish(): void {
    const entriesNow: SearchEntry[] = searchEntries(schemaRows, locale())
    page?.Withdraw()
    page = ctx.AddSettingsPage({
      id: "apex-settings",
      title: "apex",
      description: say("intro"),
      entries: entriesNow,
      render: (view, props) => {
        if (props?.target && props.target !== revealed) reveal(props.target)
        lastDrawn = Date.now()
        // The page's `changed` is what draws it again, so the watch loop can tell a page someone looks at from a closed one.
        if (!watching) void watchFiles()
        return view.Memo("apex-settings", `${rev}:${editorsVersion()}:${scope}:${locale()}`, () => guardedBody())
      },
    })
  }

  /** Opens the group (and its Advanced part) of the key settings search reveals. */
  function reveal(path: string): void {
    revealed = path
    const row = rows.find((candidate) => candidate.path === path) ?? schemaRows.find((candidate) => candidate.path === path)
    if (!row) return
    const group = groupViews([row], {}).at(0)
    if (!group) return
    const opened = new Set(fold.open)
    const closed = new Set(fold.closed)
    opened.add(group.id)
    closed.delete(group.id)
    if (group.advanced.length > 0) opened.add(advancedId(group.id))
    fold = { open: opened, closed }
    saveFold()
    // The render key carries `rev`, so this render already draws the group open.
    rev++
  }

  function saveFold(): void {
    openValue.Set(joinIds(fold.open))
    closedValue.Set(joinIds(fold.closed))
  }

  function editorsVersion(): number {
    let total = nameEditor.Version() + entryEditor.Version() + searchEditor.Version()
    for (const editor of editors.values()) total += editor.Version()
    return total
  }

  /** What an empty field says it takes. */
  function hint(row: SettingRow): string {
    if (row.secret) return say("phRef")
    if (row.type === "number") return limitsText(row, locale()) || say("phNumber")
    return say(row.type === "array" ? "phList" : row.type === "record" || row.type === "union" ? "phJson" : "phText")
  }

  /** The text a key's field starts with: its value, or nothing for a secret. */
  function textOf(row: SettingRow): string {
    const kind = editKindOf(row, scope)
    return kind.kind === "text" ? kind.value : ""
  }

  /** The field of a key: made when first drawn, from the row's current text. */
  function editorOf(row: SettingRow): Editor {
    let editor = editors.get(row.path)
    if (!editor) {
      editor = freshEditor(ctx, textOf(row))
      editors.set(row.path, editor)
    }
    return editor
  }

  /** Forgets every staged change and field: the rows are drawn again from what the server holds. */
  function clearStaged(): void {
    picks.clear()
    editors.clear()
    entries.clear()
    expanded.clear()
    entryEdit = undefined
  }

  function staged() {
    const texts = new Map<string, string>()
    for (const [path, editor] of editors) texts.set(path, editor.Text())
    return stagedChanges(rows, picks, texts, entries, locale())
  }

  // --- Writes ------------------------------------------------------------------------------------------------------

  /** Shows a finished or failed write. A finished one clears what was staged and reloads the rows. */
  function report(outcome: WriteOutcome): void {
    if (outcome.kind === "done") {
      const text = say(outcome.applies === "restart" ? "savedRestart" : outcome.applies === "command" ? "savedCommand" : outcome.applies === "reload" ? "savedReload" : "saved")
      clearStaged()
      notice = text
      Toast.Success("apex", text)
      void load()
    } else if (outcome.kind === "error") {
      notice = outcome.message
      Toast.Error("apex", outcome.message)
    }
    touch()
  }

  function fail(message: string): void {
    notice = message
    touch()
  }

  /** Applies every staged change in one `settings.set`: a sensitive one comes back `pending` and opens the review card. */
  async function apply(): Promise<void> {
    const now = staged()
    if (busy || now.changes.length === 0) return
    if (now.invalid.size > 0) return fail(say("invalidRows", { n: now.invalid.size }))
    busy = true
    touch()
    const reply = await rpc("settings.set", { scope, changes: now.changes, ...(createOk ? { createEntry: true } : {}) })
    busy = false
    const outcome = outcomeOf(reply, restartNeededFor(rows, now.changes.map((change) => change.path)), locale())
    if (outcome.kind === "review") {
      const nonce = nonceOf(reply)
      if (!nonce) return fail(say("noConfirm"))
      review = { pendingID: outcome.pendingID, nonce, expiresAt: outcome.expiresAt, lines: outcome.lines, paths: outcome.paths }
      notice = undefined
      clearStaged()
      void load()
      return touch()
    }
    report(outcome)
  }

  async function confirmReview(): Promise<void> {
    const current = review
    if (!current) return
    if (Date.now() >= current.expiresAt) {
      review = undefined
      return fail(say("expired"))
    }
    const reply = await rpc("settings.confirm", { pendingID: current.pendingID, nonce: current.nonce })
    const outcome = outcomeOf(reply, restartNeededFor(rows, current.paths), locale())
    // A retryable failure leaves the change pending in the backend, so the card stays open for another Confirm.
    if (outcome.kind === "error" && isRetryable(outcome.code)) return report(outcome)
    review = undefined
    report(outcome)
  }

  async function cancelReview(): Promise<void> {
    const current = review
    if (!current) return
    review = undefined
    notice = say("cancelled")
    touch()
    await rpc("settings.cancel", { pendingID: current.pendingID })
  }

  function setScope(next: SettingsScope): void {
    if (next === scope) return
    scope = next
    scopeValue.Set(next)
    clearStaged()
    loaded = false
    void load()
    touch()
  }

  /** Folds or unfolds a card, or a group's Advanced part, and keeps the choice for the rest of the run. */
  function toggleSection(id: string): void {
    fold = flipFold(id, fold)
    saveFold()
    touch()
  }

  /** Opens or closes a row's edit or view area. A read-only row's view gets its own formatted field. */
  function toggleRow(row: SettingRow): void {
    if (expanded.has(row.path)) expanded.delete(row.path)
    else {
      expanded.add(row.path)
      if (VOICE_MODEL_KEYS.has(row.path)) void loadVoiceModels()
    }
    touch()
  }

  /** Stages a choice. The same value as the row holds is dropped by `stagedChanges`. */
  function pick(row: SettingRow, value: unknown): void {
    picks.set(row.path, value)
    touch()
  }

  /** Puts a field back to the row's current value, or to empty (which means: the default). */
  function resetField(row: SettingRow, toDefault: boolean): void {
    editorOf(row).SetText(toDefault ? "" : textOf(row))
    picks.delete(row.path)
    touch()
  }

  function undo(row: SettingRow): void {
    picks.delete(row.path)
    if (editors.has(row.path)) resetField(row, false)
    for (const [id, entry] of entries) if (entry.path === row.path) entries.delete(id)
    touch()
  }

  // --- Drawing -----------------------------------------------------------------------------------------------------

  /** A callout with an icon (a warning, a danger or a note). */
  function callout(text: string, tone: "warning" | "info" | "danger"): Node {
    const fill = tone === "warning" ? "status-warning-bg" : tone === "danger" ? "status-danger-bg" : "status-info-bg"
    const ink = tone === "warning" ? "status-warning" : tone === "danger" ? "status-danger" : "status-info"
    return ui.frame({ direction: "row", w: "full", px: 10, py: 8, gap: 8, align: "start", fill, radius: 8 }, [
      ui.icon(tone === "info" ? "info" : "warning", { size: 16, color: ink }),
      ui.text(text, { size: 13, wrap: true, grow: 1, shrink: true }),
    ])
  }

  /** The one-pixel hairline between a header and its body, and between two rows. */
  function divider(): Node {
    return ui.frame({ w: "full", h: 1, fill: "border-weak" }, [])
  }

  /** The page body, timed. A throw is drawn in its place (selectable, with Retry) instead of failing the whole page. */
  function guardedBody(): Node {
    if (drawFailure) return failureCard(drawFailure)
    const started = Date.now()
    try {
      return body()
    } catch (error) {
      drawnStaged = undefined
      const message = (error instanceof Error ? error.message : String(error)).slice(0, FAILURE_TEXT_MAX)
      const stack = (error instanceof Error ? (error.stack ?? "") : "").slice(0, FAILURE_TEXT_MAX - message.length)
      drawFailure = { message, stack, reported: false }
      return failureCard(drawFailure)
    } finally {
      const ms = Date.now() - started
      if (ms > SLOW_DRAW_MS) slowestDraw = Math.max(slowestDraw ?? 0, ms)
    }
  }

  /** A caught throw of the body: a danger callout whose message and stack can be selected, and Retry. */
  function failureCard(failure: DrawFailure): Node {
    return ui.col({ gap: SPACE.gap }, [
      ui.frame({ key: "draw-failed", direction: "col", w: "full", px: 10, py: 8, gap: 6, fill: "status-danger-bg", radius: 8 }, [
        ui.row({ gap: 8, align: "start" }, [ui.icon("warning", { size: 16, color: "status-danger" }), ui.text(say("drawFailed"), { size: 13, wrap: true, grow: 1, shrink: true })]),
        ui.text(failure.message, { size: 12, mono: true, wrap: true, selectable: true }),
        failure.stack ? ui.text(failure.stack, { size: 11, mono: true, wrap: true, selectable: true, color: "text-weak" }) : null,
      ]),
      ui.row({ gap: 8 }, [ui.button({ key: "draw-retry", text: say("retry"), size: "small", onPress: () => ((drawFailure = undefined), touch()) })]),
    ])
  }

  function body(): Node {
    const children: Node[] = []
    if (!loaded && !loadError) {
      children.push(ui.row({ gap: 8, align: "center", py: 24 }, [ui.loader({}), ui.text(say("loading"), WEAK)]))
      return ui.col({ gap: SPACE.gap }, children)
    }
    if (loadError) {
      children.push(callout(say("loadFailed", { why: loadError }), "danger"))
      children.push(ui.row({ gap: 8 }, [ui.button({ text: say("retry"), size: "small", onPress: () => void load() })]))
      return ui.col({ gap: SPACE.gap }, children)
    }
    const now = staged()
    drawnStaged = now
    const dirty = new Set(now.changes.map((change) => change.path))
    const query = searchEditor.Text().trim()
    const searching = isSearching(query)
    const matchOf = searching ? matcherFor(query) : undefined
    const views = groupViews(rows, { query, matchOf, onlyChanged, locale: locale() })
    // A search draws at most SEARCH_ROW_CAP rows; the rest are counted and the page says to keep typing.
    const capped = searching ? capRows(views, SEARCH_ROW_CAP) : { views, hidden: 0 }
    const matches = matchCount(views)
    everyRowReadOnly = scopeAllReadOnly(rows.map((row) => readOnlyOf(row, scope).readOnly))
    children.push(searchField(searching, matches))
    const modules = (capped.views.find((view) => view.id === "overview")?.common ?? []).filter((row) => row.path.startsWith("modules."))
    if (!searching || modules.length > 0) children.push(overviewSection(modules, dirty, searching))
    const autonomyRow = rows.find((row) => row.path === "autonomy")
    if (autonomyRow && autonomy && (!searching || (matchOf?.(autonomyRow) ?? false))) {
      children.push(autonomySection(autonomyRow, autonomy, dirty.has("autonomy"), searching))
    }
    if (review) children.push(reviewCard(review))
    if (notice) children.push(ui.text(notice, WEAK))
    if (now.changes.length > 0) children.push(applyBar(now.changes.length, now.invalid.size))
    const groups = capped.views.filter((view) => view.id !== "overview" && (!searching || view.common.length + view.advanced.length > 0))
    if (searching && matches === 0) children.push(ui.text(say("noMatch", { q: query }), { ...WEAK, size: 13 }))
    else if (groups.length === 0 && !searching) children.push(ui.text(say(onlyChanged ? "noneChanged" : "emptyFilter"), { ...WEAK, size: 13 }))
    for (const group of groups) {
      children.push(groupSection(group, dirty, searching))
      if ([...group.common, ...group.advanced].some((row) => dirty.has(row.path)) && now.changes.length > 0) children.push(applyBar(now.changes.length, now.invalid.size, true))
    }
    if (capped.hidden > 0) children.push(ui.text(say("moreMatches", { n: capped.hidden }), { ...WEAK, size: 13 }))
    children.push(ui.text(say("searchHint"), { ...WEAK, size: 11 }))
    drawnStaged = undefined
    return ui.col({ gap: SPACE.gap, pb: 24 }, children)
  }

  /** The search field at the top of the page, and under it how many settings match, with the one clear action. */
  function searchField(searching: boolean, matches: number): Node {
    return ui.col({ gap: 6 }, [
      ui.field({ key: "settings-search", editor: searchEditor, size: "small", w: "full", placeholder: say("searchPlaceholder"), label: say("searchPlaceholder") }),
      ...(searching
        ? [
            ui.row({ gap: 8, align: "center", px: SPACE.inset }, [
              ui.text(say(countWord(matches, "matchOne", "matchMany"), { n: matches }), { ...WEAK, size: 13, grow: 1 }),
              linkText("clear-search", say("clearSearch"), () => (searchEditor.SetText(""), touch())),
            ]),
          ]
        : []),
    ])
  }

  /**
   * The header of every card and of every Advanced part: title (and the blurb on one line), a pill in its slot, a count
   * in its slot, and the chevron at the right edge. A part is the same, lighter. Not pressable while a search draws it open.
   */
  function foldHeader(p: { id: string; title: string; blurb?: string; pill?: Node | null; count?: string; countHelp?: string; shown: boolean; searching: boolean; part?: boolean }): Node {
    const part = p.part === true
    const press = headerPress({ searching: p.searching })
    return ui.frame(
      {
        key: `fold-${p.id.replace(/\W/g, "-")}`,
        direction: "row",
        w: "full",
        gap: SPACE.gap,
        px: SPACE.inset,
        pr: SPACE.inset - SPACE.chevronInset,
        h: part ? SPACE.partH : SPACE.headH,
        align: "center",
        // The same press target for a card and a part: the whole row (headerPress).
        ...(press.pressable ? { focusable: press.focusable, role: press.role, hover: press.hover, radius: press.radius, label: p.title, onPress: () => toggleSection(p.id) } : {}),
      },
      [
        // The title column holds only what the state shows: no empty child (a null line made the open Autonomy header taller),
        // and the title is centred, so every header is 60 px with the title in the middle when open.
        ui.col({ gap: 2, grow: 1, shrink: true, h: "full", justify: "center" }, [
          ui.text(p.title, { size: part ? 12 : 14, weight: part ? "medium" : "semibold", color: part ? "text-weak" : undefined, truncate: true }),
          ...(describedIn(p.shown) === "header" && p.blurb ? [ui.text(p.blurb, { ...WEAK, truncate: true })] : []),
        ]),
        ui.frame({ w: SPACE.pillW, direction: "row", justify: "start", align: "center" }, [p.pill ?? null]),
        ui.frame({ w: SPACE.countW, direction: "row", justify: "end", align: "center" }, [p.count !== undefined ? ui.text(p.count, { ...WEAK, mono: true, help: p.countHelp }) : null]),
        ui.icon(p.shown ? "chevron-down" : "chevron-right", { size: SPACE.chevronW, color: "icon-weak" }),
      ],
    )
  }

  /** A card: its header, then (when open) a hairline and the body. */
  function sectionCard(header: Node, shown: boolean, body: Node[]): Node {
    return ui.frame({ direction: "col", w: "full", fill: "surface-1", border: "border-weak", borderWidth: 1, radius: SPACE.radius }, shown ? [header, divider(), ...body] : [header])
  }

  /** The body of a card: a column with the one inset and the body's padding. */
  function bodyOf(children: (Node | null)[]): Node {
    return ui.col({ w: "full", px: SPACE.inset, py: SPACE.bodyPy, gap: SPACE.gap }, children)
  }

  /** The Overview card: its scope, the file it writes, the scope's notice (once), the switches, warnings and the module grid. */
  function overviewSection(modules: SettingRow[], dirty: ReadonlySet<string>, searching: boolean): Node {
    const overview = overviewOf(rows, explain, deprecated, locale())
    const shown = isOpen("overview", fold, searching)
    const header = foldHeader({
      id: "overview",
      title: groupTitle("overview", locale()),
      blurb: groupBlurb("overview", locale()),
      pill: overview.changed > 0 ? ui.badge({ text: say(countWord(overview.changed, "changedOne", "changedCount"), { n: overview.changed }), variant: "accent" }) : null,
      count: String(overview.total),
      countHelp: say(countWord(overview.total, "keyOne", "keyMany"), { n: overview.total }),
      shown,
      searching,
    })
    if (!shown) return sectionCard(header, false, [])
    if (searching) return sectionCard(header, true, [bodyOf([ui.text(groupBlurb("overview", locale()), { ...WEAK, wrap: true }), ...moduleGrid(modules, dirty)])])
    const file = target.refused ? undefined : target.file
    return sectionCard(header, true, [
      bodyOf([
        ui.text(groupBlurb("overview", locale()), { ...WEAK, wrap: true }),
        ui.text(`${say("version")}: ${version || "-"}`, { ...WEAK, mono: true }),
        ui.segmented({
          key: "scope",
          items: [
            { id: "global", label: say("global") },
            { id: "project", label: say("project") },
            { id: "personal", label: say("personal") },
          ],
          value: scope,
          onChange: (event) => setScope(event.value === "project" ? "project" : event.value === "personal" ? "personal" : "global"),
        }),
        ui.text(say(scope === "global" ? "scopeGlobal" : scope === "project" ? "scopeProject" : "scopePersonal"), WEAK),
        ...scopeNotices(),
        ui.col({ gap: 2 }, [
          ui.text(say("writesTo"), { size: 11, color: "text-weaker" }),
          file
            ? ui.text(`${file}${target.exists === false ? ` ${say("fileNew")}` : ""}`, { size: 12, mono: true, wrap: true, selectable: true })
            : ui.text(say("noTarget"), { size: 12, color: "status-warning", wrap: true }),
        ]),
        target.needsCreateOk && file ? ui.checkbox({ key: "create-ok", text: say("createOk"), checked: createOk, onChange: (event) => ((createOk = event.checked === true), touch()) }) : null,
        ui.row({ gap: 10, align: "center" }, [
          ui.text(say(onlyChanged ? "allSettings" : "onlyChanged"), { ...WEAK, grow: 1 }),
          ui.switch({ key: "only-changed", mr: -SPACE.switchInset, checked: onlyChanged, label: say("onlyChanged"), onChange: (event) => ((onlyChanged = event.checked === true), touch()) }),
        ]),
        ...overview.warnings.map((warning) => callout(warning.text, "warning")),
        modules.length > 0 ? ui.text(say("modulesTitle"), { size: 11, weight: "semibold", color: "text-weaker" }) : null,
        modules.length > 0 ? moduleGridNode(modules, dirty) : null,
      ]),
    ])
  }

  /** One notice per kind of read-only setting in this scope, in words of the catalogue (the server's English reason is not shown). */
  function scopeNotices(): Node[] {
    const reasons = rows.map((row) => readOnlyOf(row, scope)).filter((access) => access.readOnly && access.reason !== undefined)
    const sensitive = reasons.some((access) => access.reason === "sensitive: global scope only")
    const other = reasons.some((access) => access.reason !== "sensitive: global scope only")
    return [
      ...(other ? [callout(say("scopeReadOnly"), "info")] : []),
      ...(sensitive ? [callout(say("sensitiveGlobal"), "info")] : []),
    ]
  }

  /** The module switches, as the body's grid node (the search shows them alone). */
  function moduleGrid(modules: SettingRow[], dirty: ReadonlySet<string>): (Node | null)[] {
    return modules.length > 0 ? [ui.text(say("modulesTitle"), { size: 11, weight: "semibold", color: "text-weaker" }), moduleGridNode(modules, dirty)] : []
  }

  /** Equal chips in three columns that fill the card's width; a row of fewer chips keeps the same column widths. */
  function moduleGridNode(modules: SettingRow[], dirty: ReadonlySet<string>): Node {
    // The host divides the width into `cols` equal columns with the gap between them; a lone chip in the last row keeps one column and sits on the left.
    return ui.frame({ w: "full", cols: SPACE.chipCols, gap: SPACE.chipGap }, modules.map((row) => moduleChip(row, dirty)))
  }

  /** The Autonomy card: its level, and what each function does with it (docs/AUTONOMY.md), every value in the value column. */
  function autonomySection(row: SettingRow, view: AutonomyView, edited: boolean, searching: boolean): Node {
    const shown = isOpen("autonomy", fold, searching)
    const header = foldHeader({ id: "autonomy", title: say("autonomyTitle"), blurb: say("autonomyIntro"), shown, searching })
    if (!shown) return sectionCard(header, false, [])
    const access = readOnlyOf(row, scope)
    const chosen = picks.has(row.path) ? picks.get(row.path) : row.value
    const options = autonomyOptions(locale())
    const level = access.readOnly
      ? ui.text(options.find((option) => option.value === String(row.value ?? ""))?.label ?? "", { ...WEAK, truncate: true })
      : ui.select({ key: row.path, value: String(chosen ?? ""), label: titleOf(row.path, locale()), options, w: SPACE.controlW, onChange: (event) => pick(row, event.value ? event.value : null) })
    return sectionCard(header, true, [
      bodyOf([
        ui.text(groupBlurb("autonomy", locale()) || say("autonomyIntro"), { ...WEAK, wrap: true }),
      ]),
      settingLine({ key: `autonomy-level`, title: titleOf(row.path, locale()), help: say("autonomyLevels"), meta: row.path, control: level, slot: edited ? undoButton(row) : null, divided: true }),
      access.readOnly && row.sensitive && scope === "project" ? bodyOf([ui.text(say("sensitiveGlobal"), WEAK)]) : null,
      ...autonomyLines(view, locale()).map((line) =>
        settingLine({ key: `autonomy-${line.path}`, title: line.title, help: line.note, meta: line.path, control: ui.text(line.value, { size: 12, mono: true, color: line.on ? undefined : "text-weak", truncate: true, maxW: SPACE.controlW }), divided: true }),
      ),
    ].filter((node): node is Node => node !== null))
  }

  /** One module: its switch, its name and its state (on or off, and whether that is the default). Two lines of the name are allowed. */
  function moduleChip(row: SettingRow, dirty: ReadonlySet<string>): Node {
    const readOnly = readOnlyOf(row, scope).readOnly
    const staged = picks.has(row.path) ? picks.get(row.path) : undefined
    const state = moduleState(row)
    const on = typeof staged === "boolean" ? staged : state.on
    const note = dirty.has(row.path) ? say("edited") : say(on ? (state.isDefault ? "onDefault" : "on") : state.isDefault ? "offDefault" : "off")
    return ui.frame(
      { key: `module-${row.path}`, direction: "row", w: "full", h: SPACE.chipH, gap: 10, px: SPACE.chipPx, py: SPACE.chipPy, align: "center", border: dirty.has(row.path) ? "accent" : "border-weak", borderWidth: 1, radius: 8, help: helpOf(row, locale()) },
      [
        ui.switch({ key: row.path, checked: on, disabled: readOnly, label: titleOf(row.path, locale()), onChange: (event) => pick(row, event.checked === true) }),
        ui.col({ gap: 1, grow: 1, shrink: true }, [
          // Two lines are always reserved for the name, so the state line sits at the same height in every chip of a row.
          ui.frame({ h: SPACE.chipLabelH, direction: "col", justify: "start" }, [ui.text(titleOf(row.path, locale()), { size: 13, weight: "medium", wrap: true, maxLines: 2 })]),
          ui.text(note, { size: 11, color: dirty.has(row.path) ? "accent" : on ? "status-success" : "text-weaker", truncate: true }),
        ]),
      ],
    )
  }

  /** A group's card: its header with the count of changes and of settings, then its description, its keys and its Advanced part, all in the card. */
  function groupSection(group: GroupView, dirty: ReadonlySet<string>, searching: boolean): Node {
    const shown = isOpen(group.id, fold, searching)
    const header = foldHeader({
      id: group.id,
      title: group.title,
      blurb: group.blurb,
      pill: group.changed > 0 ? ui.badge({ text: say(countWord(group.changed, "changedOne", "changedCount"), { n: group.changed }), variant: "accent" }) : null,
      count: String(group.total),
      countHelp: say(countWord(group.total, "keyOne", "keyMany"), { n: group.total }),
      shown,
      searching,
    })
    if (!shown) return sectionCard(header, false, [])
    const blocks: Node[] = [bodyOf([ui.text(group.blurb, { ...WEAK, wrap: true })]), divider()]
    // A group with nothing but Advanced keys shows them at once: a second fold inside would look empty.
    for (const row of group.common) blocks.push(...rowBlock(row, dirty))
    if (group.advanced.length > 0 && group.common.length > 0) {
      const advOpen = isOpen(advancedId(group.id), fold, searching || onlyChanged)
      blocks.push(foldHeader({ id: advancedId(group.id), title: say("advancedPart"), count: String(group.advanced.length), countHelp: say(countWord(group.advanced.length, "keyOne", "keyMany"), { n: group.advanced.length }), shown: advOpen, searching, part: true }))
      if (advOpen) for (const row of group.advanced) blocks.push(...rowBlock(row, dirty))
    } else for (const row of group.advanced) blocks.push(...rowBlock(row, dirty))
    return sectionCard(header, true, blocks)
  }

  /** The one line of a row or an autonomy line: text on the left (title, help, one muted line), the value column on the right. */
  function settingLine(p: { key: string; title: string; help?: string; meta?: string; control: Node; slot?: Node | null; divided?: boolean }): Node {
    const line = ui.row({ key: p.key, w: "full", px: SPACE.inset, py: SPACE.rowPy, gap: SPACE.gap, align: "center" }, [
      ui.col({ gap: 3, grow: 1, shrink: true }, [
        ui.text(p.title, { size: 13, weight: "medium", wrap: true }),
        p.help ? ui.text(p.help, { size: 12, color: "text-weak", wrap: true }) : null,
        p.meta ? ui.text(p.meta, { size: 11, color: "text-weak", mono: true, wrap: true }) : null,
      ]),
      controlColumn(p.control, p.slot ?? null),
    ])
    return p.divided ? ui.col({ w: "full" }, [divider(), line]) : line
  }

  /** The value column: the slot (the edited mark and Undo, or Reset) left of the control, the control at one width at the right edge. */
  function controlColumn(content: Node, slot: Node | null): Node {
    return ui.row({ gap: 8, align: "center", justify: "end" }, [
      slot,
      ui.frame({ w: SPACE.controlW, direction: "row", justify: "end", align: "center" }, [content]),
    ])
  }

  function undoButton(row: SettingRow): Node {
    return ui.button({ text: say("undo"), variant: "ghost", size: "small", onPress: () => undo(row) })
  }

  /** The row's value, in the value column at its right edge: a control when the row can be written, else its value as text. */
  function control(row: SettingRow, shown: FieldKind, base: FieldKind): Node {
    if (shown === "readonly") return readOnlyValue(row, base)
    if (shown === "switch") {
      const staged = picks.has(row.path) ? picks.get(row.path) : undefined
      const checked = typeof staged === "boolean" ? staged : (row.value ?? row.default) === true
      return ui.switch({ key: row.path, checked, label: titleOf(row.path, locale()), onChange: (event) => pick(row, event.checked === true) })
    }
    if (shown === "select") {
      const kindNow = editKindOf(row, scope)
      const options = kindNow.kind === "choice" ? kindNow.options.filter((option) => option.value !== null) : []
      const staged = picks.has(row.path) ? picks.get(row.path) : (row.value ?? row.default)
      return ui.select({
        key: row.path,
        value: String(staged ?? ""),
        label: titleOf(row.path, locale()),
        w: SPACE.controlW,
        // Not written is a choice of its own when it has no default to show.
        options: [...(row.default === null ? [{ value: "", label: say("notSet") }] : []), ...options.map((option) => ({ value: String(option.value), label: optionLabel(option) }))],
        onChange: (event) => pick(row, options.find((option) => String(option.value) === event.value)?.value ?? null),
      })
    }
    if (shown === "number" || shown === "text") return fieldControl(row, shown)
    const open = expanded.has(row.path)
    return ui.col({ w: SPACE.controlW, gap: 4, align: "end" }, [
      ui.text(shown !== "secret" && isEmptyValue(row.value ?? row.default) ? say("empty") : middleCut(valueText(row, locale())), { ...WEAK, mono: shown !== "secret", truncate: true, maxW: SPACE.controlW }),
      toggleLink(row, open ? say("close") : say(shown === "keyed" ? "entries" : shown === "model" || shown === "voice-model" ? "change" : "edit")),
    ])
  }

  /** A read-only value at the right edge of the value column: its text (shortened in the middle when it does not fit), and a View or Hide link under it when it can be viewed and does not fit (or is open). */
  function readOnlyValue(row: SettingRow, base: FieldKind): Node {
    const full = base === "select" ? choiceText(row) : valueText(row, locale())
    const text = base !== "secret" && isEmptyValue(row.value ?? row.default) ? say("empty") : middleCut(full)
    const state = viewState({ viewable: viewable(row, base), long: needsView(full), open: expanded.has(row.path) })
    return ui.col({ w: SPACE.controlW, gap: 4, align: "end" }, [
      ui.text(text, { ...WEAK, mono: base !== "select" && base !== "switch", truncate: true, maxW: SPACE.controlW }),
      state.link ? toggleLink(row, say(state.link)) : null,
    ])
  }

  /** A read-only value can be viewed unless it is a secret (a secret never shows its value). */
  function viewable(row: SettingRow, base: FieldKind): boolean {
    return !row.secret && base !== "keyed" && base !== "secret"
  }

  /** A toggle as plain accent text with no padding, so its right edge is the value's right edge. */
  function toggleLink(row: SettingRow, text: string): Node {
    return linkText(`toggle-${row.path}`, text, () => toggleRow(row))
  }

  /** A link's text, with no padding of its own, so its right edge is the edge of the column it sits in. */
  function linkText(key: string, text: string, onPress: () => void): Node {
    return ui.frame({ key, direction: "row", px: 0, py: 2, radius: 4, focusable: true, role: "button", label: text, hover: "surface-hover", onPress }, [ui.text(text, { size: 12, color: "accent" })])
  }

  /** A choice's label in a read-only value: the label its select option shows when the row is editable (both use optionLabel). */
  function choiceText(row: SettingRow): string {
    const kindNow = editKindOf({ ...row, readOnly: false }, "global")
    const option = kindNow.kind === "choice" ? kindNow.options.find((item) => String(item.value) === String(row.value ?? row.default)) : undefined
    return option ? optionLabel(option) : valueText(row, locale())
  }

  /** The label of a choice: on or off for a switch-like choice, else the option's own title. */
  function optionLabel(option: { readonly title: string; readonly value: unknown }): string {
    return typeof option.value === "boolean" ? say(option.value ? "on" : "off") : option.title
  }

  /** A short value typed in place: a number with its unit, or a line of text. Its limits are in the row's muted line. */
  function fieldControl(row: SettingRow, kind: "number" | "text"): Node {
    const editor = editorOf(row)
    const problem = stagedNow().invalid.get(row.path)
    const unit = kind === "number" ? unitText(row.path, locale()) : ""
    const field = ui.field({
      key: `field-${row.path}`,
      editor,
      size: "small",
      w: kind === "number" ? SPACE.numberW : SPACE.controlW,
      mono: kind === "number" || /(path|dir|file|url|package|root|repo|branch)/i.test(row.path),
      placeholder: hint(row),
      invalid: problem !== undefined,
      label: titleOf(row.path, locale()),
    })
    const line = ui.row({ gap: 8, align: "center", justify: "end" }, [field, unit ? ui.text(unit, { ...WEAK, w: SPACE.unitW }) : null])
    return problem ? ui.col({ gap: 4, align: "end" }, [line, ui.text(problem, { size: 11, color: "status-danger" })]) : line
  }

  /**
   * The muted line of a row, in one fixed order: the key, the source, a change from the default, the restart mark, retired,
   * the old name, read-only, and the limits of a number.
   */
  function metaOf(row: SettingRow): string {
    const access = readOnlyOf(row, scope)
    const meta = [row.path, badgeText(row.origin, locale())]
    if (!row.secret && !access.readOnly && isChanged(row)) meta.push(say("default", { v: valueText({ ...row, value: row.default }, locale()) }))
    if (row.requiresRestart) meta.push(say("restart"))
    if (isRetired(row.path)) meta.push(say("retired"))
    const old = oldNote(row.path, locale())
    if (old) meta.push(old)
    if (readOnlyBadge(access.readOnly, everyRowReadOnly)) meta.push(say("readOnly"))
    if (row.type === "number") {
      const limits = limitsText(row, locale())
      if (limits) meta.push(limits)
    }
    return meta.join(" · ")
  }

  /** What the slot holds: the edited mark with Undo when the row is staged, else Reset when a file holds a value other than the default. */
  function slotOf(row: SettingRow, shown: FieldKind, edited: boolean): Node | null {
    if (edited) {
      return ui.row({ gap: 4, align: "center" }, [ui.text("•", { size: 14, color: "accent" }), undoButton(row)])
    }
    if (shown === "readonly" || !isChanged(row) || !isWritten(row)) return null
    return ui.button({ text: say("reset"), variant: "ghost", size: "small", onPress: () => (shown === "switch" || shown === "select" ? pick(row, null) : resetField(row, true)) })
  }

  /** A row: its hairline, its line, and below it, when open, its edit or view area. */
  function rowBlock(row: SettingRow, dirty: ReadonlySet<string>): Node[] {
    const shown = fieldKindOf(row, scope)
    const base = fieldKindOf({ ...row, readOnly: false }, "global")
    const edited = dirty.has(row.path)
    const out: Node[] = [
      settingLine({ key: `row-${row.path}`, title: titleOf(row.path, locale()), help: helpOf(row, locale()), meta: metaOf(row), control: control(row, shown, base), slot: slotOf(row, shown, edited), divided: true }),
    ]
    const openable = shown === "readonly" ? viewState({ viewable: viewable(row, base), long: false, open: expanded.has(row.path) }).area : EDIT_KINDS.has(shown)
    if (expanded.has(row.path) && openable) out.push(editArea(row, shown))
    return out
  }

  /** The area under a row: the formatted value of a read-only row, or an editor (a model picker, a multi-line field, JSON, the entries of a keyed secret). */
  function editArea(row: SettingRow, kind: FieldKind): Node {
    const inner: Node[] = []
    if (kind === "readonly") {
      inner.push(...viewLines(wholeText(row.value ?? row.default)).map((line) => ui.text(line, { mono: true, size: 12, wrap: true, selectable: true })))
    } else if (kind === "keyed") {
      inner.push(...keyedArea(row))
    } else {
      const editor = editorOf(row)
      const problem = stagedNow().invalid.get(row.path)
      if (kind === "model") inner.push(...pickerNodes(row, chatModels(), say("typeModel")))
      if (kind === "voice-model") {
        const list = Array.isArray(voiceModels) ? voiceModels : undefined
        inner.push(...pickerNodes(row, (list ?? []).map((ref) => ({ value: ref, label: ref })), say("typeVoiceModel"), voiceModels === "loading"))
      }
      if (kind === "json") inner.push(ui.text(say("jsonHint"), WEAK))
      if (kind === "secret") inner.push(ui.text(say("secretHelp"), WEAK))
      const multiline = kind === "long" || kind === "json" || kind === "list"
      inner.push(
        ui.field({
          key: `edit-${row.path}`,
          w: "full",
          editor,
          multiline,
          mono: kind === "json" || kind === "list" || kind === "secret",
          secure: false,
          lineNumbers: kind === "json",
          placeholder: hint(row),
          invalid: problem !== undefined,
          label: titleOf(row.path, locale()),
        }),
      )
      if (problem) inner.push(ui.text(problem, { size: 12, color: "status-danger" }))
      else if (kind === "json" && editor.Text().trim() !== "") inner.push(ui.text(say("jsonOk"), { size: 12, color: "status-success" }))
    }
    return ui.col({ key: `area-${row.path}`, w: "full", px: SPACE.inset, pb: SPACE.rowPy, gap: 8 }, inner)
  }

  /** The chat models OpenCode lists, as `providerID/modelID` with the model's own name. */
  function pickerNodes(row: SettingRow, models: { value: string; label: string }[], typeHint: string, loading = false): Node[] {
    const nodes: Node[] = []
    if (loading) nodes.push(ui.row({ gap: 8, align: "center" }, [ui.loader({}), ui.text(say("modelsLoading"), WEAK)]))
    else if (models.length === 0) nodes.push(ui.text(say("modelsNone"), WEAK))
    else {
      nodes.push(
        ui.select({
          key: `pick-${row.path}`,
          value: "",
          placeholder: say("pickModel"),
          options: models.map((model) => ({ value: model.value, label: model.label })),
          onChange: (event) => {
            const value = event.value
            if (typeof value === "string" && value !== "") (editorOf(row).SetText(value), touch())
          },
        }),
      )
    }
    nodes.push(ui.text(typeHint, WEAK))
    return nodes
  }

  /** The entries of a keyed secret: each one's reference (never a value), staged changes, and a form to add or edit one. */
  function keyedArea(row: SettingRow): Node[] {
    const out: Node[] = [ui.text(say("refHelp"), WEAK)]
    const mine = [...entries.values()].filter((entry) => entry.path === row.path)
    for (const entry of secretEntries(row.value)) {
      const stagedEntry = mine.find((item) => item.key.join("\0") === entry.key.join("\0"))
      out.push(
        ui.row({ gap: 8, align: "center" }, [
          ui.text(entry.label, { mono: true, size: 12, grow: 1, truncate: true }),
          ui.text(stagedEntry ? (stagedEntry.value === null ? say("remove") : say("edited")) : entry.kind === "literal" ? "literal: replace it" : (entry.reference ?? "reference"), { size: 12, color: stagedEntry ? "accent" : "text-weak", truncate: true, maxW: 220 }),
          ui.button({ text: say("edit"), variant: "ghost", size: "small", onPress: () => beginEntry(row, entry.key, entry.reference ?? "") }),
          ui.button({ text: say("remove"), variant: "ghost", size: "small", onPress: () => stageEntry(row, entry.key, null) }),
        ]),
      )
    }
    for (const item of mine.filter((item) => !secretEntries(row.value).some((entry) => entry.key.join("\0") === item.key.join("\0")))) {
      out.push(ui.text(`${item.key.join(" · ")}: ${item.value ?? say("remove")} (${say("edited")})`, { mono: true, size: 12, color: "accent" }))
    }
    if (entryEdit?.path === row.path) {
      out.push(
        ui.col({ gap: 6 }, [
          entryEdit.key ? ui.text(entryEdit.key.join(" · "), { mono: true, size: 12, weight: "semibold" }) : ui.field({ key: "entry-name", editor: nameEditor, size: "small", placeholder: say("namePlaceholder"), label: say("name") }),
          ui.field({ key: "entry-ref", editor: entryEditor, size: "small", secure: true, mono: true, placeholder: hint(row), label: say("reference") }),
          ui.row({ gap: 8, justify: "end" }, [
            ui.button({ text: say("cancel"), variant: "ghost", size: "small", onPress: () => ((entryEdit = undefined), touch()) }),
            ui.button({ text: say("edit"), variant: "submit", size: "small", onPress: () => saveEntry(row) }),
          ]),
        ]),
      )
    } else {
      out.push(ui.row({ gap: 8 }, [ui.button({ text: say("add"), variant: "ghost", size: "small", onPress: () => beginEntry(row, undefined, "") })]))
    }
    return out
  }

  function beginEntry(row: SettingRow, key: string[] | undefined, reference: string): void {
    entryEdit = { path: row.path, ...(key ? { key } : {}) }
    entryEditor.SetText(reference)
    nameEditor.SetText("")
    touch()
  }

  function stageEntry(row: SettingRow, key: readonly string[], value: string | null): void {
    entries.set(`${row.path}\0${key.join("\0")}`, { path: row.path, key: [...key], value })
    entryEdit = undefined
    touch()
  }

  function saveEntry(row: SettingRow): void {
    const key = entryEdit?.key ?? [nameEditor.Text()]
    const draft = keyedChangeFor(row.path, key, entryEditor.Text(), locale())
    if (!draft.ok) return fail(draft.message)
    stageEntry(row, draft.change.key ?? key, (draft.change.value as string | null) ?? null)
  }

  function applyBar(count: number, invalid: number, compact = false): Node {
    return ui.frame(
      { key: compact ? "apply-bar-end" : "apply-bar", direction: "col", w: "full", px: SPACE.inset, py: SPACE.rowPy, gap: 8, fill: "accent-subtle", border: "accent", borderWidth: 1, radius: SPACE.radius },
      [
        ui.row({ gap: 10, align: "center", wrap: true }, [
          ui.text(say(count === 1 ? "ready1" : "readyN", { n: count }), { size: 14, weight: "semibold", grow: 1 }),
          ui.button({ text: say("discard"), variant: "ghost", size: "small", onPress: () => (clearStaged(), touch()) }),
          ui.button({ key: compact ? "apply-end" : "apply", text: busy ? say("applying") : say("apply"), variant: "submit", size: "small", disabled: busy || invalid > 0, onPress: () => void apply() }),
        ]),
        invalid > 0 ? ui.text(say("invalidRows", { n: invalid }), { size: 12, color: "status-danger" }) : ui.text(say("applyNote"), WEAK),
      ],
    )
  }

  function reviewCard(current: Review): Node {
    return ui.frame({ direction: "col", w: "full", px: SPACE.inset, py: SPACE.bodyPy, gap: SPACE.gap, fill: "surface-1", border: "border-weak", borderWidth: 1, radius: SPACE.radius }, [
      ui.text(say("confirmTitle"), { weight: "semibold" }),
      ...current.lines.map((line) => ui.text(line, { mono: true, size: 12, wrap: true })),
      ui.text(say("confirmNote"), WEAK),
      ui.row({ gap: 8, justify: "end" }, [
        ui.button({ text: say("cancel"), variant: "ghost", size: "small", onPress: () => void cancelReview() }),
        ui.button({ text: say("confirm"), variant: "submit", size: "small", onPress: () => void confirmReview() }),
      ]),
    ])
  }

  // --- Start -------------------------------------------------------------------------------------------------------

  // The page is there at once; its search entries and rows arrive when the server answers (and again on reconnect).
  publish()
  void loadSchema()
  void load()
  Server.Connected.Connect((up) => {
    if (!up) return
    void loadSchema()
    void load()
  })
  onLanguage(App, () => {
    publish()
    touch()
  })
}
