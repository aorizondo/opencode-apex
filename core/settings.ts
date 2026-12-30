/**
 * Settings backend for the Desktop settings page (contract: docs/SETTINGS.md).
 *
 * - get: effective value and origin of every setting, raw text only (no ${VAR} or {env:} resolution), secrets redacted.
 * - set: free keys are written to the target OpenCode config file; sensitive keys (SENSITIVE_CONFIG_PATHS) are
 *   kept as a pending change and need settings.confirm with the nonce from the reply.
 * - confirm / cancel / migrate.
 *
 * The write happens after the RPC reply (the write can reload the plugin, which drops memory). Pending changes
 * live in storage, the nonce is stored only as a hash, is single use and expires.
 *
 * The two-step confirm is UX, not a security boundary (B3): anyone with the server password can call set and
 * confirm. The boundary is the shell permission policy. See docs/SETTINGS.md.
 *
 * A settings write never adds an apex plugin entry in a scope apex is not loaded from (see targetOf): a global write
 * is refused with `no-entry` when apex is loaded only from a project file or OPENCODE_CONFIG_CONTENT, and a first
 * entry is created only when no source has one and the caller passed `createEntry: true`.
 */

import { randomBytes, timingSafeEqual } from "node:crypto"
import { parse as parseJsonc, type ParseError } from "jsonc-parser"
import { rename, stat } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import {
  apexConfigPaths,
  apexConfigSchema,
  deepMerge,
  isSensitiveConfigPath,
  loadApexConfig,
  OPENCODE_CONFIG_FILES,
  openCodeGlobalDir,
  parseConfigText,
  readApexEntries,
  repositoryApexFiles,
  systemConfigDir,
  withoutConfigWarnings,
  type ApexConfigEntry,
  type ApexConfigLoadResult,
} from "./config.js"
import { AUTONOMY_TABLE } from "./autonomy-table.js"
import { autonomyActive, withAutonomy, type AutonomyFunction } from "./autonomy.js"
import { isProjectless, personalProjectFile, planFlatEdit } from "./project-config.js"
import { loadedFor } from "./loaded-config.js"
import { displayValue, isSecretSettingPath, settingEntry, settingsSchemaEntries, type SettingEntry } from "./settings-schema.js"
import { isReferenceText } from "./settings-reference.js"
import { apexOptionsOfText, commitEdit, locateApexEntry, planEdit, readConfigText, sha256, SettingsWriteError } from "./settings-jsonc.js"

export { isReferenceText }

/** `personal`: the person's own file for this project (`<global dir>/project/<id>/apex.jsonc`, 2.4.15). */
export type SettingsScope = "global" | "project" | "personal"

/** Promise-based key/value storage (ctx.storage in the plugin; a Map in tests). */
export interface SettingsStorage {
  get(key: string): Promise<unknown>
  set(key: string, value: unknown): Promise<void>
}

export interface SettingsDeps {
  readonly projectDir: string
  /** OpenCode's project id of this location (`ctx.location.project.id`): names the personal file. */
  readonly projectId?: string
  readonly home: string
  readonly configDir?: string
  readonly env?: Record<string, string | undefined>
  /** System config directory (managed config). Default: the platform's; `null` skips it. */
  readonly systemDir?: string | null
  readonly storage: SettingsStorage
  /** Emits an event. Payloads never carry values, nonces or pending IDs. Default: no-op. */
  readonly emit?: (name: string, data: Record<string, unknown>) => void
  /** Runs a write after the RPC reply. Default: setTimeout 0. Tests inject a queue. */
  readonly schedule?: (job: () => Promise<void>) => void
  readonly now?: () => number
  /** Pending lifetime. Default 120 s. */
  readonly pendingTtlMs?: number
  /** Wrong nonces before a pending change is dropped. Default 5. */
  readonly maxNonceAttempts?: number
}

export interface SettingsEntryView {
  readonly path: string
  readonly section: string
  readonly type: SettingEntry["type"]
  /** From the schema, so the page draws and checks the control from this row alone (enum values, number bounds). */
  readonly values?: readonly string[]
  readonly min?: number
  readonly max?: number
  readonly description: string
  readonly sensitive: boolean
  readonly secret: boolean
  readonly requiresRestart: boolean
  readonly default: unknown
  /**
   * Raw value as written in the file (never resolved). `<redacted>` for secrets. An enum key written as a
   * legacy boolean shows the value it loads as (`advisor.learn.autoApply`: `true` → `quoted`).
   */
  readonly value: unknown
  readonly redacted?: true
  /** The value is a URL whose query string (and password) was removed from `value`. */
  readonly queryStripped?: true
  /** Where the effective value comes from. `autonomy`: the general setting gives it (core/autonomy.ts); the key itself is not written. */
  readonly origin: string
  readonly file?: string
  /** A deprecated file wins over this value: `overridden by <file> (deprecated)`. */
  readonly overriddenBy?: string
  readonly readOnly: boolean
  readonly readOnlyReason?: string
  /** Project files that set a sensitive key; their value is ignored. */
  readonly ignoredFrom?: string[]
}

interface Layer {
  readonly origin: string
  readonly file: string
  readonly raw: Record<string, unknown>
  readonly trusted: boolean
  readonly deprecated: boolean
  readonly readOnly: boolean
  readonly readOnlyReason?: string
  /** Project-level file (not trusted): its sensitive keys are ignored. */
  readonly project: boolean
}

interface Target {
  readonly file: string
  readonly pkg: string
  readonly createIfMissing: boolean
  /** A first apex entry would be created and no source has one: the caller must pass `createEntry: true`. */
  readonly needsCreateOk: boolean
  /** The scope cannot be written: apex is not loaded from it (`no-entry`), or a candidate file does not parse. */
  readonly refusal?: { readonly code: "no-entry" | "unparsable" | "no-project"; readonly message: string }
  /** A flat apex.jsonc (the personal file): the options are the file's own keys, not a plugin entry. */
  readonly flat?: true
}

interface PendingChange {
  readonly path: string
  /** Sub-key inside a record setting (`["srv", "headers", "Authorization"]`): one value of `browser.headers`, `extras.mcp`, … */
  readonly key?: string[]
  readonly value: unknown
}

interface Pending {
  readonly id: string
  readonly scope: SettingsScope
  readonly kind: "set" | "migrate"
  /** For a migrate: the old file's leaves, merged against the files again at confirm time. */
  readonly changes: PendingChange[]
  /** Deprecated files renamed to `.migrated` once the change is written. */
  readonly renameAfter: string[]
  /** The person allowed creating a first apex entry. */
  readonly createEntry?: boolean
  /** Set by the internal caller of set (set's second argument, core/machines-config-rpc.ts). Kept with the change, read by guards. */
  readonly meta?: unknown
  /** Per guarded path: the hash of its effective value when the change was staged (guards refuse a change whose base moved). */
  readonly bases?: Readonly<Record<string, string>>
  readonly nonceHash: string
  readonly expiresAt: number
  attempts: number
}

const PENDING_KEY = "apex:settings:pending"
const PENDING_DEFAULT_TTL_MS = 120_000
const MAX_ATTEMPTS = 5

/** The scope a request names; anything else is `global`. */
function scopeOf(value: unknown): SettingsScope {
  return value === "project" ? "project" : value === "personal" ? "personal" : "global"
}

/** JSON with sorted keys: the same value gives the same text whatever the order its keys were written in. */
function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`).join(",")}}`
  }
  return JSON.stringify(value) ?? "null"
}

/** The hash a guard compares: of a value's stable text. */
const hashOf = (value: unknown): string => sha256(stableStringify(value))

function truthy(value: string | undefined): boolean {
  return /^(1|true|yes|on)$/i.test(value ?? "")
}

function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null)
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** Value at a dotted path in a raw layer. */
function rawAt(node: unknown, path: string): unknown {
  let current: unknown = node
  for (const segment of path.split(".")) {
    if (!isPlainObject(current)) return undefined
    current = current[segment]
  }
  return current
}

/** Value at a key list inside a raw value. */
function valueAtKey(node: unknown, key: readonly string[]): unknown {
  let current: unknown = node
  for (const segment of key) {
    if (!isPlainObject(current)) return undefined
    current = current[segment]
  }
  return current
}

/** Leaves of a raw options object: arrays and records are leaves, plain objects are walked. */
function leavesOf(node: Record<string, unknown>, prefix: string[] = [], out: { path: string; value: unknown }[] = []) {
  for (const [key, value] of Object.entries(node)) {
    if (value === undefined) continue
    if (isPlainObject(value) && Object.keys(value).length > 0 && settingsWalkable([...prefix, key].join("."))) {
      leavesOf(value, [...prefix, key], out)
    } else {
      out.push({ path: [...prefix, key].join("."), value })
    }
  }
  return out
}

/** A plain object is walked only when it is a known block (a record such as `agents` is a leaf). */
function settingsWalkable(path: string): boolean {
  return settingsSchemaEntries().some((entry) => entry.path.startsWith(`${path}.`))
}

// ---------------------------------------------------------------------------------------------------------------------
// Secrets. A secret key takes references only (settings-reference.ts). Only the values that can be secret are checked:
// header values, environment values and a few named leaves. A command, a url without a token or `NODE_ENV` are not.
// ---------------------------------------------------------------------------------------------------------------------

/** Header names that never carry a secret: a literal is fine there. */
const PLAIN_HEADERS = new Set(["accept", "accept-encoding", "accept-language", "cache-control", "content-length", "content-type", "origin", "referer", "user-agent"])
/** Environment variable names that never carry a secret (`NODE_ENV`, `LOG_LEVEL`, `TZ`, …). Every other name is checked. */
const PLAIN_ENV_NAME = /^(NODE_ENV|[A-Z0-9_]*_ENV|[A-Z0-9_]*_MODE|[A-Z0-9_]*_LEVEL|LOG_[A-Z0-9_]+|DEBUG(_[A-Z0-9_]+)?|TZ|LANG|LC_[A-Z_]+|CI|NO_COLOR|FORCE_COLOR|PORT|HOME|PATH|TERM)$/i
/** A name that says it holds a secret is never plain, whatever else it matches (`LOG_TOKEN`, `DEBUG_API_KEY`). */
const SECRET_NAME = /(TOKEN|KEY|SECRET|PASS|AUTH|CRED)/i
const PLAIN_ENV = { test: (name: string): boolean => PLAIN_ENV_NAME.test(name) && !SECRET_NAME.test(name) }
/** URL settings that can carry a token in the query: it is never returned and a literal one is refused. */
const URL_SETTINGS = new Set(["browser.cdpUrl", "events.server.url", "events.server.publicUrl"])
/** Query parameters that carry a secret. */
const SECRET_PARAM = /(token|key|secret|pass|auth|sig|credential)/i

export type SecretKind = "unset" | "reference" | "literal"

type Capability = "value" | "url" | "none"

/** Whether the leaf at `leaf` (key names below the setting) of a secret setting can hold a secret. */
function leafCapability(setting: string, leaf: readonly string[]): Capability {
  const last = leaf[leaf.length - 1] ?? ""
  switch (setting) {
    case "browser.headers":
      return leaf.length === 1 && PLAIN_HEADERS.has(last.toLowerCase()) ? "none" : "value"
    case "extras.credentialUse.environment":
    case "extras.astGrep.environment":
      return leaf.length === 1 && PLAIN_ENV.test(last) ? "none" : "value"
    case "extras.mcp": {
      // <server>.environment.<NAME>, <server>.headers.<Name>, <server>.url and named secret leaves (oauth.clientSecret).
      const group = leaf[1]
      if ((group === "environment" || group === "env") && leaf.length === 3) return PLAIN_ENV.test(last) ? "none" : "value"
      if (group === "headers" && leaf.length === 3) return PLAIN_HEADERS.has(last.toLowerCase()) ? "none" : "value"
      if (leaf.length === 2 && group === "url") return "url"
      return /(password|token|secret)$/i.test(last) ? "value" : "none"
    }
    default:
      return "value"
  }
}

interface UrlParts {
  readonly query: [string, string][]
  /** Everything before the last `@` of the authority (`user`, `user:pass`, `TOKEN`). */
  readonly userinfo?: string
}

function urlParts(text: string): UrlParts | null {
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) return null
  const noHash = text.split("#")[0]!
  const q = noHash.indexOf("?")
  const query: [string, string][] =
    q < 0
      ? []
      : noHash
          .slice(q + 1)
          .split("&")
          .filter(Boolean)
          .map((pair): [string, string] => {
            const eq = pair.indexOf("=")
            return eq < 0 ? [pair, ""] : [pair.slice(0, eq), pair.slice(eq + 1)]
          })
  const authority = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)/i.exec(text)?.[1] ?? ""
  const at = authority.lastIndexOf("@")
  const userinfo = at < 0 ? "" : authority.slice(0, at)
  return { query, ...(userinfo !== "" ? { userinfo } : {}) }
}

function safeDecode(text: string): string {
  try {
    return decodeURIComponent(text)
  } catch {
    return text
  }
}

/** `literal` when a secret query parameter or the password holds a literal, `reference` when only references, else undefined. */
function urlKind(text: string): SecretKind | undefined {
  const parts = urlParts(text)
  if (!parts) return undefined
  const values = parts.query.filter(([name, value]) => SECRET_PARAM.test(name) && value !== "").map(([, value]) => safeDecode(value))
  if (parts.userinfo) {
    // user, user:password or a token used as the username: every non-empty part must be a reference.
    const colon = parts.userinfo.indexOf(":")
    const pieces = colon < 0 ? [parts.userinfo] : [parts.userinfo.slice(0, colon), parts.userinfo.slice(colon + 1)]
    for (const piece of pieces) if (piece !== "") values.push(safeDecode(piece))
  }
  if (values.length === 0) return undefined
  return values.every((value) => isReferenceText(value)) ? "reference" : "literal"
}

/** A URL without its query, fragment and userinfo (everything before the last `@`): what settings.get may return. */
export function scrubUrl(value: unknown): { value: unknown; stripped: boolean } {
  if (typeof value !== "string" || !urlParts(value)) return { value, stripped: false }
  const bare = value.split("#")[0]!.split("?")[0]!
  const noUserinfo = bare.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/]*@/i, "$1")
  return { value: noUserinfo, stripped: noUserinfo !== value }
}

interface SecretLeaf {
  readonly path: string
  readonly key: string[]
  readonly kind: SecretKind
  readonly reference?: string
}

/**
 * Secret leaves of a raw value of the secret setting `setting`: strings that can hold a secret (see leafCapability).
 * `prefix` is the key list the value sits at. Paths are key names, never values.
 */
export function secretLeaves(setting: string, value: unknown, prefix: string[] = [], out: SecretLeaf[] = []): SecretLeaf[] {
  if (Array.isArray(value)) {
    value.forEach((item, index) => secretLeaves(setting, item, [...prefix, String(index)], out))
  } else if (isPlainObject(value)) {
    for (const [key, item] of Object.entries(value)) secretLeaves(setting, item, [...prefix, key], out)
  } else if (typeof value === "string" && value !== "") {
    const capability = leafCapability(setting, prefix)
    if (capability === "none") return out
    const path = prefix.join(".")
    if (capability === "url") {
      const kind = urlKind(value)
      if (kind) out.push({ path, key: prefix, kind })
    } else if (isReferenceText(value)) {
      out.push({ path, key: prefix, kind: "reference", reference: value })
    } else {
      out.push({ path, key: prefix, kind: "literal" })
    }
  }
  return out
}

/**
 * What settings.get may say about a secret key: whether it is set and whether it holds a reference (with its
 * text) or a literal. Never the literal itself.
 */
export function secretSummary(setting: string, value: unknown, prefix: string[] = []): Record<string, unknown> {
  const leaves = secretLeaves(setting, value, prefix)
  const kind: SecretKind = leaves.some((leaf) => leaf.kind === "literal") ? "literal" : leaves.some((leaf) => leaf.kind === "reference") ? "reference" : "unset"
  if (isPlainObject(value) || Array.isArray(value)) {
    return {
      set: leaves.length > 0,
      kind,
      entries: leaves.map((leaf) => ({ path: leaf.path, key: leaf.key, kind: leaf.kind, ...(leaf.reference ? { reference: leaf.reference } : {}) })),
    }
  }
  const only = leaves[0]
  return { set: leaves.length > 0, kind, ...(only?.reference ? { reference: only.reference } : {}) }
}

/** Literal leaves of a value for a setting (a secret key, or a URL setting with a literal token): their paths, never their values. */
function literalPaths(path: string, value: unknown, prefix: string[] = []): string[] {
  if (isSecretSettingPath(path)) {
    return secretLeaves(path, value, prefix)
      .filter((leaf) => leaf.kind === "literal")
      .map((leaf) => (leaf.path ? `${path}.${leaf.path}` : path))
  }
  if (URL_SETTINGS.has(path) && typeof value === "string" && urlKind(value) === "literal") return [path]
  return []
}

/** The setting a requested path names. Null when it is unknown. */
function requestedPath(path: unknown): string | null {
  return typeof path === "string" && settingEntry(path) ? path : null
}

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"])

/** A sub-key of a record setting: non-empty names, few, none that touches the prototype. */
function validKey(key: unknown): string[] | null {
  if (!Array.isArray(key) || key.length === 0 || key.length > 6) return null
  if (!key.every((segment) => typeof segment === "string" && segment !== "" && !FORBIDDEN_KEYS.has(segment))) return null
  return key as string[]
}

/** `["extras","mcp","srv"]` for the change `{ path: "extras.mcp", key: ["srv"] }`. */
function editPath(change: { path: string; key?: readonly string[] }): string[] {
  return [...change.path.split("."), ...(change.key ?? [])]
}

/**
 * Drops from `value` every deep key that `shadow` already sets (a scalar, an array or an object where the other
 * side has something). `skipped` collects the dropped paths. Returns undefined when nothing is left.
 */
function pruneShadowed(value: unknown, shadow: unknown, path: string[], skipped: string[]): unknown {
  if (shadow === undefined) return value
  if (isPlainObject(value) && isPlainObject(shadow)) {
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value)) {
      const kept = pruneShadowed(item, shadow[key], [...path, key], skipped)
      if (kept !== undefined) out[key] = kept
    }
    return Object.keys(out).length > 0 || Object.keys(value).length === 0 ? out : undefined
  }
  skipped.push(path.join("."))
  return undefined
}

/** What a confirm guard sees of a pending change: its ID, scope and the changes (paths and values, server side only). */
export interface ConfirmGuardRequest {
  readonly id: string
  readonly scope: SettingsScope
  /** What the caller staged with the change (the internal argument of set: never read from the RPC input). */
  readonly meta?: unknown
  /**
   * Per change: its value, the hash of its path when it was staged (undefined: the path had no guard then), and the hash
   * now. Hashes are of the effective value, with sorted keys.
   */
  readonly changes: readonly { readonly path: string; readonly value: unknown; readonly base?: string; readonly current: string }[]
}
/**
 * A guard's answer. A refusal carries a code and a message for the person (no values). `keep`: the pending change stays
 * pending, so the person can confirm again (a busy machine); otherwise it is dropped and the view must stage again.
 */
export type ConfirmGuardAnswer = { readonly ok: true } | { readonly ok: false; readonly code: string; readonly message: string; readonly keep: boolean }
export type ConfirmGuard = (pending: ConfirmGuardRequest) => Promise<ConfirmGuardAnswer>

export interface SettingsService {
  /**
   * Registers a guard for pending changes that touch one of `paths`. `confirm` runs it after the nonce check and before the
   * pending change is used; a refusal ends the confirm with its code. Returns the function that removes the guard.
   */
  addConfirmGuard(paths: readonly string[], guard: ConfirmGuard): () => void
  schema(): Promise<Record<string, unknown>>
  get(input: { scope?: SettingsScope }): Promise<Record<string, unknown>>
  /**
   * `internal` is for server callers only (the second argument is never filled from the RPC: settings-rpc passes the input
   * alone). Its `meta` is kept with a pending change and handed to the guards.
   */
  set(
    input: { scope?: SettingsScope; createEntry?: boolean; changes?: { path?: unknown; key?: unknown; value?: unknown }[] },
    internal?: { readonly meta?: unknown },
  ): Promise<Record<string, unknown>>
  confirm(input: { pendingID?: unknown; nonce?: unknown }): Promise<Record<string, unknown>>
  cancel(input: { pendingID?: unknown }): Promise<Record<string, unknown>>
  migrate(input: { scope?: SettingsScope | "project-file"; createEntry?: boolean }): Promise<Record<string, unknown>>
  /** Read-only: every non-default setting with its effective value (sensitive and secret ones hidden) and the layer it comes from, what was ignored and why (2.4.15). */
  explain(): Promise<SettingsExplanation>
}

export interface SettingsExplanation {
  readonly project: {
    readonly id?: string
    readonly projectless: boolean
    readonly personalFile?: string
    readonly personalExists: boolean
    readonly trust: { readonly mode: "always" | "ask"; readonly state: string; readonly hash?: string; readonly keyCount: number; readonly ignored: readonly string[]; readonly files: readonly string[] }
  }
  readonly layers: readonly { readonly label: string; readonly kind: string; readonly file?: string; readonly keys: number; readonly counted: boolean }[]
  readonly settings: readonly { readonly path: string; readonly value?: unknown; readonly hidden?: true; readonly layer: string; readonly kind: string; readonly file?: string }[]
  readonly ignored: readonly { readonly layer: string; readonly file?: string; readonly path?: string; readonly reason: string }[]
  /** The files changed since this plugin loaded: what is listed is what the files say now; the plugin keeps running with its loaded values until it loads again. `undefined`: no load record. */
  readonly changedSinceLoad?: boolean
  /** Setting paths whose value differs between the load and the files now (names only). */
  readonly changed: readonly string[]
}

/** Relative local-path package strings (`./x`) are made absolute from the config file's folder. */
function absolutePackage(pkg: string, fromDir: string): string {
  return pkg.startsWith("./") || pkg.startsWith("../") ? resolve(fromDir, pkg) : pkg
}

export function createSettings(deps: SettingsDeps): SettingsService {
  const env = deps.env ?? process.env
  const now = deps.now ?? (() => Date.now())
  const ttl = deps.pendingTtlMs ?? PENDING_DEFAULT_TTL_MS
  const maxAttempts = deps.maxNonceAttempts ?? MAX_ATTEMPTS
  const schedule = deps.schedule ?? ((job: () => Promise<void>) => void setTimeout(() => void job(), 0))
  const emit = deps.emit ?? (() => undefined)
  /** Pending IDs already applied (this process). */
  const consumed = new Set<string>()
  /** Confirm guards (addConfirmGuard): each runs when a pending change touches one of its paths. */
  const guards: { readonly paths: ReadonlySet<string>; readonly guard: ConfirmGuard }[] = []
  /** Pending IDs a confirm is working on: set before the first await, so two concurrent confirms cannot both pass. */
  const claimed = new Set<string>()
  const paths = apexConfigPaths({ projectDir: deps.projectDir, home: deps.home, configDir: deps.configDir, env })
  const globalDir = openCodeGlobalDir({ home: deps.home, configDir: deps.configDir, env })
  const watcherEnabled = !(truthy(env.OPENCODE_FILEWATCHER_DISABLE) || truthy(env.OPENCODE_DISABLE_FILEWATCHER))
  const systemDir = deps.systemDir === undefined ? systemConfigDir(undefined, env) : deps.systemDir
  const projectless = isProjectless(deps.projectId)
  const personalFile = projectless ? undefined : personalProjectFile(globalDir, deps.projectId)
  const repoFiles = projectless ? [] : repositoryApexFiles({ projectDir: deps.projectDir, globalRoots: systemDir ? [globalDir, systemDir] : [globalDir] })
  const loadInput = { projectDir: deps.projectDir, home: deps.home, configDir: deps.configDir, env, systemDir, ...(deps.projectId ? { projectId: deps.projectId } : {}) }
  /** A fresh read of every layer, without repeating the load-time warnings. */
  const freshLoad = (): Promise<ApexConfigLoadResult> => withoutConfigWarnings(() => loadApexConfig(loadInput))

  /**
   * `restart`: a changed key needs the OpenCode service restarted (RESTART_KEYS). `command`: the plugin reloads only when
   * the person runs `opencode reload` (the personal file is not one of OpenCode's config files, or the watcher is off).
   * `reload`: saving opencode.json reloads apex by itself.
   */
  const appliesTo = (paths: string[], scope?: SettingsScope): "reload" | "command" | "restart" =>
    paths.some((path) => settingEntry(path)?.requiresRestart === true) ? "restart" : scope === "personal" || !watcherEnabled ? "command" : "reload"

  const readEntries = () => readApexEntries({ projectDir: deps.projectDir, home: deps.home, configDir: deps.configDir, env, systemDir, projectless })

  /**
   * Layers lowest → highest, as loadApexConfig merges them: the deprecated global file, the apex entries of the OpenCode
   * config files, the deprecated repository file, the repository's .opencode/apex.jsonc files, the personal file. The
   * repository's layers are left out while the trust gate (`projectConfig.trust: "ask"`) does not admit them.
   */
  async function layers(): Promise<Layer[]> {
    const out: Layer[] = []
    const globalFile = await readFileObject(paths.global)
    if (globalFile) out.push({ origin: "opencode-apex.jsonc (deprecated)", file: paths.global, raw: globalFile, trusted: true, deprecated: true, readOnly: false, project: false })
    for (const entry of await readEntries()) out.push(entryLayer(entry))
    if (!projectless) {
      const localFile = await readFileObject(paths.local)
      if (localFile) out.push({ origin: "opencode-apex.jsonc (deprecated)", file: paths.local, raw: localFile, trusted: false, deprecated: true, readOnly: false, project: true })
      for (const file of repoFiles) {
        const raw = await readFileObject(file)
        if (raw) out.push({ origin: "repository .opencode/apex.jsonc", file, raw, trusted: false, deprecated: false, readOnly: false, project: true })
      }
    }
    if (personalFile) {
      const raw = await readFileObject(personalFile)
      if (raw) out.push({ origin: "personal project file", file: personalFile, raw, trusted: true, deprecated: false, readOnly: false, project: false })
    }
    const repoLayers = out.filter((layer) => layer.project)
    if (repoLayers.length === 0) return out
    const state = (await freshLoad()).explain?.project.trust.state
    return state === "pending" || state === "rejected" ? out.filter((layer) => !layer.project) : out
  }

  function entryLayer(entry: ApexConfigEntry): Layer {
    const origin =
      entry.source === "global" ? "opencode.json (global)"
      : entry.source === "override" ? "OPENCODE_CONFIG"
      : entry.source === "content" ? "OPENCODE_CONFIG_CONTENT"
      : entry.source === "managed" ? "managed config"
      : "project opencode.json"
    const readOnly = entry.source === "managed" || entry.source === "content"
    return {
      origin,
      file: entry.path,
      raw: entry.options,
      trusted: entry.trusted,
      deprecated: false,
      readOnly,
      readOnlyReason: entry.source === "managed" ? "managed config is read-only" : entry.source === "content" ? "OPENCODE_CONFIG_CONTENT is read-only" : undefined,
      project: entry.source === "project",
    }
  }

  async function readFileObject(file: string): Promise<Record<string, unknown> | null> {
    const text = await readConfigText(file)
    if (text.trim().length === 0) return null
    try {
      const parsed = parseConfigText(text, file)
      return Object.keys(parsed).length > 0 ? parsed : null
    } catch {
      return null
    }
  }

  /** The last apex entry among files, in the order apex merges them (the last one wins), and the first file that does not parse. */
  async function lastEntryOf(files: string[]): Promise<{ found: { file: string; pkg: string } | null; broken: string | null }> {
    let found: { file: string; pkg: string } | null = null
    let broken: string | null = null
    for (const file of files) {
      const text = await readConfigText(file)
      const errors: ParseError[] = []
      parseJsonc(text, errors, { allowTrailingComma: true, disallowComments: false })
      if (text.trim() !== "" && errors.length > 0) {
        broken ??= file
        continue
      }
      const location = locateApexEntry(text, dirname(file))
      if (location) found = { file, pkg: location.pkg }
    }
    return { found, broken }
  }

  const brokenRefusal = (file: string, fallback: Target): Target => ({
    ...fallback,
    createIfMissing: false,
    needsCreateOk: false,
    refusal: { code: "unparsable", message: `${file} does not parse: fix it before changing settings` },
  })

  /**
   * The file a scope writes to. A write never adds an apex entry in a scope apex is not loaded from.
   *
   * Global: the global apex entry. When opencode.json and opencode.jsonc both have one, the later file (jsonc), the
   * one the merge reads last. Else the apex entry of OPENCODE_CONFIG. Else, when another source has an entry (a
   * project file, OPENCODE_CONFIG_CONTENT, managed config), a refusal `no-entry`. A new global entry is planned only
   * when no source has one, and needs the person's OK (`needsCreateOk`).
   *
   * Project: the project's own apex entry (the last file), or a new `.opencode/opencode.jsonc` with the package string
   * apex is loaded with (a relative path made absolute).
   */
  async function targetOf(scope: SettingsScope): Promise<Target> {
    if (scope === "personal") {
      if (!personalFile) {
        return {
          file: "",
          pkg: "",
          createIfMissing: false,
          needsCreateOk: false,
          flat: true,
          refusal: { code: "no-project", message: "this session has no project of its own: there is no personal project file" },
        }
      }
      // The personal file is its own file (a flat apex.jsonc): a first write creates it, no apex entry is involved.
      const text = await readConfigText(personalFile)
      if (text.trim() !== "") {
        const errors: ParseError[] = []
        parseJsonc(text, errors, { allowTrailingComma: true, disallowComments: false })
        if (errors.length > 0) return { ...brokenRefusal(personalFile, { file: personalFile, pkg: "", createIfMissing: false, needsCreateOk: false }), flat: true }
      }
      return { file: personalFile, pkg: "", createIfMissing: true, needsCreateOk: false, flat: true }
    }
    if (scope === "global") {
      const own = await lastEntryOf(OPENCODE_CONFIG_FILES.map((name) => join(globalDir, name)))
      if (own.broken) return brokenRefusal(own.broken, { file: own.broken, pkg: "opencode-apex", createIfMissing: false, needsCreateOk: false })
      if (own.found) return { file: own.found.file, pkg: own.found.pkg, createIfMissing: false, needsCreateOk: false }
      if (env.OPENCODE_CONFIG) {
        const override = await lastEntryOf([env.OPENCODE_CONFIG])
        if (override.broken) return brokenRefusal(override.broken, { file: override.broken, pkg: "opencode-apex", createIfMissing: false, needsCreateOk: false })
        if (override.found) return { file: override.found.file, pkg: override.found.pkg, createIfMissing: false, needsCreateOk: false }
      }
      const elsewhere = await readEntries()
      const file = join(globalDir, "opencode.json")
      if (elsewhere.length > 0) {
        const where = elsewhere.map((entry) => (entry.source === "content" ? "OPENCODE_CONFIG_CONTENT" : entry.path)).join(", ")
        return {
          file,
          pkg: "opencode-apex",
          createIfMissing: false,
          needsCreateOk: false,
          refusal: {
            code: "no-entry",
            message: `apex is not loaded from the global config (it is loaded from ${where}): a global write would install it for every project. Edit that source, or use the project scope`,
          },
        }
      }
      return { file, pkg: "opencode-apex", createIfMissing: true, needsCreateOk: true }
    }
    const own = await lastEntryOf([
      join(deps.projectDir, "opencode.json"),
      join(deps.projectDir, "opencode.jsonc"),
      join(deps.projectDir, ".opencode", "opencode.json"),
      join(deps.projectDir, ".opencode", "opencode.jsonc"),
    ])
    if (own.broken) return brokenRefusal(own.broken, { file: own.broken, pkg: "opencode-apex", createIfMissing: false, needsCreateOk: false })
    if (own.found) return { file: own.found.file, pkg: own.found.pkg, createIfMissing: false, needsCreateOk: false }
    const newFile = join(deps.projectDir, ".opencode", "opencode.jsonc")
    // The package string apex is loaded with: the global entry, OPENCODE_CONFIG, else the nearest other file.
    const global = await targetOf("global")
    if (!global.refusal && !global.createIfMissing) return { file: newFile, pkg: absolutePackage(global.pkg, dirname(global.file)), createIfMissing: true, needsCreateOk: false }
    for (const entry of (await readEntries()).reverse()) {
      if (entry.path === "OPENCODE_CONFIG_CONTENT") continue
      const location = locateApexEntry(await readConfigText(entry.path), dirname(entry.path))
      if (location) return { file: newFile, pkg: absolutePackage(location.pkg, dirname(entry.path)), createIfMissing: true, needsCreateOk: false }
    }
    if (env.OPENCODE_CONFIG_CONTENT) {
      const location = locateApexEntry(env.OPENCODE_CONFIG_CONTENT, resolve(deps.projectDir))
      if (location) return { file: newFile, pkg: absolutePackage(location.pkg, resolve(deps.projectDir)), createIfMissing: true, needsCreateOk: false }
    }
    return { file: newFile, pkg: "opencode-apex", createIfMissing: true, needsCreateOk: true }
  }

  /** The refusal reply for a target, or null when the write may go ahead. */
  function targetProblem(target: Target, createEntry: boolean): Record<string, unknown> | null {
    if (target.refusal) return { error: target.refusal.message, code: target.refusal.code }
    if (target.needsCreateOk && !createEntry) {
      return {
        error: `no config file has an apex entry yet: allow creating one in ${target.file} (createEntry) and try again`,
        code: "create-entry",
        target: { file: target.file, pkg: target.pkg },
      }
    }
    return null
  }

  /** Plans the edit of a target file: the new text and the hash of the text it was made from. */
  async function planFor(target: Target, changes: { path: string[]; value: unknown }[]) {
    const before = await readConfigText(target.file)
    if (target.flat) {
      const flatAfter = (() => {
        try {
          return planFlatEdit(before, changes, (options) => {
            const result = apexConfigSchema.safeParse(options)
            if (!result.success) throw new Error(result.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; "))
          })
        } catch (error) {
          throw new SettingsWriteError("invalid", error instanceof Error ? error.message : String(error))
        }
      })()
      return { file: target.file, expectedHash: sha256(before), after: flatAfter }
    }
    const after = planEdit(before, {
      changes,
      pluginPackage: target.pkg,
      createIfMissing: target.createIfMissing,
      baseDir: dirname(target.file),
      validate: (options) => {
        const result = apexConfigSchema.safeParse(options)
        if (!result.success) throw new Error(result.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; "))
      },
    })
    return { file: target.file, expectedHash: sha256(before), after }
  }

  /** Writes planned edits after the reply. A failure is reported as an event, without values. */
  function scheduleWrite(scope: SettingsScope, paths: string[], writes: { file: string; expectedHash: string; after: string }[], renames: string[]): void {
    schedule(async () => {
      try {
        for (const write of writes) await commitEdit(write.file, write.expectedHash, write.after)
        for (const file of renames) {
          // The renamed file IS the backup: an earlier backup is never overwritten.
          if (await exists(file)) await rename(file, (await exists(`${file}.migrated`)) ? `${file}.migrated.${now()}` : `${file}.migrated`)
        }
        emit("settings.changed", { scope, paths })
      } catch (error) {
        const code = error instanceof SettingsWriteError ? error.code : "error"
        emit(code === "conflict" ? "settings.conflict" : "settings.failed", { scope, paths, code })
        console.warn(`[apex] settings write failed (${code}): ${error instanceof Error ? error.message : String(error)}`)
      }
    })
  }

  async function exists(file: string): Promise<boolean> {
    try {
      await stat(file)
      return true
    } catch {
      return false
    }
  }

  async function loadState(): Promise<{ pending: Record<string, Pending> }> {
    const state = (await deps.storage.get(PENDING_KEY)) as { pending?: Record<string, Pending> } | undefined
    return { pending: { ...(state?.pending ?? {}) } }
  }

  async function saveState(state: { pending: Record<string, Pending> }): Promise<void> {
    const current = now()
    for (const [id, pending] of Object.entries(state.pending)) {
      if (pending.expiresAt <= current) delete state.pending[id]
    }
    await deps.storage.set(PENDING_KEY, state)
  }

  /** The first refusal of the guards that watch a path of this pending change, or undefined when none refuses. */
  async function guardRefusal(pending: Pending): Promise<{ code: string; message: string; keep: boolean } | undefined> {
    const touched = new Set(pending.changes.map((change) => change.path))
    // Only the guards that watch one of this change's paths. No match: nothing is read, so an ordinary confirm is unchanged.
    const matching = guards.filter(({ paths }) => [...touched].some((path) => paths.has(path)))
    if (matching.length === 0) return undefined
    let request: ConfirmGuardRequest
    try {
      // The state now, read once for the matching guards: what each path holds now, to compare with what it held when staged.
      const all = await layers()
      request = {
        id: pending.id,
        scope: pending.scope,
        ...(pending.meta !== undefined ? { meta: pending.meta } : {}),
        changes: pending.changes.map((change) => ({
          path: change.path,
          value: change.value,
          ...(pending.bases?.[change.path] !== undefined ? { base: pending.bases[change.path] } : {}),
          current: hashOf(effective(all, change.path, true)?.value),
        })),
      }
    } catch {
      return { code: "unavailable", message: "the current settings could not be read: the change stays pending", keep: true }
    }
    for (const { guard } of matching) {
      let answer: ConfirmGuardAnswer
      try {
        answer = await guard(request)
      } catch {
        return { code: "unavailable", message: "the change could not be checked: it stays pending", keep: true }
      }
      if (!answer.ok) return { code: answer.code, message: answer.message, keep: answer.keep }
    }
    return undefined
  }

  /** The hash of each guarded path's effective value now: what a change staged here records as its base. Undefined when no guard watches its paths. */
  async function baselinesOf(changes: PendingChange[]): Promise<Record<string, string> | undefined> {
    const watched = new Set(guards.flatMap((item) => [...item.paths]))
    const picked = changes.filter((change) => watched.has(change.path))
    if (picked.length === 0) return undefined
    const all = await layers()
    return Object.fromEntries(picked.map((change) => [change.path, hashOf(effective(all, change.path, true)?.value)]))
  }

  /** Creates a pending change and returns the nonce, which the reply carries once and never again. */
  async function createPending(input: Omit<Pending, "id" | "nonceHash" | "expiresAt" | "attempts">): Promise<{ id: string; nonce: string; expiresAt: number }> {
    const id = `pend_${randomBytes(6).toString("hex")}`
    const nonce = randomBytes(24).toString("base64url")
    const expiresAt = now() + ttl
    const state = await loadState()
    state.pending[id] = { ...input, id, nonceHash: sha256(nonce), expiresAt, attempts: 0 }
    await saveState(state)
    return { id, nonce, expiresAt }
  }

  function sameNonce(given: string, hash: string): boolean {
    const a = Buffer.from(sha256(given), "hex")
    const b = Buffer.from(hash, "hex")
    return a.length === b.length && timingSafeEqual(a, b)
  }

  /** What a pending change would replace: the current effective value (trusted layers for sensitive keys). */
  async function diffOf(changes: PendingChange[], scope?: SettingsScope): Promise<Record<string, unknown>[]> {
    const all = await layers()
    // A key `autonomy` fills in changes from the value in force, not from its default.
    const governed = new Map((await autonomyNow()).functions.map((item) => [item.path, item.value]))
    return changes.map((change) => {
      const setting = settingEntry(change.path)!
      const secret = isSecretSettingPath(change.path)
      const current = effective(all, change.path, setting.sensitive)
      const currentValue = change.key ? valueAtKey(current?.value, change.key) : current?.value
      const prefix = change.key ?? []
      const show = (value: unknown, fallback: unknown) => {
        if (secret) return secretSummary(change.path, value, prefix)
        if (URL_SETTINGS.has(change.path)) return scrubUrl(value === undefined ? fallback : value).value
        return value === undefined ? fallback : value
      }
      return {
        path: change.path,
        ...(change.key ? { key: change.key } : {}),
        from: show(currentValue, change.key ? undefined : (governed.get(change.path) ?? setting.default)),
        to: show(change.value, undefined),
        sensitive: setting.sensitive,
        applies: appliesTo([change.path], scope),
      }
    })
  }

  /** What each function of core/autonomy-table.ts does now, as a fresh load of the files resolves it. */
  async function autonomyNow(): Promise<{ functions: readonly AutonomyFunction[]; active: Record<string, boolean> }> {
    const fresh = await freshLoad()
    const { config, functions } = withAutonomy(fresh.config, fresh.raw)
    return { functions, active: autonomyActive(config) }
  }

  /** Winning raw value of a path. Sensitive paths count only from trusted layers. */
  function effective(all: Layer[], path: string, sensitive: boolean): { value: unknown; layer: Layer } | null {
    let winner: { value: unknown; layer: Layer } | null = null
    // A sensitive key: managed config (an administrator's policy) wins over the personal file, which wins over the rest.
    const order = sensitive ? [...all.filter((layer) => layer.origin !== "managed config"), ...all.filter((layer) => layer.origin === "managed config")] : all
    for (const layer of order) {
      const value = rawAt(layer.raw, path)
      if (value === undefined) continue
      if (sensitive && !layer.trusted) continue
      winner = { value, layer }
    }
    return winner
  }

  /** Project files that set a sensitive path: their value is ignored. Listed whether or not a trusted layer wins. */
  function ignoredOf(all: Layer[], path: string): string[] {
    return all.filter((layer) => layer.project && !layer.trusted && rawAt(layer.raw, path) !== undefined).map((layer) => layer.file)
  }

  /**
   * What a migrate writes, per leaf of the old file, against the files as they are now.
   *
   * Global: the old file sits below every apex entry, so a key that a global opencode.json(c) already sets (the target
   * or the other global file) is skipped, objects are deep-merged and the target wins. OPENCODE_CONFIG,
   * OPENCODE_CONFIG_CONTENT and managed config are not compared: they are per launch or per machine, and a key they
   * set must still reach the global entry for other sessions (it is overridden here anyway, so the effective config
   * of this session does not change). Project: the old file sits above the project entry, so
   * its values are deep-merged into the target's own with the old value winning, as before.
   */
  async function migrationChanges(scope: SettingsScope, target: Target, leaves: { path: string; value: unknown }[]): Promise<{ changes: PendingChange[]; skipped: string[] }> {
    const all = await layers()
    const options = apexOptionsOfText(await readConfigText(target.file), dirname(target.file))
    const skipped: string[] = []
    const changes: PendingChange[] = []
    for (const leaf of leaves) {
      const own = rawAt(options, leaf.path)
      if (scope === "project") {
        changes.push({ path: leaf.path, value: own === undefined ? leaf.value : deepMerge(own, leaf.value) })
        continue
      }
      let shadow: unknown
      for (const layer of all) {
        // Only the global opencode.json(c) files: OPENCODE_CONFIG, OPENCODE_CONFIG_CONTENT and managed config are
        // per-launch or per-machine, so a key they set must still reach the global entry for other sessions.
        if (layer.origin !== "opencode.json (global)") continue
        const value = rawAt(layer.raw, leaf.path)
        if (value !== undefined) shadow = shadow === undefined ? value : deepMerge(shadow, value)
      }
      const kept = pruneShadowed(leaf.value, shadow, leaf.path.split("."), skipped)
      if (kept === undefined) continue
      changes.push({ path: leaf.path, value: own === undefined ? kept : deepMerge(kept, own) })
    }
    return { changes, skipped }
  }

  /**
   * The deprecated repository file `<project>/.opencode/opencode-apex.jsonc` to its new place (2.4.15):
   *   - `project-file`: `<project>/.opencode/apex.jsonc` (the repository layer). A missing target gets the old text as it is, comments
   *     included; an existing target keeps its own keys and takes only the keys it lacks. Same trust as before: the file is the
   *     repository's, its sensitive keys stay ignored.
   *   - `personal`: the person's own file for this project. Keys the personal file already sets stay; the file is a repository's
   *     (untrusted) text, so its sensitive keys are NOT moved into a trusted place: they are dropped with a notice.
   * Obsolete keys are not moved. The old file is renamed to `.migrated` (never overwritten, never deleted: it is the backup),
   * and the target keeps one `.apex.bak`. Runs only when the person asks.
   */
  async function migrateLegacyProject(kind: "project-file" | "personal"): Promise<Record<string, unknown>> {
    const source = paths.local
    const scope: SettingsScope = kind === "personal" ? "personal" : "project"
    if (projectless) return { error: "this session has no project: there is no project file to migrate", code: "no-project" }
    if (!(await exists(source))) return { status: "accepted", moved: [], dropped: [], refused: [], skipped: [], note: "nothing to migrate" }
    const text = await readConfigText(source)
    let raw: Record<string, unknown>
    try {
      raw = parseConfigText(text, source)
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error), code: "unparsable" }
    }
    const targetFile = kind === "personal" ? personalFile : join(deps.projectDir, ".opencode", "apex.jsonc")
    if (!targetFile) return { error: "this session has no project of its own: there is no personal project file", code: "no-project" }
    const leaves = leavesOf(raw)
    const known = leaves.filter((leaf) => settingEntry(leaf.path))
    const unknown = leaves.filter((leaf) => !settingEntry(leaf.path)).map((leaf) => leaf.path)
    const sensitive = known.filter((leaf) => isSensitiveConfigPath(leaf.path)).map((leaf) => leaf.path)
    try {
      const before = await readConfigText(targetFile)
      const existing = before.trim() === "" ? {} : parseConfigText(before, targetFile)
      const skipped: string[] = []
      let after: string
      let moved: string[]
      if (kind === "project-file" && before.trim() === "") {
        // A new file: the old text as it is (comments kept).
        after = text
        moved = known.map((leaf) => leaf.path)
        const result = apexConfigSchema.safeParse(raw)
        if (!result.success) throw new SettingsWriteError("invalid", result.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; "))
      } else {
        const wanted = kind === "personal" ? known.filter((leaf) => !isSensitiveConfigPath(leaf.path)) : known
        const changes: { path: string[]; value: unknown }[] = []
        for (const leaf of wanted) {
          if (rawAt(existing, leaf.path) !== undefined) {
            skipped.push(leaf.path)
            continue
          }
          changes.push({ path: leaf.path.split("."), value: leaf.value })
        }
        moved = changes.map((change) => change.path.join("."))
        after = changes.length > 0 ? planFlatEdit(before, changes, (options) => {
          const result = apexConfigSchema.safeParse(options)
          if (!result.success) throw new Error(result.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; "))
        }) : before
      }
      const writes = after !== before ? [{ file: targetFile, expectedHash: sha256(before), after }] : []
      scheduleWrite(scope, moved, writes, [source])
      return {
        status: "accepted",
        target: targetFile,
        moved,
        dropped: kind === "personal" ? [...unknown, ...sensitive] : unknown,
        refused: [],
        skipped,
        note: [
          kind === "personal" && sensitive.length > 0 ? "sensitive keys of a repository file are not moved into your personal file: set them there yourself if you want them" : undefined,
          skipped.length > 0 ? "keys the target already sets were kept as they are" : undefined,
          `the old file is renamed to ${source}.migrated (your backup)`,
        ].filter(Boolean).join("; "),
      }
    } catch (error) {
      const code = error instanceof SettingsWriteError ? error.code : "error"
      return { error: error instanceof Error ? error.message : String(error), code }
    }
  }

  return {
    async schema() {
      return {
        entries: settingsSchemaEntries(),
        sections: [...new Set(settingsSchemaEntries().map((entry) => entry.section))],
        watcher: { enabled: watcherEnabled, applies: watcherEnabled ? "reload" : "command" },
        files: { global: paths.global, local: paths.local, ...(personalFile ? { personal: personalFile } : {}) },
      }
    },

    async get(input) {
      const scope: SettingsScope = scopeOf(input?.scope)
      const all = await layers()
      const target = await targetOf(scope)
      const autonomy = await autonomyNow()
      const general = new Map(autonomy.functions.filter((item) => item.source === "general").map((item) => [item.path, item.value]))
      const entries: SettingsEntryView[] = settingsSchemaEntries().map((setting) => {
        const hit = effective(all, setting.path, setting.sensitive)
        const fromGeneral = hit ? undefined : general.get(setting.path)
        const secret = setting.secret
        const readOnlyScope = setting.sensitive && scope === "project"
        const readOnly = Boolean(hit?.layer.readOnly) || readOnlyScope || target.refusal !== undefined
        const readOnlyReason = hit?.layer.readOnlyReason ?? (readOnlyScope ? "sensitive: global scope only" : target.refusal?.message)
        const winnerDeprecated = hit?.layer.deprecated === true
        const others = all.filter((layer) => !layer.deprecated && rawAt(layer.raw, setting.path) !== undefined)
        const ignoredFrom = setting.sensitive ? ignoredOf(all, setting.path) : []
        const scrubbed = URL_SETTINGS.has(setting.path) ? scrubUrl(hit ? hit.value : setting.default) : null
        const view: SettingsEntryView = {
          path: setting.path,
          section: setting.section,
          type: setting.type,
          ...(setting.values ? { values: setting.values } : {}),
          ...(setting.min !== undefined ? { min: setting.min } : {}),
          ...(setting.max !== undefined ? { max: setting.max } : {}),
          description: setting.description,
          sensitive: setting.sensitive,
          secret,
          requiresRestart: setting.requiresRestart,
          default: setting.default,
          value: secret
            ? secretSummary(setting.path, hit?.value)
            : scrubbed
              ? scrubbed.value
              : hit
                ? displayValue(setting.path, hit.value)
                : (fromGeneral ?? setting.default),
          ...(secret ? { redacted: true as const } : {}),
          ...(scrubbed?.stripped ? { queryStripped: true as const } : {}),
          origin: hit ? hit.layer.origin : fromGeneral !== undefined ? "autonomy" : "default",
          ...(hit && hit.layer.file ? { file: hit.layer.file } : {}),
          ...(winnerDeprecated && others.length > 0 ? { overriddenBy: hit!.layer.file } : {}),
          readOnly,
          ...(readOnlyReason && readOnly ? { readOnlyReason } : {}),
          ...(ignoredFrom.length > 0 ? { ignoredFrom } : {}),
        }
        return view
      })
      const originOf = new Map(entries.map((entry) => [entry.path, entry.origin]))
      return {
        scope,
        // The general level and what each function does now (docs/AUTONOMY.md): the card at the top of the page.
        autonomy: {
          level: entries.find((entry) => entry.path === "autonomy")?.value ?? null,
          functions: autonomy.functions.map((item) => ({
            path: item.path,
            value: item.value,
            source: item.source,
            origin: originOf.get(item.path) ?? "default",
            on: autonomy.active[item.path] === true,
            ...(item.needsOwnKey ? { needsOwnKey: item.needsOwnKey } : {}),
            reason: AUTONOMY_TABLE.find((row) => row.path === item.path)!.reason,
          })),
        },
        target: {
          file: target.file,
          pkg: target.pkg,
          exists: await exists(target.file),
          createIfMissing: target.createIfMissing,
          needsCreateOk: target.needsCreateOk,
          ...(target.refusal ? { refused: target.refusal } : {}),
        },
        deprecated: { global: (await readFileObject(paths.global)) ? paths.global : null, local: !projectless && (await readFileObject(paths.local)) ? paths.local : null },
        project: { ...(deps.projectId ? { id: deps.projectId } : {}), projectless, ...(personalFile ? { personalFile } : {}) },
        watcher: { enabled: watcherEnabled, applies: watcherEnabled ? "reload" : "command" },
        entries,
      }
    },

    async set(input, internal) {
      const scope: SettingsScope = scopeOf(input?.scope)
      const list = Array.isArray(input?.changes) ? input.changes : []
      if (list.length === 0) return { error: "no changes", code: "empty" }
      const seen = new Set<string>()
      const changes: PendingChange[] = []
      for (const change of list) {
        const path = requestedPath(change?.path)
        if (!path) return { error: `unknown setting: ${String(change?.path)}`, code: "unknown" }
        let key: string[] | undefined
        if (change.key !== undefined) {
          // One value of a record setting (a header, an environment variable): only secret-capable leaves.
          const checked = validKey(change.key)
          if (!checked || settingEntry(path)!.type !== "record" || !isSecretSettingPath(path) || leafCapability(path, checked) === "none") {
            return { error: `${path}: a key edit takes the name of a secret value (a header or an environment variable)`, code: "invalid" }
          }
          if (change.value !== null && change.value !== undefined && typeof change.value !== "string") return { error: `${path}: a key edit takes a reference or null`, code: "invalid" }
          key = checked
        }
        const id = [path, ...(key ?? [])].join("\u0000")
        if (seen.has(id)) return { error: `duplicate setting: ${path}`, code: "duplicate" }
        seen.add(id)
        changes.push({ path, ...(key ? { key } : {}), value: change.value === null ? undefined : change.value })
      }
      const sensitive = changes.filter((change) => settingEntry(change.path)!.sensitive)
      const free = changes.filter((change) => !settingEntry(change.path)!.sensitive)
      if (scope === "project" && sensitive.length > 0) {
        return { error: "sensitive settings are global-only: change them in the global scope", code: "sensitive-project", paths: sensitive.map((change) => change.path) }
      }
      const literal = changes.flatMap((change) => literalPaths(change.path, change.value, change.key ?? []))
      if (literal.length > 0) {
        return {
          error: "secret keys take references only (env:NAME, {env:NAME}, ${NAME}, file:PATH, {file:PATH}): literal secrets are refused",
          code: "literal-secret",
          paths: literal,
        }
      }
      const target = await targetOf(scope)
      const problem = targetProblem(target, input?.createEntry === true)
      if (problem) return problem
      const edit = (change: PendingChange) => ({ path: editPath(change), value: change.value })
      let write: { file: string; expectedHash: string; after: string } | null = null
      try {
        if (free.length > 0) write = await planFor(target, free.map(edit))
        if (sensitive.length > 0) {
          // Plan once now so an invalid value is refused before a nonce is issued.
          await planFor(target, sensitive.map(edit))
        }
      } catch (error) {
        const code = error instanceof SettingsWriteError ? error.code : "error"
        return { error: error instanceof Error ? error.message : String(error), code }
      }
      let pending: Record<string, unknown> | null = null
      if (sensitive.length > 0) {
        const created = await createPending({
          scope,
          kind: "set",
          changes: sensitive,
          renameAfter: [],
          createEntry: input?.createEntry === true,
          ...(internal?.meta !== undefined ? { meta: internal.meta } : {}),
          bases: await baselinesOf(sensitive),
        })
        pending = {
          pendingID: created.id,
          nonce: created.nonce,
          expiresAt: created.expiresAt,
          changes: await diffOf(sensitive, scope),
          note: "confirm with settings.confirm; the nonce is returned only in this reply",
        }
      }
      if (write) scheduleWrite(scope, free.map((change) => change.path), [write], [])
      return {
        status: pending ? "pending" : "accepted",
        accepted: free.map((change) => change.path),
        applies: appliesTo(free.map((change) => change.path).concat(sensitive.map((change) => change.path)), scope),
        pending,
      }
    },

    async confirm(input) {
      const id = typeof input?.pendingID === "string" ? input.pendingID : ""
      const nonce = typeof input?.nonce === "string" ? input.nonce : ""
      if (!id || !nonce) return { error: "missing pendingID or nonce", code: "missing" }
      // Claimed before the first await: of two concurrent confirms exactly one gets past this line.
      if (consumed.has(id) || claimed.has(id)) return { error: "unknown or already used pending change", code: "unknown" }
      claimed.add(id)
      try {
        const state = await loadState()
        const pending = state.pending[id]
        if (!pending) return { error: "unknown or already used pending change", code: "unknown" }
        if (pending.expiresAt <= now()) {
          delete state.pending[id]
          await saveState(state)
          return { error: "pending change expired", code: "expired" }
        }
        if (!sameNonce(nonce, pending.nonceHash)) {
          pending.attempts += 1
          if (pending.attempts >= maxAttempts) delete state.pending[id]
          await saveState(state)
          return { error: "wrong nonce", code: "nonce" }
        }
        // Guards (addConfirmGuard) check the change against the state now. A refusal ends here: dropped unless it keeps it.
        const refusal = await guardRefusal(pending)
        if (refusal) {
          if (!refusal.keep) {
            const dropped = await loadState()
            delete dropped.pending[id]
            await saveState(dropped)
          }
          return { error: refusal.message, code: refusal.code, kept: refusal.keep }
        }
        // The write is planned first: a plan that fails (conflict, unparsable file, refused target) leaves the pending
        // change in place, so the person can retry. Nothing is written here; the write runs after the reply.
        let write: { file: string; expectedHash: string; after: string } | null = null
        let changes = pending.changes
        try {
          const target = await targetOf(pending.scope)
          const problem = targetProblem(target, pending.createEntry === true)
          if (problem) return problem
          if (pending.kind === "migrate") changes = (await migrationChanges(pending.scope, target, pending.changes.map((change) => ({ path: change.path, value: change.value })))).changes
          if (changes.length > 0) write = await planFor(target, changes.map((change) => ({ path: editPath(change), value: change.value })))
        } catch (error) {
          const code = error instanceof SettingsWriteError ? error.code : "error"
          return { error: error instanceof Error ? error.message : String(error), code }
        }
        // Single use: consumed before anything is written.
        consumed.add(id)
        // Reload just before saving: the target and plan work above awaited, and a pending change created meanwhile
        // would be overwritten by the older `state`.
        const fresh = await loadState()
        delete fresh.pending[id]
        await saveState(fresh)
        const changed = [...new Set(changes.map((change) => change.path))]
        scheduleWrite(pending.scope, changed, write ? [write] : [], pending.renameAfter)
        return { status: "accepted", changed, applies: appliesTo(changed, pending.scope) }
      } finally {
        claimed.delete(id)
      }
    },

    addConfirmGuard(paths, guard) {
      const entry = { paths: new Set(paths), guard }
      guards.push(entry)
      return () => {
        const at = guards.indexOf(entry)
        if (at >= 0) guards.splice(at, 1)
      }
    },

    async cancel(input) {
      const id = typeof input?.pendingID === "string" ? input.pendingID : ""
      const state = await loadState()
      if (!id || !state.pending[id]) return { error: "unknown pending change", code: "unknown" }
      delete state.pending[id]
      await saveState(state)
      return { status: "cancelled" }
    },

    async explain() {
      const fresh = await freshLoad()
      const e = fresh.explain!
      const entries = settingsSchemaEntries()
      const entryOf = (path: string) => {
        let best: SettingEntry | undefined
        for (const entry of entries) if ((path === entry.path || path.startsWith(`${entry.path}.`)) && (!best || entry.path.length > best.path.length)) best = entry
        return best
      }
      const settings: SettingsExplanation["settings"][number][] = []
      for (const origin of e.origins) {
        const entry = entryOf(origin.path)
        const actual = rawAt(fresh.raw?.merged, origin.path)
        // Only what differs from the default: a key set to its own default value is not a setting worth listing.
        if (entry && entry.path === origin.path && sameJson(actual, entry.default)) continue
        const secret = entry?.secret === true || isSecretSettingPath(origin.path)
        settings.push({
          path: origin.path,
          ...(origin.hidden || secret ? { hidden: true as const } : { value: origin.value }),
          layer: origin.layer,
          kind: origin.kind,
          ...(origin.file ? { file: origin.file } : {}),
        })
      }
      const loaded = loadedFor(deps.projectDir)
      const changed: string[] = []
      if (loaded) {
        const paths = new Set([...Object.keys(loaded.signatures), ...Object.keys(e.signatures)])
        for (const path of paths) if (loaded.signatures[path] !== e.signatures[path]) changed.push(path)
      }
      const trust = e.project.trust
      return {
        project: {
          ...(e.project.id ? { id: e.project.id } : {}),
          projectless: e.project.projectless,
          ...(e.project.personalFile ? { personalFile: e.project.personalFile } : {}),
          personalExists: e.project.personalExists,
          trust: { mode: trust.mode, state: trust.state, ...(trust.hash ? { hash: trust.hash } : {}), keyCount: trust.keys.length, ignored: trust.ignored, files: trust.files },
        },
        layers: e.layers,
        settings,
        ignored: e.ignored,
        ...(loaded ? { changedSinceLoad: loaded.fingerprint !== e.fingerprint } : {}),
        changed,
      }
    },

    async migrate(input) {
      const legacyTo = (input as { scope?: unknown })?.scope
      if (legacyTo === "project-file" || legacyTo === "personal") return migrateLegacyProject(legacyTo)
      const scope: SettingsScope = scopeOf(input?.scope)
      const source = scope === "global" ? paths.global : paths.local
      if (!(await exists(source))) return { status: "accepted", moved: [], dropped: [], refused: [], skipped: [], note: "nothing to migrate" }
      let raw: Record<string, unknown>
      try {
        raw = parseConfigText(await readConfigText(source), source)
      } catch (error) {
        return { error: error instanceof Error ? error.message : String(error), code: "unparsable" }
      }
      const leaves = leavesOf(raw)
      // Keys apex no longer knows (obsolete names) are dropped, not written.
      const unknown = leaves.filter((leaf) => !settingEntry(leaf.path))
      const known = leaves.filter((leaf) => settingEntry(leaf.path))
      // A secret key with a literal is refused: nothing of it is written or stored, and the old file stays.
      const hasLiteral = (leaf: { path: string; value: unknown }) => literalPaths(leaf.path, leaf.value).length > 0
      const refused = known.filter(hasLiteral).flatMap((leaf) => literalPaths(leaf.path, leaf.value))
      const sensitive = known.filter((leaf) => isSensitiveConfigPath(leaf.path) && !hasLiteral(leaf))
      const free = known.filter((leaf) => !isSensitiveConfigPath(leaf.path))
      const keepSource = refused.length > 0
      const refusedNote = keepSource ? "literal secrets were not moved: replace them with a reference (env:NAME, {env:NAME}, file:PATH) and migrate again" : undefined
      const target = await targetOf(scope)
      const problem = targetProblem(target, input?.createEntry === true)
      if (problem) return problem
      try {
        const freeResolved = await migrationChanges(scope, target, free)
        const write = freeResolved.changes.length > 0 ? await planFor(target, freeResolved.changes.map((change) => ({ path: editPath(change), value: change.value }))) : null
        const dropped = unknown.map((leaf) => leaf.path)
        const movedFree = freeResolved.changes.map((change) => change.path)
        const skippedNote = (skipped: string[]) => (skipped.length > 0 ? "keys the global config already sets were skipped (their old value was overridden anyway; it stays in the .migrated file)" : undefined)
        // Project scope drops sensitive keys with a notice; global scope moves them through the confirm flow.
        if (scope === "project") {
          if (sensitive.length > 0) dropped.push(...sensitive.map((leaf) => leaf.path))
          scheduleWrite(scope, movedFree, write ? [write] : [], keepSource ? [] : [source])
          return {
            status: "accepted",
            moved: movedFree,
            dropped,
            refused,
            skipped: [],
            note: [sensitive.length > 0 ? "sensitive keys are global-only and were dropped: set them in the global scope" : undefined, refusedNote].filter(Boolean).join("; ") || undefined,
          }
        }
        let pending: Record<string, unknown> | null = null
        const sensitiveResolved = await migrationChanges(scope, target, sensitive)
        const skipped = [...freeResolved.skipped, ...sensitiveResolved.skipped]
        if (sensitiveResolved.changes.length > 0) {
          await planFor(target, sensitiveResolved.changes.map((change) => ({ path: editPath(change), value: change.value })))
          // The pending change keeps the old file's leaves: confirm merges them against the files again.
          const created = await createPending({
            scope,
            kind: "migrate",
            changes: sensitive.map((leaf) => ({ path: leaf.path, value: leaf.value })),
            renameAfter: keepSource ? [] : [source],
            createEntry: input?.createEntry === true,
          })
          pending = { pendingID: created.id, nonce: created.nonce, expiresAt: created.expiresAt, changes: await diffOf(sensitiveResolved.changes, scope) }
        }
        scheduleWrite(scope, movedFree, write ? [write] : [], pending || keepSource ? [] : [source])
        return {
          status: pending ? "pending" : "accepted",
          moved: movedFree,
          dropped,
          refused,
          skipped,
          note: [skippedNote(skipped), refusedNote].filter(Boolean).join("; ") || undefined,
          pending,
        }
      } catch (error) {
        const code = error instanceof SettingsWriteError ? error.code : "error"
        return { error: error instanceof Error ? error.message : String(error), code }
      }
    },
  }
}
