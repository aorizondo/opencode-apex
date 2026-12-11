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
 */

import { randomBytes, timingSafeEqual } from "node:crypto"
import { rename, stat } from "node:fs/promises"
import { join } from "node:path"
import {
  apexConfigPaths,
  apexConfigSchema,
  isSensitiveConfigPath,
  OPENCODE_CONFIG_FILES,
  openCodeGlobalDir,
  parseConfigText,
  readApexEntries,
  systemConfigDir,
  type ApexConfigEntry,
} from "./config.js"
import { isSecretSettingPath, settingEntry, settingsSchemaEntries, type SettingEntry } from "./settings-schema.js"
import { commitEdit, locateApexEntry, planEdit, readConfigText, sha256, SettingsWriteError } from "./settings-jsonc.js"

export type SettingsScope = "global" | "project"

/** Promise-based key/value storage (ctx.storage in the plugin; a Map in tests). */
export interface SettingsStorage {
  get(key: string): Promise<unknown>
  set(key: string, value: unknown): Promise<void>
}

export interface SettingsDeps {
  readonly projectDir: string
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
  readonly sensitive: boolean
  readonly secret: boolean
  readonly requiresRestart: boolean
  readonly default: unknown
  /** Raw value as written in the file (never resolved). `<redacted>` for secrets. */
  readonly value: unknown
  readonly redacted?: true
  /** Where the effective value comes from. */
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
}

interface PendingChange {
  readonly path: string
  readonly value: unknown
}

interface Pending {
  readonly id: string
  readonly scope: SettingsScope
  readonly kind: "set" | "migrate"
  readonly changes: PendingChange[]
  /** Deprecated files renamed to `.migrated` once the change is written. */
  readonly renameAfter: string[]
  readonly nonceHash: string
  readonly expiresAt: number
  attempts: number
}

const PENDING_KEY = "apex:settings:pending"
const PENDING_DEFAULT_TTL_MS = 120_000
const MAX_ATTEMPTS = 5

function truthy(value: string | undefined): boolean {
  return /^(1|true|yes|on)$/i.test(value ?? "")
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

/**
 * Reference forms a secret key may hold instead of a literal: env:NAME, {env:NAME}, ${NAME} (expanded by the
 * loader in trusted layers), file:PATH and {file:PATH}. The reference text is shown; the secret never is.
 */
const REFERENCE_FORMS: RegExp[] = [/^env:[A-Za-z_][A-Za-z0-9_]*$/, /^\{env:[A-Za-z_][A-Za-z0-9_]*\}$/, /^\$\{[A-Za-z_][A-Za-z0-9_]*\}$/, /^file:\S.*$/, /^\{file:[^{}]+\}$/]

export type SecretKind = "unset" | "reference" | "literal"

/** A reference, optionally after an auth scheme (`Bearer ${TOKEN}`, `Basic {env:PASS}`). */
export function isReferenceText(value: string): boolean {
  const bare = value.replace(/^(Bearer|Basic|Token) /, "")
  return REFERENCE_FORMS.some((form) => form.test(bare))
}

/** Secret leaves of a raw value: strings only (numbers and booleans are not secret-capable). Paths are key names. */
export function secretLeaves(value: unknown, prefix: string[] = [], out: { path: string; kind: SecretKind; reference?: string }[] = []) {
  if (Array.isArray(value)) {
    value.forEach((item, index) => secretLeaves(item, [...prefix, String(index)], out))
  } else if (isPlainObject(value)) {
    for (const [key, item] of Object.entries(value)) secretLeaves(item, [...prefix, key], out)
  } else if (typeof value === "string") {
    if (value === "") return out
    const path = prefix.join(".")
    if (isReferenceText(value)) out.push({ path, kind: "reference", reference: value })
    else out.push({ path, kind: "literal" })
  }
  return out
}

/**
 * What settings.get may say about a secret key: whether it is set and whether it holds a reference (with its
 * text) or a literal. Never the literal itself.
 */
export function secretSummary(value: unknown): Record<string, unknown> {
  const leaves = secretLeaves(value)
  const kind: SecretKind = leaves.some((leaf) => leaf.kind === "literal") ? "literal" : leaves.some((leaf) => leaf.kind === "reference") ? "reference" : "unset"
  if (isPlainObject(value) || Array.isArray(value)) {
    return { set: leaves.length > 0, kind, entries: leaves.map((leaf) => ({ path: leaf.path, kind: leaf.kind, ...(leaf.reference ? { reference: leaf.reference } : {}) })) }
  }
  const only = leaves[0]
  return { set: leaves.length > 0, kind, ...(only?.reference ? { reference: only.reference } : {}) }
}

/** Literal leaves of a value for a secret key: their paths (never their values). */
function literalPaths(path: string, value: unknown): string[] {
  return secretLeaves(value)
    .filter((leaf) => leaf.kind === "literal")
    .map((leaf) => (leaf.path ? `${path}.${leaf.path}` : path))
}

function requestedPath(path: unknown): string | null {
  return typeof path === "string" && settingEntry(path) ? path : null
}

export interface SettingsService {
  schema(): Promise<Record<string, unknown>>
  get(input: { scope?: SettingsScope }): Promise<Record<string, unknown>>
  set(input: { scope?: SettingsScope; changes?: { path?: unknown; value?: unknown }[] }): Promise<Record<string, unknown>>
  confirm(input: { pendingID?: unknown; nonce?: unknown }): Promise<Record<string, unknown>>
  cancel(input: { pendingID?: unknown }): Promise<Record<string, unknown>>
  migrate(input: { scope?: SettingsScope }): Promise<Record<string, unknown>>
}

export function createSettings(deps: SettingsDeps): SettingsService {
  const env = deps.env ?? process.env
  const now = deps.now ?? (() => Date.now())
  const ttl = deps.pendingTtlMs ?? PENDING_DEFAULT_TTL_MS
  const maxAttempts = deps.maxNonceAttempts ?? MAX_ATTEMPTS
  const schedule = deps.schedule ?? ((job: () => Promise<void>) => void setTimeout(() => void job(), 0))
  const emit = deps.emit ?? (() => undefined)
  const consumed = new Set<string>()
  const paths = apexConfigPaths({ projectDir: deps.projectDir, home: deps.home, configDir: deps.configDir, env })
  const globalDir = openCodeGlobalDir({ home: deps.home, configDir: deps.configDir, env })
  const watcherEnabled = !(truthy(env.OPENCODE_FILEWATCHER_DISABLE) || truthy(env.OPENCODE_DISABLE_FILEWATCHER))
  const systemDir = deps.systemDir === undefined ? systemConfigDir(undefined, env) : deps.systemDir

  /** `reload` when the config watcher is on and no changed key needs a restart; otherwise `restart`. */
  const appliesTo = (paths: string[]): "reload" | "restart" =>
    !watcherEnabled || paths.some((path) => settingEntry(path)?.requiresRestart === true) ? "restart" : "reload"

  const readEntries = () => readApexEntries({ projectDir: deps.projectDir, home: deps.home, configDir: deps.configDir, env, systemDir })

  /** Layers lowest → highest, as loadApexConfig merges them. */
  async function layers(): Promise<Layer[]> {
    const out: Layer[] = []
    const globalFile = await readFileObject(paths.global)
    if (globalFile) out.push({ origin: "opencode-apex.jsonc (deprecated)", file: paths.global, raw: globalFile, trusted: true, deprecated: true, readOnly: false, project: false })
    for (const entry of await readEntries()) out.push(entryLayer(entry))
    const localFile = await readFileObject(paths.local)
    if (localFile) out.push({ origin: "opencode-apex.jsonc (deprecated)", file: paths.local, raw: localFile, trusted: false, deprecated: true, readOnly: false, project: true })
    return out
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

  /** The file a scope writes to. Global: the global apex entry. Project: the project's own apex entry, or a new one. */
  async function targetOf(scope: SettingsScope): Promise<Target> {
    if (scope === "global") {
      for (const name of OPENCODE_CONFIG_FILES) {
        const file = join(globalDir, name)
        const location = locateApexEntry(await readConfigText(file))
        if (location) return { file, pkg: location.pkg, createIfMissing: false }
      }
      return { file: join(globalDir, "opencode.json"), pkg: "opencode-apex", createIfMissing: true }
    }
    const own = [join(deps.projectDir, "opencode.json"), join(deps.projectDir, "opencode.jsonc"), join(deps.projectDir, ".opencode", "opencode.json"), join(deps.projectDir, ".opencode", "opencode.jsonc")]
    let found: Target | null = null
    for (const file of own) {
      const location = locateApexEntry(await readConfigText(file))
      if (location) found = { file, pkg: location.pkg, createIfMissing: false }
    }
    if (found) return found
    const global = await targetOf("global")
    return { file: join(deps.projectDir, ".opencode", "opencode.jsonc"), pkg: global.pkg, createIfMissing: true }
  }

  /** Plans the edit of a target file: the new text and the hash of the text it was made from. */
  async function planFor(target: Target, changes: { path: string[]; value: unknown }[]) {
    const before = await readConfigText(target.file)
    const after = planEdit(before, {
      changes,
      pluginPackage: target.pkg,
      createIfMissing: target.createIfMissing,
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
          if (await exists(file)) await rename(file, `${file}.migrated`)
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
  async function diffOf(changes: PendingChange[]): Promise<Record<string, unknown>[]> {
    const all = await layers()
    return changes.map((change) => {
      const setting = settingEntry(change.path)!
      const secret = isSecretSettingPath(change.path)
      const current = effective(all, change.path, setting.sensitive)
      return {
        path: change.path,
        from: secret ? secretSummary(current ? current.value : undefined) : (current ? current.value : setting.default),
        to: secret ? secretSummary(change.value) : change.value,
        sensitive: setting.sensitive,
        applies: appliesTo([change.path]),
      }
    })
  }

  /** Winning raw value of a path. Sensitive paths count only from trusted layers. */
  function effective(all: Layer[], path: string, sensitive: boolean): { value: unknown; layer: Layer; ignored: Layer[] } | null {
    let winner: { value: unknown; layer: Layer } | null = null
    const ignored: Layer[] = []
    for (const layer of all) {
      const value = rawAt(layer.raw, path)
      if (value === undefined) continue
      if (sensitive && !layer.trusted) {
        ignored.push(layer)
        continue
      }
      winner = { value, layer }
    }
    return winner ? { ...winner, ignored } : null
  }

  return {
    async schema() {
      return {
        entries: settingsSchemaEntries(),
        sections: [...new Set(settingsSchemaEntries().map((entry) => entry.section))],
        watcher: { enabled: watcherEnabled, applies: watcherEnabled ? "reload" : "restart" },
        files: { global: paths.global, local: paths.local },
      }
    },

    async get(input) {
      const scope: SettingsScope = input?.scope === "project" ? "project" : "global"
      const all = await layers()
      const target = await targetOf(scope)
      const entries: SettingsEntryView[] = settingsSchemaEntries().map((setting) => {
        const hit = effective(all, setting.path, setting.sensitive)
        const secret = setting.secret
        const readOnlyScope = setting.sensitive && scope === "project"
        const readOnly = Boolean(hit?.layer.readOnly) || readOnlyScope
        const readOnlyReason = hit?.layer.readOnlyReason ?? (readOnlyScope ? "sensitive: global scope only" : undefined)
        const winnerDeprecated = hit?.layer.deprecated === true
        const others = all.filter((layer) => !layer.deprecated && rawAt(layer.raw, setting.path) !== undefined)
        const ignoredFrom = hit?.ignored.filter((layer) => layer.project).map((layer) => layer.file)
        const view: SettingsEntryView = {
          path: setting.path,
          section: setting.section,
          type: setting.type,
          sensitive: setting.sensitive,
          secret,
          requiresRestart: setting.requiresRestart,
          default: setting.default,
          value: secret ? secretSummary(hit?.value) : hit ? hit.value : setting.default,
          ...(secret ? { redacted: true as const } : {}),
          origin: hit ? hit.layer.origin : "default",
          ...(hit && hit.layer.file ? { file: hit.layer.file } : {}),
          ...(winnerDeprecated && others.length > 0 ? { overriddenBy: hit!.layer.file } : {}),
          readOnly,
          ...(readOnlyReason && readOnly ? { readOnlyReason } : {}),
          ...(ignoredFrom && ignoredFrom.length > 0 ? { ignoredFrom } : {}),
        }
        return view
      })
      return {
        scope,
        target: { file: target.file, pkg: target.pkg, exists: await exists(target.file), createIfMissing: target.createIfMissing },
        deprecated: { global: (await readFileObject(paths.global)) ? paths.global : null, local: (await readFileObject(paths.local)) ? paths.local : null },
        watcher: { enabled: watcherEnabled, applies: watcherEnabled ? "reload" : "restart" },
        entries,
      }
    },

    async set(input) {
      const scope: SettingsScope = input?.scope === "project" ? "project" : "global"
      const list = Array.isArray(input?.changes) ? input.changes : []
      if (list.length === 0) return { error: "no changes", code: "empty" }
      const seen = new Set<string>()
      const changes: PendingChange[] = []
      for (const change of list) {
        const path = requestedPath(change?.path)
        if (!path) return { error: `unknown setting: ${String(change?.path)}`, code: "unknown" }
        if (seen.has(path)) return { error: `duplicate setting: ${path}`, code: "duplicate" }
        seen.add(path)
        changes.push({ path, value: change.value === null ? undefined : change.value })
      }
      const sensitive = changes.filter((change) => settingEntry(change.path)!.sensitive)
      const free = changes.filter((change) => !settingEntry(change.path)!.sensitive)
      if (scope === "project" && sensitive.length > 0) {
        return { error: "sensitive settings are global-only: change them in the global scope", code: "sensitive-project", paths: sensitive.map((change) => change.path) }
      }
      const literal = changes.flatMap((change) => (isSecretSettingPath(change.path) ? literalPaths(change.path, change.value) : []))
      if (literal.length > 0) {
        return {
          error: "secret keys take references only (env:NAME, {env:NAME}, ${NAME}, file:PATH, {file:PATH}): literal secrets are refused",
          code: "literal-secret",
          paths: literal,
        }
      }
      const target = await targetOf(scope)
      let write: { file: string; expectedHash: string; after: string } | null = null
      try {
        if (free.length > 0) write = await planFor(target, free.map((change) => ({ path: change.path.split("."), value: change.value })))
        if (sensitive.length > 0) {
          // Plan once now so an invalid value is refused before a nonce is issued.
          await planFor(target, sensitive.map((change) => ({ path: change.path.split("."), value: change.value })))
        }
      } catch (error) {
        const code = error instanceof SettingsWriteError ? error.code : "error"
        return { error: error instanceof Error ? error.message : String(error), code }
      }
      let pending: Record<string, unknown> | null = null
      if (sensitive.length > 0) {
        const created = await createPending({ scope, kind: "set", changes: sensitive, renameAfter: [] })
        pending = {
          pendingID: created.id,
          nonce: created.nonce,
          expiresAt: created.expiresAt,
          changes: await diffOf(sensitive),
          note: "confirm with settings.confirm; the nonce is returned only in this reply",
        }
      }
      if (write) scheduleWrite(scope, free.map((change) => change.path), [write], [])
      return {
        status: pending ? "pending" : "accepted",
        accepted: free.map((change) => change.path),
        applies: appliesTo(free.map((change) => change.path).concat(sensitive.map((change) => change.path))),
        pending,
      }
    },

    async confirm(input) {
      const id = typeof input?.pendingID === "string" ? input.pendingID : ""
      const nonce = typeof input?.nonce === "string" ? input.nonce : ""
      if (!id || !nonce) return { error: "missing pendingID or nonce", code: "missing" }
      if (consumed.has(id)) return { error: "unknown or already used pending change", code: "unknown" }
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
      // Single use: consumed before anything is written.
      delete state.pending[id]
      consumed.add(id)
      await saveState(state)
      try {
        const target = await targetOf(pending.scope)
        const write = await planFor(target, pending.changes.map((change) => ({ path: change.path.split("."), value: change.value })))
        scheduleWrite(pending.scope, pending.changes.map((change) => change.path), [write], pending.renameAfter)
      } catch (error) {
        const code = error instanceof SettingsWriteError ? error.code : "error"
        return { error: error instanceof Error ? error.message : String(error), code }
      }
      return { status: "accepted", changed: pending.changes.map((change) => change.path), applies: appliesTo(pending.changes.map((change) => change.path)) }
    },

    async cancel(input) {
      const id = typeof input?.pendingID === "string" ? input.pendingID : ""
      const state = await loadState()
      if (!id || !state.pending[id]) return { error: "unknown pending change", code: "unknown" }
      delete state.pending[id]
      await saveState(state)
      return { status: "cancelled" }
    },

    async migrate(input) {
      const scope: SettingsScope = input?.scope === "project" ? "project" : "global"
      const source = scope === "global" ? paths.global : paths.local
      if (!(await exists(source))) return { status: "accepted", moved: [], dropped: [], refused: [], note: "nothing to migrate" }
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
      const hasLiteral = (leaf: { path: string; value: unknown }) => isSecretSettingPath(leaf.path) && literalPaths(leaf.path, leaf.value).length > 0
      const refused = known.filter(hasLiteral).flatMap((leaf) => literalPaths(leaf.path, leaf.value))
      const sensitive = known.filter((leaf) => isSensitiveConfigPath(leaf.path) && !hasLiteral(leaf))
      const free = known.filter((leaf) => !isSensitiveConfigPath(leaf.path))
      const keepSource = refused.length > 0
      const refusedNote = keepSource ? "literal secrets were not moved: replace them with a reference (env:NAME, {env:NAME}, file:PATH) and migrate again" : undefined
      const target = await targetOf(scope)
      try {
        const freeChanges = free.map((leaf) => ({ path: leaf.path.split("."), value: leaf.value }))
        const write = freeChanges.length > 0 ? await planFor(target, freeChanges) : null
        const dropped = unknown.map((leaf) => leaf.path)
        // Project scope drops sensitive keys with a notice; global scope moves them through the confirm flow.
        if (scope === "project") {
          if (sensitive.length > 0) dropped.push(...sensitive.map((leaf) => leaf.path))
          scheduleWrite(scope, free.map((leaf) => leaf.path), write ? [write] : [], keepSource ? [] : [source])
          return {
            status: "accepted",
            moved: free.map((leaf) => leaf.path),
            dropped,
            refused,
            note: [sensitive.length > 0 ? "sensitive keys are global-only and were dropped: set them in the global scope" : undefined, refusedNote].filter(Boolean).join("; ") || undefined,
          }
        }
        let pending: Record<string, unknown> | null = null
        if (sensitive.length > 0) {
          const changes = sensitive.map((leaf) => ({ path: leaf.path, value: leaf.value }))
          await planFor(target, changes.map((change) => ({ path: change.path.split("."), value: change.value })))
          const created = await createPending({ scope, kind: "migrate", changes, renameAfter: keepSource ? [] : [source] })
          pending = { pendingID: created.id, nonce: created.nonce, expiresAt: created.expiresAt, changes: await diffOf(changes) }
        }
        scheduleWrite(scope, free.map((leaf) => leaf.path), write ? [write] : [], pending || keepSource ? [] : [source])
        return { status: pending ? "pending" : "accepted", moved: free.map((leaf) => leaf.path), dropped, refused, note: refusedNote, pending }
      } catch (error) {
        const code = error instanceof SettingsWriteError ? error.code : "error"
        return { error: error instanceof Error ? error.message : String(error), code }
      }
    },
  }
}

