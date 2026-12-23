/**
 * View-model of the apex settings, shared by the Desktop page (gui/settings.ts) and the TUI page (client/tui-settings.tsx).
 * Pure: no DOM, no Solid, no RPC, no imports. It turns the rows of `settings.get` / `settings.schema` (docs/SETTINGS.md)
 * into groups, search entries, badges, read-only states, drafts, the TUI list and the pending/confirm state machine.
 * The pages hold the nonce only in their confirm flow, never in this state. Tests: test/settings-page-model.test.ts,
 * test/wb-settings-tui.test.ts.
 *
 * Desktop loads gui/ raw, so this file cannot import from core/ or client/. The reference forms below are a copy of
 * core/settings-reference.ts; test/wb-settings-tui.test.ts checks that both agree.
 */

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

export const GROUPS = [
  { id: "modules", title: "Modules" },
  { id: "guard", title: "Guard" },
  { id: "advisor", title: "Advisor and learning" },
  { id: "agents", title: "Agents" },
  { id: "plan", title: "Plan" },
  { id: "swarm", title: "Swarm tiers" },
  { id: "credentials", title: "Credentials" },
  { id: "callbacks", title: "Callbacks and events" },
  { id: "other", title: "Other" },
] as const

export type GroupId = (typeof GROUPS)[number]["id"]

/** The page section a setting belongs to. Model keys (`*.model`) are agents; every other swarm key is a swarm tier. */
export function groupOf(row: Pick<SettingRow, "path" | "section">): GroupId {
  const { path, section } = row
  if (section === "modules") return "modules"
  if (section === "guard") return "guard"
  if (section === "plan") return "plan"
  if (section === "swarm") return "swarm"
  if (section === "events") return "callbacks"
  if (section === "cred" || path.startsWith("extras.credentialUse.")) return "credentials"
  if (section === "advisor") return /(^|\.)model$/.test(path) ? "agents" : "advisor"
  return "other"
}

/** Rows grouped by section, in GROUPS order. Empty groups are left out. Every row appears exactly once. */
export function groupSettings<T extends Pick<SettingRow, "path" | "section">>(rows: readonly T[]): { id: GroupId; title: string; rows: T[] }[] {
  return GROUPS.map((group) => ({ id: group.id, title: group.title, rows: rows.filter((row) => groupOf(row) === group.id) })).filter(
    (group) => group.rows.length > 0,
  )
}

export interface SearchEntry {
  readonly id: string
  readonly title: string
  readonly description?: string
  readonly keywords?: string
}

/** One search entry per row; its id is the row's path, which the row uses as its SettingsRow id. */
export function searchEntries(rows: readonly SettingRow[]): SearchEntry[] {
  return rows.map((row) => ({
    id: row.path,
    title: row.path,
    ...(row.description ? { description: row.description } : {}),
    keywords: [GROUPS.find((group) => group.id === groupOf(row))?.title ?? "", row.section, row.type, "apex"].join(" "),
  }))
}

export type BadgeTone = "default" | "global" | "project" | "file" | "managed" | "deprecated"

export interface Badge {
  readonly label: string
  readonly tone: BadgeTone
}

const BADGES: Record<string, Badge> = {
  default: { label: "default", tone: "default" },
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
export function overrideNote(row: Pick<SettingRow, "overriddenBy">): string | undefined {
  return row.overriddenBy ? `overridden by ${row.overriddenBy} (deprecated)` : undefined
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
export function classifyReference(text: string): ReferenceCheck {
  const trimmed = text.trim()
  if (trimmed === "") return { kind: "clear" }
  if (isReferenceText(trimmed)) return { kind: "reference" }
  return {
    kind: "invalid",
    message: "references only: env:NAME, {env:NAME}, ${NAME}, file:PATH or {file:PATH}, optionally after Bearer, Basic or Token",
  }
}

export type Parsed = { ok: true; value: unknown } | { ok: false; message: string }

const fail = (message: string): Parsed => ({ ok: false, message })
const ok = (value: unknown): Parsed => ({ ok: true, value })

/** Turns the text of a row's input into the value settings.set takes. Empty means reset to the default (null). */
export function parseDraft(row: Pick<SettingRow, "type" | "values" | "min" | "max" | "secret">, text: string): Parsed {
  const trimmed = text.trim()
  if (row.secret) {
    const check = classifyReference(trimmed)
    if (check.kind === "invalid") return fail(check.message)
    return ok(check.kind === "clear" ? null : trimmed)
  }
  if (trimmed === "") return ok(null)
  switch (row.type) {
    case "number": {
      const n = Number(trimmed)
      if (!Number.isFinite(n)) return fail("not a number")
      if (row.min !== undefined && n < row.min) return fail(`minimum ${row.min}`)
      if (row.max !== undefined && n > row.max) return fail(`maximum ${row.max}`)
      return ok(n)
    }
    case "enum":
      return row.values?.includes(trimmed) ? ok(trimmed) : fail(`one of ${(row.values ?? []).join(", ")}`)
    case "string":
      return ok(trimmed)
    case "array": {
      if (trimmed.startsWith("[") || trimmed.startsWith("{")) return parseJson(trimmed, "array", Array.isArray)
      return ok(trimmed.split(",").map((item) => item.trim()).filter((item) => item !== ""))
    }
    case "record":
      return parseJson(trimmed, "object", (value) => typeof value === "object" && value !== null && !Array.isArray(value))
    case "union":
      return trimmed.startsWith("[") || trimmed.startsWith("{") ? parseJson(trimmed, "JSON", () => true) : ok(trimmed)
    default:
      return fail("boolean rows use a switch")
  }
}

function parseJson(text: string, want: string, accept: (value: unknown) => boolean): Parsed {
  try {
    const value: unknown = JSON.parse(text)
    return accept(value) ? ok(value) : fail(`expected a JSON ${want}`)
  } catch {
    return fail(`expected a JSON ${want}`)
  }
}

/** Short text for a secret key's summary, as settings.get returns it. Never a value. */
export function secretSummary(value: unknown): string {
  if (!value || typeof value !== "object") return "not set"
  const summary = value as {
    kind?: string
    reference?: string
    entries?: { path: string; kind: string; reference?: string }[]
  }
  if (Array.isArray(summary.entries)) {
    if (summary.entries.length === 0) return "not set"
    return summary.entries
      .map((entry) => `${entry.path}: ${entry.kind === "literal" ? "literal, replace with a reference" : (entry.reference ?? entry.kind)}`)
      .join("; ")
  }
  if (summary.kind === "literal") return "literal value present: replace it with a reference"
  if (summary.kind === "reference") return `reference: ${summary.reference ?? ""}`
  return "not set"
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
export function appliesNote(applies: string | undefined): string {
  if (applies === "reload") return "applies on reload"
  if (applies === "restart") return "restart needed"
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
  "The apex settings need the ui module. Turn it on by setting modules.ui to true in the apex options of opencode.json, then restart OpenCode."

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

const groupTitleOf = (row: Pick<SettingRow, "path" | "section">): string => GROUPS.find((group) => group.id === groupOf(row))?.title ?? ""

/** Keys whose path, description, group, section, type or choices contain every word of the query (case-insensitive). */
export function filterRows<T extends SettingRow>(rows: readonly T[], query: string): T[] {
  const words = query.toLowerCase().split(/\s+/).filter((word) => word !== "")
  if (words.length === 0) return [...rows]
  return rows.filter((row) => {
    const text = [row.path, row.description, groupTitleOf(row), row.section, row.type, ...(row.values ?? [])].join(" ").toLowerCase()
    return words.every((word) => text.includes(word))
  })
}

/** Group headings and keys in display order, after the filter. Empty groups are left out. */
export function listItems(rows: readonly SettingRow[], query: string): ListItem[] {
  return groupSettings(filterRows(rows, query)).flatMap((group): ListItem[] => [
    { kind: "group", id: group.id, title: group.title },
    ...group.rows.map((row): ListItem => ({ kind: "row", row })),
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
export function shownValue(row: Pick<SettingRow, "value" | "default" | "secret">): string {
  return row.secret ? secretSummary(row.value) : draftOf(row)
}

/** One line for a key in the TUI list: path, shown value, where it is set, and the read-only and restart marks. */
export function rowLine(row: SettingRow): string {
  const marks = [badgeFor(row.origin).label, row.readOnly ? "read-only" : "", row.requiresRestart ? "restart" : ""]
  return [row.path, `= ${shownValue(row) || "(empty)"}`, ...marks.filter((mark) => mark !== "")].join("  ")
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
  return { kind: "text", title: row.path, placeholder: placeholderOf(row), value: row.secret ? "" : draftOf(row) }
}

/** A `settings.set` change for a key, or the reason the text is refused. Empty text resets the key (value null). */
export type ChangeDraft =
  | { readonly ok: true; readonly change: { readonly path: string; readonly key?: string[]; readonly value: unknown } }
  | { readonly ok: false; readonly message: string }

/** The change for text typed into a key, parsed as the key's type. Secret keys take references only. */
export function changeFor(row: SettingRow, text: string): ChangeDraft {
  const parsed = parseDraft(row, text)
  return parsed.ok ? { ok: true, change: { path: row.path, value: parsed.value } } : { ok: false, message: parsed.message }
}

/** The change for one value of a keyed secret: a reference, or empty to remove it. */
export function keyedChangeFor(path: string, key: readonly string[], text: string): ChangeDraft {
  if (key.length === 0 || key.some((part) => part.trim() === "")) return { ok: false, message: "a name is required" }
  const check = classifyReference(text)
  if (check.kind === "invalid") return { ok: false, message: check.message }
  return { ok: true, change: { path, key: key.map((part) => part.trim()), value: check.kind === "clear" ? null : text.trim() } }
}

/** The restart note: a key that needs a restart (the schema), else the reply's `applies` ("restart" or "reload"). */
export function restartNoteOf(applies: unknown, requiresRestart = false): string {
  return requiresRestart ? appliesNote("restart") : appliesNote(typeof applies === "string" ? applies : undefined)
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
  | { readonly kind: "done"; readonly message: string }
  | { readonly kind: "review"; readonly pendingID: string; readonly expiresAt: number; readonly lines: string[]; readonly paths: string[] }
  | { readonly kind: "error"; readonly message: string; readonly code: string }

/**
 * What a settings reply means for a page: a finished write (with its restart note), a sensitive change to confirm (its
 * lines and keys, never the nonce), or a failure (message and code, never a value). Also the answer of settings.confirm.
 */
export function outcomeOf(reply: unknown, restartNeeded: boolean): WriteOutcome {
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
  const note = restartNoteOf((reply as { applies?: unknown } | null | undefined)?.applies, restartNeeded)
  return { kind: "done", message: note ? `saved · ${note}` : "saved" }
}
