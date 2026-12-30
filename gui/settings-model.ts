/**
 * View-model of the apex settings, shared by the Desktop page (gui/settings.ts) and the TUI page (client/tui-settings.tsx).
 * Pure: no DOM, no Solid, no RPC; its only imports are the layout and text tables next to it. It turns the rows of `settings.get` / `settings.schema` (docs/SETTINGS.md)
 * into groups, search entries, badges, read-only states, drafts, the TUI list and the pending/confirm state machine.
 * The pages hold the nonce only in their confirm flow, never in this state. Tests: test/settings-page-model.test.ts,
 * test/wb-settings-tui.test.ts.
 *
 * Desktop loads gui/ raw, so this file cannot import from core/ or client/ (the tables in settings-layout.ts and settings-text.ts import nothing). The reference forms below are a copy of
 * core/settings-reference.ts; test/wb-settings-tui.test.ts checks that both agree.
 */

import { COMMON, CHAT_MODEL_KEYS, GROUPS, JSON_KEYS, LONG_TEXT_KEYS, MODULE_DEFAULT_ON, OLD_KEYS, RETIRED, UNION_CHOICES, VOICE_MODEL_KEYS, isRetired, placeOf, unitOf, type GroupId } from "./settings-layout"
import { groupBlurb, groupTitle, helpOf, localeOf, titleOf, word, type Locale, type Word } from "./settings-text"

/** `personal`: your own file for this project (2.4.15): sensitive keys can be written there. */
export type SettingsScope = "global" | "project" | "personal"

const REFERENCE_NAME = "[A-Za-z_][A-Za-z0-9_]*"

/** Reference forms (copy of core/settings-reference.ts). */
const REFERENCE_FORMS: readonly RegExp[] = [
  new RegExp(`^env:${REFERENCE_NAME}$`),
  new RegExp(`^\\{env:${REFERENCE_NAME}\\}$`),
  new RegExp(`^\\$\\{${REFERENCE_NAME}\\}$`),
  /^file:\S.*$/,
  /^\{file:[^{}]+\}$/,
]

const REFERENCE_SCHEME = /^(Bearer|Basic|Token) /

/** True for a reference, optionally after an auth scheme (`Bearer ${TOKEN}`, `Basic {env:PASS}`). */
export function isReferenceText(value: string): boolean {
  const bare = value.replace(REFERENCE_SCHEME, "")
  return REFERENCE_FORMS.some((form) => form.test(bare))
}

/** Structural copy of the fields the page reads from settings.schema and settings.get (core/settings*.ts). */
export interface SettingRow {
  readonly path: string
  readonly section: string
  readonly type: "boolean" | "number" | "string" | "enum" | "array" | "record" | "union"
  readonly values?: readonly string[]
  readonly min?: number
  readonly max?: number
  readonly default: unknown
  readonly sensitive: boolean
  readonly secret: boolean
  readonly requiresRestart: boolean
  readonly description: string
  readonly value?: unknown
  readonly origin?: string
  readonly file?: string
  readonly overriddenBy?: string
  readonly readOnly?: boolean
  readonly readOnlyReason?: string
  readonly ignoredFrom?: readonly string[]
  /** The value is a URL whose query string was removed by the backend. */
  readonly queryStripped?: boolean
}

export { GROUPS, COMMON, OLD_KEYS, RETIRED, MODULE_DEFAULT_ON, CHAT_MODEL_KEYS, VOICE_MODEL_KEYS, LONG_TEXT_KEYS, JSON_KEYS, UNION_CHOICES, isRetired, placeOf, unitOf, type GroupId }
export { groupBlurb, groupTitle, helpOf, localeOf, titleOf, word, type Locale, type Word }

/** The page section a setting belongs to (settings-layout.ts). A key no rule names lands in "advanced": a test asserts none does. */
export function groupOf(row: Pick<SettingRow, "path">): GroupId {
  return placeOf(row.path) ?? "advanced"
}

/** True when the key is shown before the group's "Advanced" part. */
export const isCommon = (row: Pick<SettingRow, "path">): boolean => COMMON.has(row.path) || groupOf(row) === "overview"

/** Rows grouped by section, in GROUPS order. Empty groups are left out. Every row appears exactly once. */
export function groupSettings<T extends Pick<SettingRow, "path">>(rows: readonly T[]): { id: GroupId; title: string; rows: T[] }[] {
  return GROUPS.map((group) => ({ id: group.id, title: group.title, rows: rows.filter((row) => groupOf(row) === group.id) })).filter(
    (group) => group.rows.length > 0,
  )
}

/** True when a row's value differs from its default. A secret counts when it holds a reference or a literal. */
export function isChanged(row: Pick<SettingRow, "value" | "default" | "secret"> & { readonly origin?: string }): boolean {
  // Filled in by the general `autonomy`: the person did not change this key.
  if (row.origin === "autonomy") return false
  if (row.secret) return secretSummary(row.value) !== "not set"
  return !sameJson(row.value ?? null, row.default ?? null)
}

function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b)
}

/** True when some file holds the key: not its default and not filled in by `autonomy`. */
export function isWritten(row: Pick<SettingRow, "origin">): boolean {
  return row.origin !== undefined && row.origin !== "default" && row.origin !== "autonomy"
}

/** What a module switch shows: its effective state and whether that is the default (the key is not set). */
export function moduleState(row: Pick<SettingRow, "path" | "value">): { on: boolean; isDefault: boolean } {
  const set = typeof row.value === "boolean"
  return { on: set ? row.value === true : MODULE_DEFAULT_ON.has(row.path.slice("modules.".length)), isDefault: !set }
}

export interface GroupView {
  readonly id: GroupId
  readonly title: string
  readonly blurb: string
  /** Keys shown first. */
  readonly common: SettingRow[]
  /** The keys behind "Advanced": the rest, then old names, then retired ones. */
  readonly advanced: SettingRow[]
  /** Keys of the group before the filter, and how many of them differ from the default. */
  readonly total: number
  readonly changed: number
}

/**
 * The page's groups in order, each with its common and advanced keys after the filter (a query over title, help, key and
 * group; "only changed"). Groups left with no key are dropped. Every key of `rows` is in exactly one group.
 */
export function groupViews(rows: readonly SettingRow[], options: { query?: string; matchOf?: (row: SettingRow) => boolean; onlyChanged?: boolean; locale?: Locale } = {}): GroupView[] {
  const locale = options.locale ?? "en"
  // One pass: Desktop runs this in an interpreter with a 250 ms budget per draw, so each key's group and "changed" state are
  // worked out once (a loop per group over all keys took the page down with the full schema open).
  const changedOf = new Map<SettingRow, boolean>()
  const isChangedRow = (row: SettingRow): boolean => {
    let value = changedOf.get(row)
    if (value === undefined) {
      value = isChanged(row)
      changedOf.set(row, value)
    }
    return value
  }
  // The page passes `matchOf` (its prepared index) so a draw does not rebuild every key's search text.
  const matched = options.matchOf ? rows.filter(options.matchOf) : filterRows(rows, options.query ?? "", locale)
  const shown = new Set(matched.filter((row) => !options.onlyChanged || isChangedRow(row)))
  const buckets = new Map<GroupId, { total: number; changed: number; mine: SettingRow[] }>()
  for (const row of rows) {
    const id = groupOf(row)
    let bucket = buckets.get(id)
    if (!bucket) {
      bucket = { total: 0, changed: 0, mine: [] }
      buckets.set(id, bucket)
    }
    bucket.total += 1
    if (isChangedRow(row)) bucket.changed += 1
    if (shown.has(row)) bucket.mine.push(row)
  }
  return GROUPS.flatMap((group) => {
    const bucket = buckets.get(group.id)
    if (!bucket || bucket.mine.length === 0) return []
    const mine = bucket.mine
    const common = mine.filter(isCommon)
    const rest = mine.filter((row) => !isCommon(row))
    return [
      {
        id: group.id,
        title: groupTitle(group.id, locale),
        blurb: groupBlurb(group.id, locale),
        common,
        advanced: [...rest.filter((row) => !isRetired(row.path) && !(row.path in OLD_KEYS)), ...rest.filter((row) => row.path in OLD_KEYS), ...rest.filter((row) => isRetired(row.path))],
        total: bucket.total,
        changed: bucket.changed,
      },
    ]
  })
}

export interface SearchEntry {
  readonly id: string
  readonly title: string
  readonly description?: string
  readonly keywords?: string
}

/** One search entry per row; its id is the row's path, which the row uses as its SettingsRow id. Titles and help are in the locale; the key and the English title stay searchable. */
export function searchEntries(rows: readonly SettingRow[], locale: Locale = "en"): SearchEntry[] {
  return rows.map((row) => {
    const help = helpOf(row, locale)
    return {
      id: row.path,
      title: titleOf(row.path, locale),
      ...(help ? { description: help } : {}),
      keywords: [row.path, titleOf(row.path, "en"), groupTitle(groupOf(row), locale), row.section, row.type, "apex"].join(" "),
    }
  })
}

export type BadgeTone = "default" | "global" | "project" | "file" | "managed" | "deprecated"

export interface Badge {
  readonly label: string
  readonly tone: BadgeTone
}

const BADGES: Record<string, Badge> = {
  default: { label: "default", tone: "default" },
  autonomy: { label: "autonomy", tone: "default" },
  "opencode.json (global)": { label: "global", tone: "global" },
  "project opencode.json": { label: "project", tone: "project" },
  "repository .opencode/apex.jsonc": { label: "repository", tone: "project" },
  "personal project file": { label: "personal", tone: "global" },
  OPENCODE_CONFIG: { label: "OPENCODE_CONFIG", tone: "file" },
  OPENCODE_CONFIG_CONTENT: { label: "inline", tone: "file" },
  "managed config": { label: "managed", tone: "managed" },
  "opencode-apex.jsonc (deprecated)": { label: "deprecated opencode-apex.jsonc", tone: "deprecated" },
}

/** Origin badge text for a value. Unknown origins are shown as they are. */
export function badgeFor(origin: string | undefined): Badge {
  const key = origin ?? "default"
  return BADGES[key] ?? { label: key, tone: "file" }
}

/** `overridden by <file> (deprecated)` when a deprecated file wins over another source of this key. */
export function overrideNote(row: Pick<SettingRow, "overriddenBy">, locale: Locale = "en"): string | undefined {
  return row.overriddenBy ? word(locale, "overriddenBy", { file: row.overriddenBy }) : undefined
}

/** Which scope the "move to opencode.json" action migrates: the project file or the global one. */
export function migrateScopeFor(row: Pick<SettingRow, "overriddenBy">, deprecated: DeprecatedFiles): SettingsScope {
  return row.overriddenBy !== undefined && row.overriddenBy === deprecated.local ? "project" : "global"
}

export interface DeprecatedFiles {
  readonly global: string | null
  readonly local: string | null
}

/** Read-only if the backend says so, or if a sensitive key is shown in project scope. */
export function readOnlyOf(row: Pick<SettingRow, "readOnly" | "readOnlyReason" | "sensitive">, scope: SettingsScope): { readOnly: boolean; reason?: string } {
  if (row.readOnly) return { readOnly: true, ...(row.readOnlyReason ? { reason: row.readOnlyReason } : {}) }
  if (scope === "project" && row.sensitive) return { readOnly: true, reason: "sensitive: global scope only" }
  return { readOnly: false }
}

export type ControlKind = "switch" | "select" | "text" | "list" | "reference"

export function controlOf(row: Pick<SettingRow, "type" | "secret">): ControlKind {
  if (row.secret) return "reference"
  if (row.type === "boolean") return "switch"
  if (row.type === "enum") return "select"
  if (row.type === "number" || row.type === "string") return "text"
  return "list"
}

/** Text shown in a row's input. A secret key never shows its value: its input starts empty. */
export function draftOf(row: Pick<SettingRow, "value" | "default" | "secret">): string {
  if (row.secret) return ""
  const value = row.value ?? row.default
  if (value === null || value === undefined) return ""
  if (Array.isArray(value) && value.every((item) => typeof item === "string")) return value.join(", ")
  if (typeof value === "object") return JSON.stringify(value)
  return String(value)
}

export type ReferenceCheck = { kind: "clear" } | { kind: "reference" } | { kind: "invalid"; message: string }

/**
 * Secret keys take references only: env:NAME, {env:NAME}, ${NAME}, file:PATH, {file:PATH}, optionally after an
 * auth scheme (`Bearer `, `Basic `, `Token `). Empty clears the key. Anything else is a literal and is refused here
 * too. The pattern is the backend's own (core/settings-reference.ts, copied above).
 */
export function classifyReference(text: string, locale: Locale = "en"): ReferenceCheck {
  const trimmed = text.trim()
  if (trimmed === "") return { kind: "clear" }
  if (isReferenceText(trimmed)) return { kind: "reference" }
  return {
    kind: "invalid",
    message: word(locale, "errReference"),
  }
}

export type Parsed = { ok: true; value: unknown } | { ok: false; message: string }

const fail = (message: string): Parsed => ({ ok: false, message })
const ok = (value: unknown): Parsed => ({ ok: true, value })

/** Turns the text of a row's input into the value settings.set takes. Empty means reset to the default (null). */
export function parseDraft(row: Pick<SettingRow, "type" | "values" | "min" | "max" | "secret">, text: string, locale: Locale = "en"): Parsed {
  const trimmed = text.trim()
  if (row.secret) {
    const check = classifyReference(trimmed, locale)
    if (check.kind === "invalid") return fail(check.message)
    return ok(check.kind === "clear" ? null : trimmed)
  }
  if (trimmed === "") return ok(null)
  switch (row.type) {
    case "number": {
      const n = Number(trimmed)
      if (!Number.isFinite(n)) return fail(word(locale, "errNumber"))
      if (row.min !== undefined && n < row.min) return fail(word(locale, "errMin", { v: row.min }))
      if (row.max !== undefined && n > row.max) return fail(word(locale, "errMax", { v: row.max }))
      return ok(n)
    }
    case "enum":
      return row.values?.includes(trimmed) ? ok(trimmed) : fail(word(locale, "errOneOf", { list: (row.values ?? []).join(", ") }))
    case "string":
      return ok(trimmed)
    case "array": {
      if (trimmed.startsWith("[") || trimmed.startsWith("{")) return parseJson(trimmed, "wantArray", Array.isArray, locale)
      return ok(trimmed.split(",").map((item) => item.trim()).filter((item) => item !== ""))
    }
    case "record":
      return parseJson(trimmed, "wantObject", (value) => typeof value === "object" && value !== null && !Array.isArray(value), locale)
    case "union":
      return trimmed.startsWith("[") || trimmed.startsWith("{") ? parseJson(trimmed, "wantJson", () => true, locale) : ok(trimmed)
    default:
      return fail(word(locale, "errBoolean"))
  }
}

function parseJson(text: string, want: "wantArray" | "wantObject" | "wantJson", accept: (value: unknown) => boolean, locale: Locale): Parsed {
  try {
    const value: unknown = JSON.parse(text)
    return accept(value) ? ok(value) : fail(word(locale, "errJson", { want: word(locale, want) }))
  } catch {
    return fail(word(locale, "errJson", { want: word(locale, want) }))
  }
}

/** Short text for a secret key's summary, as settings.get returns it. Never a value. */
export function secretSummary(value: unknown, locale: Locale = "en"): string {
  if (!value || typeof value !== "object") return word(locale, "notSet")
  const summary = value as {
    kind?: string
    reference?: string
    entries?: { path: string; kind: string; reference?: string }[]
  }
  if (Array.isArray(summary.entries)) {
    if (summary.entries.length === 0) return word(locale, "notSet")
    return summary.entries
      .map((entry) => `${entry.path}: ${entry.kind === "literal" ? word(locale, "secretLiteralEntry") : (entry.reference ?? entry.kind)}`)
      .join("; ")
  }
  if (summary.kind === "literal") return word(locale, "secretLiteral")
  if (summary.kind === "reference") return word(locale, "secretReference", { ref: summary.reference ?? "" })
  return word(locale, "notSet")
}

export interface SecretEntry {
  /** Key names below the setting, as settings.set takes them (`["Authorization"]`, `["srv", "headers", "X-Key"]`). */
  readonly key: string[]
  readonly label: string
  readonly kind: "reference" | "literal"
  readonly reference?: string
}

/** The editable secret values of an object secret key (headers, environment, MCP servers), from its summary. Never a value. */
export function secretEntries(value: unknown): SecretEntry[] {
  if (!value || typeof value !== "object") return []
  const entries = (value as { entries?: unknown }).entries
  if (!Array.isArray(entries)) return []
  return entries
    .filter((entry): entry is { path: string; key?: unknown; kind: string; reference?: string } => typeof entry === "object" && entry !== null && typeof (entry as { path?: unknown }).path === "string")
    .map((entry) => ({
      key: Array.isArray(entry.key) ? entry.key.map(String) : entry.path.split("."),
      label: entry.path,
      kind: entry.kind === "literal" ? ("literal" as const) : ("reference" as const),
      ...(typeof entry.reference === "string" ? { reference: entry.reference } : {}),
    }))
}

/** True when the secret key holds several values the page edits one by one (an object summary). */
export function isKeyedSecret(row: Pick<SettingRow, "secret" | "type">): boolean {
  return row.secret && row.type === "record"
}

/** A `settings.set` change for one value of a keyed secret: a reference, or null to remove it. Null when the text is not a reference. */
export function entryChange(path: string, key: readonly string[], text: string): { path: string; key: string[]; value: string | null } | undefined {
  const check = classifyReference(text)
  if (check.kind === "invalid") return undefined
  return { path, key: [...key], value: check.kind === "clear" ? null : text.trim() }
}

/** Text for the result of settings.set / confirm / migrate: where the change takes effect. */
export function appliesNote(applies: string | undefined, locale: Locale = "en"): string {
  if (applies === "reload") return word(locale, "noteReload")
  if (applies === "command") return word(locale, "noteCommand")
  if (applies === "restart") return word(locale, "noteRestart")
  return ""
}

/**
 * The Desktop client throws `{ type, message }` for a failed RPC. An RPC the plugin did not register answers
 * `rpc.unavailable` (opencode core/src/rpc.ts:110-112, `Rpc.call`), an unknown method `rpc.method_not_found`
 * (rpc.ts:113-114); the server maps both to an RpcError (HTTP 400, server/src/handlers/rpc.ts) and the client
 * throws `{ type, message }` (client/src/promise/rpc.ts:115-118). The apex-ui RPC is registered only with `modules.ui`.
 */
export const RPC_UNAVAILABLE_TYPES: readonly string[] = ["rpc.unavailable", "rpc.method_not_found"]

/** True when a reply from the page's RPC caller says the apex-ui RPC is not registered. */
export function isRpcUnavailable(reply: unknown): boolean {
  if (!reply || typeof reply !== "object") return false
  const code = (reply as { code?: unknown }).code
  return typeof code === "string" && RPC_UNAVAILABLE_TYPES.includes(code)
}

/** The one notice the page shows instead of failing on every row when the RPC is not registered. */
export const MODULE_UI_NOTICE =
  "The apex settings need the ui module. Turn it on by setting modules.ui to true in the apex options of opencode.json and save it: OpenCode reloads by itself (or run opencode reload)."

/** Row-level error from an RPC reply, or undefined when the reply is not an error. */
export function errorOf(reply: unknown): { message: string; code: string; conflict: boolean } | undefined {
  if (!reply || typeof reply !== "object") return undefined
  const value = reply as { error?: unknown; code?: unknown }
  if (typeof value.error !== "string") return undefined
  const code = typeof value.code === "string" ? value.code : "error"
  return { message: value.error, code, conflict: code === "conflict" }
}

export interface PendingChange {
  readonly path: string
  readonly from: unknown
  readonly to: unknown
  readonly sensitive: boolean
  readonly applies: string
}

export interface PendingReview {
  readonly pendingID: string
  readonly expiresAt: number
  readonly changes: PendingChange[]
}

/**
 * Reads the pending part of a settings.set / settings.migrate reply. The nonce is not part of the result: the page
 * reads it from the same reply and hands it only to its confirm dialog.
 */
export function pendingOf(reply: unknown): PendingReview | undefined {
  if (!reply || typeof reply !== "object") return undefined
  const pending = (reply as { pending?: unknown }).pending
  if (!pending || typeof pending !== "object") return undefined
  const value = pending as { pendingID?: unknown; expiresAt?: unknown; changes?: unknown }
  if (typeof value.pendingID !== "string" || typeof value.expiresAt !== "number") return undefined
  const changes = Array.isArray(value.changes) ? (value.changes as PendingChange[]) : []
  return { pendingID: value.pendingID, expiresAt: value.expiresAt, changes }
}

/** One line per change for the confirm dialog. Secret keys already carry summaries, never literals. */
export function diffLines(changes: readonly PendingChange[]): string[] {
  const show = (value: unknown) => (value === undefined || value === null ? "default" : typeof value === "object" ? JSON.stringify(value) : String(value))
  return changes.map((change) => `${change.path}: ${show(change.from)} → ${show(change.to)}`)
}

export type PendingPhase = "idle" | "review" | "confirming" | "accepted" | "cancelled" | "failed"

export interface PendingState {
  readonly phase: PendingPhase
  readonly pendingID?: string
  readonly expiresAt?: number
  readonly code?: string
}

/**
 * Failures after which the backend still holds the pending change (it plans the write before it consumes the
 * change), so Confirm can be pressed again. Anything else (unknown, expired, nonce) is final: change the value again.
 * `create-entry` is final too: the pending change keeps the `createEntry` it was made with, so the person turns the
 * toggle on and saves again.
 */
const RETRYABLE_CODES = new Set(["conflict", "locked", "verify", "unparsable", "no-entry", "error", "rpc", "location"])

export function isRetryable(code: string): boolean {
  return RETRYABLE_CODES.has(code)
}

export type PendingEvent =
  | { type: "pending"; pendingID: string; expiresAt: number }
  | { type: "confirm" }
  | { type: "confirmed" }
  | { type: "cancel" }
  | { type: "failed"; code: string }
  | { type: "dismiss" }

export const IDLE: PendingState = { phase: "idle" }

/**
 * Pending/confirm state machine. idle → review (pending from set or migrate) → confirming (confirm pressed) →
 * accepted; review → cancelled (settings.cancel); review or confirming → failed (expired, nonce, unknown), or back to
 * review when the failure is retryable (conflict, locked, a transport error: the backend kept the change).
 * A pending reply never moves a confirming change.
 */
export function reducePending(state: PendingState, event: PendingEvent): PendingState {
  switch (event.type) {
    case "pending":
      return state.phase === "confirming" ? state : { phase: "review", pendingID: event.pendingID, expiresAt: event.expiresAt }
    case "confirm":
      return state.phase === "review" ? { ...state, phase: "confirming" } : state
    case "confirmed":
      return state.phase === "confirming" ? { phase: "accepted", pendingID: state.pendingID } : state
    case "cancel":
      return state.phase === "review" ? { phase: "cancelled", pendingID: state.pendingID } : state
    case "failed":
      if (state.phase !== "review" && state.phase !== "confirming") return state
      // A retryable failure goes back to review with the same pending change; a final one stays failed.
      return isRetryable(event.code)
        ? { phase: "review", pendingID: state.pendingID, expiresAt: state.expiresAt, code: event.code }
        : { phase: "failed", code: event.code }
    case "dismiss":
      return IDLE
  }
}

/** Confirm is offered only while the review is open and before its expiry (settings.confirm refuses it after). */
export function canConfirm(state: PendingState, now: number): boolean {
  return state.phase === "review" && state.expiresAt !== undefined && now < state.expiresAt
}

/** The one-time banner: shown while any deprecated opencode-apex.jsonc exists and it was not dismissed. */
export function migrateBannerVisible(deprecated: DeprecatedFiles | undefined, dismissed: boolean): boolean {
  return !dismissed && deprecated !== undefined && (deprecated.global !== null || deprecated.local !== null)
}

export interface CredRow {
  readonly name: string
  readonly kind?: string
  readonly username?: string
  readonly host?: string
  readonly url?: string
  readonly hasPassword: boolean
}

/** Credential list rows from cred.list. Only metadata is copied: a value, password or query can never reach the page. */
export function credRows(list: readonly unknown[]): CredRow[] {
  return list
    .filter((item): item is Record<string, unknown> => typeof item === "object" && item !== null)
    .map((item) => ({
      name: String(item.name ?? ""),
      ...(typeof item.kind === "string" ? { kind: item.kind } : {}),
      ...(typeof item.username === "string" ? { username: item.username } : {}),
      ...(typeof item.host === "string" ? { host: item.host } : {}),
      ...(typeof item.url === "string" ? { url: item.url } : {}),
      hasPassword: item.hasPassword === true,
    }))
    .filter((row) => row.name !== "")
}

export interface CallbackRow {
  readonly id: string
  readonly name: string
  readonly verify?: string
  readonly url?: string
  readonly pending: number
  readonly createdAt?: number
}

/** Callback rows from callbacks.list. No secret field is copied. */
export function callbackRows(list: readonly unknown[]): CallbackRow[] {
  return list
    .filter((item): item is Record<string, unknown> => typeof item === "object" && item !== null)
    .map((item) => ({
      id: String(item.id ?? ""),
      name: String(item.name ?? ""),
      ...(typeof item.verify === "string" ? { verify: item.verify } : {}),
      ...(typeof item.url === "string" ? { url: item.url } : {}),
      pending: typeof item.pending === "number" ? item.pending : 0,
      ...(typeof item.createdAt === "number" ? { createdAt: item.createdAt } : {}),
    }))
    .filter((row) => row.id !== "")
}

/** A callback name is required; the daemon checks the rest. */
export function callbackNameProblem(name: string): string | undefined {
  return name.trim() === "" ? "name is required" : undefined
}

/** Body of callbacks.create from the form: name only (the form has no secret or other fields). */
export function callbackCreateInput(name: string): { name: string } {
  return { name: name.trim() }
}

// --- Shared by both pages: the TUI list, how a key is edited, and what a write reply means --------------------------

/** One line of the TUI list: a group heading, or a key. */
export type ListItem = { readonly kind: "group"; readonly id: GroupId; readonly title: string } | { readonly kind: "row"; readonly row: SettingRow }

/**
 * The text a key is searched by, lower case: its key, its titles and help in both languages, its group, section, type and
 * choices. Both languages whatever the page language. Built once per row (the page keeps an index of these).
 */
export function searchTextOf(row: SettingRow): string {
  return [row.path, titleOf(row.path, "en"), titleOf(row.path, "es"), helpOf(row, "en"), helpOf(row, "es"), groupTitle(groupOf(row), "en"), groupTitle(groupOf(row), "es"), row.section, row.type, ...(row.values ?? [])].join(" ").toLowerCase()
}

/** The words of a query, lower case; none for an empty query. */
export function queryWords(query: string): string[] {
  return query.toLowerCase().split(/\s+/).filter((word) => word !== "")
}

/** True when a search text holds every word of the query. */
export function matchesWords(text: string, words: readonly string[]): boolean {
  return words.every((word) => text.includes(word))
}

/** Keys whose path, title, help, group, section, type or choices contain every word of the query (case-insensitive). */
export function filterRows<T extends SettingRow>(rows: readonly T[], query: string, locale: Locale = "en"): T[] {
  const words = queryWords(query)
  if (words.length === 0) return [...rows]
  return rows.filter((row) => matchesWords(searchTextOf(row), words))
}

/** Group headings and keys in display order, after the filter. Empty groups are left out. */
export function listItems(rows: readonly SettingRow[], query: string, locale: Locale = "en", onlyChanged = false): ListItem[] {
  return groupViews(rows, { query, onlyChanged, locale }).flatMap((group): ListItem[] => [
    { kind: "group", id: group.id, title: group.title },
    ...[...group.common, ...group.advanced].map((row): ListItem => ({ kind: "row", row })),
  ])
}

/**
 * The key under the cursor after moving `delta` keys (headings are skipped), clamped at both ends. With `delta` 0 it
 * keeps `current` when it is still listed, else takes the first key. Undefined when no key is listed.
 */
export function moveCursor(items: readonly ListItem[], current: string | undefined, delta: number): string | undefined {
  const keys = items.flatMap((item) => (item.kind === "row" ? [item.row.path] : []))
  if (keys.length === 0) return undefined
  const at = current === undefined ? -1 : keys.indexOf(current)
  if (at < 0) return keys[delta < 0 ? keys.length - 1 : 0]
  return keys[Math.min(keys.length - 1, Math.max(0, at + delta))]
}

/** The value a key shows now: its effective value, or its default. A secret shows its summary, never a value. */
export function shownValue(row: Pick<SettingRow, "value" | "default" | "secret">, locale: Locale = "en"): string {
  return row.secret ? secretSummary(row.value, locale) : draftOf(row)
}

/** `old name: use <key>` for a key that repeats another one, else undefined. */
export function oldNote(path: string, locale: Locale): string | undefined {
  const key = OLD_KEYS[path]
  return key ? word(locale, "oldKey", { key }) : undefined
}

/** One line for a key in the TUI list: title, key, shown value, where it is set, and the read-only and restart marks. */
export function rowLine(row: SettingRow, locale: Locale = "en"): string {
  const marks = [badgeText(row.origin, locale), row.readOnly ? word(locale, "readOnly") : "", row.requiresRestart ? word(locale, "restart") : "", isRetired(row.path) ? word(locale, "retired") : (oldNote(row.path, locale) ?? "")]
  return [titleOf(row.path, locale), `${row.path} = ${shownValue(row, locale) || `(${word(locale, "empty")})`}`, ...marks.filter((mark) => mark !== "")].join("  ·  ")
}

export interface ChoiceOption {
  readonly title: string
  readonly value: unknown
}

/** How a page edits a key: not at all (read-only), a choice (boolean, enum), a text draft, or the entries of a keyed secret. */
export type EditKind =
  | { readonly kind: "readonly"; readonly reason: string }
  | { readonly kind: "choice"; readonly options: readonly ChoiceOption[] }
  | { readonly kind: "text"; readonly title: string; readonly placeholder: string; readonly value: string }
  | { readonly kind: "keyed"; readonly entries: readonly SecretEntry[] }

/** What the text of a key takes, in words. */
export function placeholderOf(row: Pick<SettingRow, "type" | "min" | "max" | "secret">): string {
  if (row.secret) return "env:NAME, {env:NAME}, ${NAME}, file:PATH or {file:PATH}; empty removes it"
  if (row.type === "number") {
    const bounds = [row.min !== undefined ? `min ${row.min}` : "", row.max !== undefined ? `max ${row.max}` : ""].filter((part) => part !== "")
    return bounds.length > 0 ? bounds.join(", ") : "a number"
  }
  if (row.type === "array") return "comma-separated values, or a JSON array"
  if (row.type === "record") return "a JSON object"
  if (row.type === "union") return "text, or a JSON value"
  return "text; empty restores the default"
}

/** How a key is edited. Read-only keys say why. Booleans and enums are choices; a keyed secret edits one entry at a time. */
export function editKindOf(row: SettingRow, scope: SettingsScope): EditKind {
  const access = readOnlyOf(row, scope)
  if (access.readOnly) return { kind: "readonly", reason: access.reason ?? "read-only" }
  if (isKeyedSecret(row)) return { kind: "keyed", entries: secretEntries(row.value) }
  if (row.type === "boolean") {
    return {
      kind: "choice",
      options: [
        { title: "on", value: true },
        { title: "off", value: false },
        { title: "default", value: null },
      ],
    }
  }
  if (row.type === "enum") return { kind: "choice", options: [...(row.values ?? []).map((value) => ({ title: value, value })), { title: "default", value: null }] }
  const union = UNION_CHOICES[row.path]
  if (union) return { kind: "choice", options: [...union.map((value) => ({ title: String(value), value })), { title: "default", value: null }] }
  return { kind: "text", title: row.path, placeholder: placeholderOf(row), value: row.secret ? "" : draftOf(row) }
}

/** A `settings.set` change for a key, or the reason the text is refused. Empty text resets the key (value null). */
export type ChangeDraft =
  | { readonly ok: true; readonly change: { readonly path: string; readonly key?: string[]; readonly value: unknown } }
  | { readonly ok: false; readonly message: string }

/** The change for text typed into a key, parsed as the key's type. Secret keys take references only. */
export function changeFor(row: SettingRow, text: string, locale: Locale = "en"): ChangeDraft {
  const parsed = parseDraft(row, text, locale)
  if (!parsed.ok) return { ok: false, message: parsed.message }
  // A model key takes one model, or several separated by commas (a fallback list, tried in order).
  const value = CHAT_MODEL_KEYS.has(row.path) && typeof parsed.value === "string" && parsed.value.includes(",") ? parsed.value.split(",").map((item) => item.trim()).filter((item) => item !== "") : parsed.value
  return { ok: true, change: { path: row.path, value } }
}

/** The change for one value of a keyed secret: a reference, or empty to remove it. */
export function keyedChangeFor(path: string, key: readonly string[], text: string, locale: Locale = "en"): ChangeDraft {
  if (key.length === 0 || key.some((part) => part.trim() === "")) return { ok: false, message: word(locale, "errName") }
  const check = classifyReference(text, locale)
  if (check.kind === "invalid") return { ok: false, message: check.message }
  return { ok: true, change: { path, key: key.map((part) => part.trim()), value: check.kind === "clear" ? null : text.trim() } }
}

/** The restart note: a key that needs the service restarted (the schema), else the reply's `applies` ("restart", "command" or "reload"). */
export function restartNoteOf(applies: unknown, requiresRestart = false, locale: Locale = "en"): string {
  return requiresRestart ? appliesNote("restart", locale) : appliesNote(typeof applies === "string" ? applies : undefined, locale)
}

/** Whether any of these keys needs a restart, by the schema's requiresRestart. */
export function restartNeededFor(rows: readonly Pick<SettingRow, "path" | "requiresRestart">[], paths: readonly string[]): boolean {
  return paths.some((path) => rows.some((row) => row.path === path && row.requiresRestart))
}

/** The nonce of a sensitive change's reply. Only the page's confirm flow reads it; it is never page state. */
export function nonceOf(reply: unknown): string | undefined {
  if (!reply || typeof reply !== "object") return undefined
  const pending = (reply as { pending?: unknown }).pending
  if (!pending || typeof pending !== "object") return undefined
  const nonce = (pending as { nonce?: unknown }).nonce
  return typeof nonce === "string" && nonce !== "" ? nonce : undefined
}

export type WriteOutcome =
  | { readonly kind: "done"; readonly message: string; readonly applies: "reload" | "command" | "restart" | "" }
  | { readonly kind: "review"; readonly pendingID: string; readonly expiresAt: number; readonly lines: string[]; readonly paths: string[] }
  | { readonly kind: "error"; readonly message: string; readonly code: string }

/**
 * What a settings reply means for a page: a finished write (with its restart note), a sensitive change to confirm (its
 * lines and keys, never the nonce), or a failure (message and code, never a value). Also the answer of settings.confirm.
 */
export function outcomeOf(reply: unknown, restartNeeded: boolean, locale: Locale = "en"): WriteOutcome {
  const failure = errorOf(reply)
  if (failure) return { kind: "error", message: failure.message, code: failure.code }
  const pending = pendingOf(reply)
  if (pending) {
    return {
      kind: "review",
      pendingID: pending.pendingID,
      expiresAt: pending.expiresAt,
      lines: diffLines(pending.changes),
      paths: pending.changes.map((change) => change.path),
    }
  }
  const note = restartNoteOf((reply as { applies?: unknown } | null | undefined)?.applies, restartNeeded, locale)
  const saved = word(locale, "saved")
  return { kind: "done", message: note ? `${saved} · ${note}` : saved, applies: restartNeeded || note === appliesNote("restart", locale) ? "restart" : note === appliesNote("command", locale) ? "command" : note ? "reload" : "" }
}

// --- The Desktop page: what control a key gets, how its value reads, and the changes staged before one write ------------

export type FieldKind = "readonly" | "switch" | "select" | "number" | "text" | "long" | "json" | "list" | "model" | "voice-model" | "secret" | "keyed"

/** The control the page gives a key. Read-only wins; then the key's own kind. */
export function fieldKindOf(row: SettingRow, scope: SettingsScope): FieldKind {
  if (readOnlyOf(row, scope).readOnly) return "readonly"
  if (isKeyedSecret(row)) return "keyed"
  if (row.secret) return "secret"
  if (row.type === "enum" || UNION_CHOICES[row.path]) return "select"
  if (row.type === "boolean") return "switch"
  if (row.type === "number") return "number"
  if (CHAT_MODEL_KEYS.has(row.path)) return "model"
  if (VOICE_MODEL_KEYS.has(row.path)) return "voice-model"
  if (JSON_KEYS.has(row.path) || row.type === "record") return "json"
  if (row.type === "array") return "list"
  if (LONG_TEXT_KEYS.has(row.path)) return "long"
  return "text"
}

/** A key's unit in the locale, empty for a plain count. */
export function unitText(path: string, locale: Locale): string {
  const unit = unitOf(path)
  return unit === "days" ? word(locale, "unitDays") : unit
}

/** The limits of a number key in words, such as "min 0 · max 24". Empty when it has none. */
export function limitsText(row: Pick<SettingRow, "min" | "max">, locale: Locale): string {
  return [row.min !== undefined ? word(locale, "min", { v: row.min }) : "", row.max !== undefined ? word(locale, "max", { v: row.max }) : ""].filter((part) => part !== "").join(" · ")
}

/** The value a row shows, in words: on/off, a number with its unit, a list joined, "empty". A secret shows its summary. */
export function valueText(row: Pick<SettingRow, "path" | "type" | "value" | "default" | "secret">, locale: Locale): string {
  if (row.secret) return secretSummary(row.value, locale)
  const value = row.value ?? row.default
  if (typeof value === "boolean") return word(locale, value ? "on" : "off")
  if (row.type === "boolean") return word(locale, "notSet")
  const text = draftOf(row)
  if (text === "") return word(locale, "empty")
  const unit = row.type === "number" ? unitText(row.path, locale) : ""
  return unit ? `${text} ${unit}` : text
}

/** The label of an origin badge in the locale. */
export function badgeText(origin: string | undefined, locale: Locale): string {
  const keys: Record<string, Word> = {
    default: "badgeDefault",
    autonomy: "badgeAutonomy",
    "opencode.json (global)": "badgeGlobal",
    "project opencode.json": "badgeProject",
    "repository .opencode/apex.jsonc": "badgeRepo",
    "personal project file": "badgePersonal",
    OPENCODE_CONFIG_CONTENT: "badgeInline",
    "managed config": "badgeManaged",
    "opencode-apex.jsonc (deprecated)": "badgeDeprecated",
  }
  const key = keys[origin ?? "default"]
  return key ? word(locale, key) : badgeFor(origin).label
}

/** One value of a keyed secret, staged by its row. */
export interface EntryChange {
  readonly path: string
  readonly key: string[]
  readonly value: string | null
}

export interface Staged {
  /** The `settings.set` changes, in row order. */
  readonly changes: { path: string; key?: string[]; value: unknown }[]
  /** Rows whose typed text is refused, with why. They are left out of `changes`. */
  readonly invalid: ReadonlyMap<string, string>
}

/** Fields whose row changed in the file and whose text is still the old value: nobody typed in them, so they take the new one. */
export function untouchedDrafts(before: readonly SettingRow[], after: readonly SettingRow[], texts: ReadonlyMap<string, string>): string[] {
  const now = new Map(after.map((row) => [row.path, row]))
  return before.flatMap((row) => {
    const text = texts.get(row.path)
    const next = now.get(row.path)
    if (text === undefined || next === undefined || row.secret) return []
    return text === draftOf(row) && draftOf(next) !== text ? [row.path] : []
  })
}

/**
 * What the person has changed on the page and not applied yet: choices (`picks`: a switch, a select, a picked model, null to
 * reset), typed text (`texts`, only for rows with a field) and keyed-secret entries. A value that equals what the row
 * already holds is not a change; a reset of a key that is not set is not one either.
 */
export function stagedChanges(
  rows: readonly SettingRow[],
  picks: ReadonlyMap<string, unknown>,
  texts: ReadonlyMap<string, string>,
  entries: ReadonlyMap<string, EntryChange>,
  locale: Locale = "en",
): Staged {
  const changes: Staged["changes"] = []
  const invalid = new Map<string, string>()
  const same = (row: SettingRow, value: unknown): boolean => (value === null ? !isWritten(row) : !row.secret && sameJson(value, row.value ?? row.default))
  for (const row of rows) {
    if (picks.has(row.path)) {
      const value = picks.get(row.path)
      if (!same(row, value)) changes.push({ path: row.path, value })
      continue
    }
    const text = texts.get(row.path)
    if (text === undefined) continue
    if (text === (row.secret ? "" : draftOf(row))) continue
    const draft = changeFor(row, text, locale)
    if (!draft.ok) invalid.set(row.path, draft.message)
    else if (!same(row, draft.change.value)) changes.push({ path: row.path, value: draft.change.value })
  }
  for (const entry of entries.values()) changes.push({ path: entry.path, key: [...entry.key], value: entry.value })
  return { changes, invalid }
}

/** The `autonomy` part of a settings.get reply (core/settings.ts): the general level and what each function does now. */
export interface AutonomyView {
  readonly level: string | null
  readonly functions: readonly {
    readonly path: string
    readonly value: string
    readonly source: "own" | "general" | "default"
    readonly origin: string
    readonly on: boolean
    readonly needsOwnKey?: string
    readonly reason: { readonly en: string; readonly es: string }
  }[]
}

/** The reply's autonomy part, or undefined when the server is older or answered something else. */
export function autonomyViewOf(reply: unknown): AutonomyView | undefined {
  const view = (reply as { autonomy?: unknown } | null | undefined)?.autonomy as AutonomyView | undefined
  return view && typeof view === "object" && Array.isArray(view.functions) ? view : undefined
}

/** The choices of the general level, in words. The first one leaves it unset. */
export function autonomyOptions(locale: Locale): { value: string; label: string }[] {
  return [
    { value: "", label: word(locale, "autonomyUnset") },
    { value: "manual", label: word(locale, "autonomyManual") },
    { value: "supervised", label: word(locale, "autonomySupervised") },
    { value: "unattended", label: word(locale, "autonomyUnattended") },
  ]
}

/** One line per function: its title, its value in force, where that comes from, and why the general level gives it. */
export function autonomyLines(view: AutonomyView, locale: Locale): { path: string; title: string; value: string; note: string; reason: string; on: boolean }[] {
  return view.functions.map((item) => ({
    path: item.path,
    title: titleOf(item.path, locale),
    value: item.value,
    note: [
      item.source === "own" ? word(locale, "autonomyOwn", { where: badgeText(item.origin, locale) }) : word(locale, item.source === "general" ? "autonomyGeneral" : "autonomyDefault"),
      item.needsOwnKey ? word(locale, "autonomyNeedsOwn", { v: item.needsOwnKey }) : "",
      item.on ? "" : word(locale, "autonomyInactive"),
    ].filter((part) => part !== "").join(" · "),
    reason: item.reason[locale],
    on: item.on,
  }))
}

export interface OverviewWarning {
  readonly id: "ignored" | "retired" | "trust" | "oldFiles" | "reload"
  readonly text: string
}

/** The explain reply the overview reads (core/settings.ts `SettingsExplanation`): what was ignored, repository trust, and file changes. */
export interface ExplainView {
  readonly project?: { readonly trust?: { readonly mode?: string; readonly state?: string } }
  readonly ignored?: readonly { readonly layer: string; readonly path?: string; readonly reason: string }[]
  readonly changedSinceLoad?: boolean
}

/** The overview's counts and warnings: settings that differ from the default, ignored keys, retired keys still set, untrusted repository settings, old files. */
export function overviewOf(
  rows: readonly SettingRow[],
  explain: ExplainView | undefined,
  deprecated: DeprecatedFiles | undefined,
  locale: Locale,
): { changed: number; total: number; warnings: OverviewWarning[] } {
  const warnings: OverviewWarning[] = []
  const ignored = explain?.ignored ?? []
  if (ignored.length > 0) warnings.push({ id: "ignored", text: [word(locale, "ignored", { n: ignored.length }), ...ignored.slice(0, 3).map((item) => `${item.path ?? item.layer}: ${item.reason}`)].join(" · ") })
  const retired = rows.filter((row) => isRetired(row.path) && row.origin !== undefined && row.origin !== "default" && isChanged(row)).map((row) => row.path)
  if (retired.length > 0) warnings.push({ id: "retired", text: word(locale, "retiredSet", { keys: retired.join(", ") }) })
  const trust = explain?.project?.trust
  if (trust?.mode === "ask" && trust.state === "pending") warnings.push({ id: "trust", text: word(locale, "trustPending") })
  if (trust?.mode === "ask" && trust.state === "rejected") warnings.push({ id: "trust", text: word(locale, "trustRejected") })
  if (migrateBannerVisible(deprecated, false)) warnings.push({ id: "oldFiles", text: word(locale, "oldFiles") })
  if (explain?.changedSinceLoad === true) warnings.push({ id: "reload", text: word(locale, "changedSinceLoad") })
  return { changed: rows.filter(isChanged).length, total: rows.length, warnings }
}
