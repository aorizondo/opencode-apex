/**
 * apex · settings page in the desktop app's Settings (GUI experimental). One SettingsPage, id "apex".
 *
 *   - Rows come from `settings.get` of the routed session's directory (docs/SETTINGS.md); the search entries come
 *     from `settings.schema`. Each row's id is its setting path, which search reveals.
 *   - Free keys are saved on change (`settings.set`); the reply says `applies` (reload or restart).
 *   - Sensitive keys (global scope only) return `pending` with a nonce. The confirm dialog holds the nonce in its
 *     closure only, calls `settings.confirm` or `settings.cancel`, and nothing else keeps it. The confirmation is
 *     UX against stray clicks, not a security boundary (docs/SETTINGS.md, B3).
 *   - Secret keys show whether they are set and take references only (no password field).
 *   - Credentials: the list from `cred.list` (metadata only). Add, edit and remove need the agent's session, so the
 *     page tells the person to ask the agent: no value or approval passes through the page.
 *   - Callbacks: list, create (name only) and delete after a confirm.
 *
 * The pure logic is in client/settings-model.ts. RPC goes through the session's server with its location.
 */

import { createEffect, createSignal, For, on, Show, type Accessor } from "solid-js"
import type { Context, MountedSession, SettingsPage } from "@opencode/plugin/gui"
import { UI_RPC_DEFINITION } from "../rpc-ui.js"
import {
  appliesNote,
  badgeFor,
  callbackCreateInput,
  callbackNameProblem,
  callbackRows,
  canConfirm,
  controlOf,
  credRows,
  diffLines,
  draftOf,
  errorOf,
  entryChange,
  groupSettings,
  IDLE,
  isRpcUnavailable,
  isKeyedSecret,
  isRetryable,
  migrateBannerVisible,
  MODULE_UI_NOTICE,
  migrateScopeFor,
  overrideNote,
  parseDraft,
  pendingOf,
  reducePending,
  readOnlyOf,
  RPC_UNAVAILABLE_TYPES,
  searchEntries,
  secretEntries,
  secretSummary,
  type CallbackRow,
  type CredRow,
  type DeprecatedFiles,
  type PendingEvent,
  type PendingReview,
  type PendingState,
  type SettingRow,
  type SettingsScope,
} from "./settings-model.js"

/** Calls a method of the apex-ui namespace on the session's server, in the session's directory. Never throws. */
type Call = (method: string, input: Record<string, unknown>) => Promise<any>

function callerOf(session: MountedSession): Call {
  const location = session.location
  const rpc = session.server.client.rpc(UI_RPC_DEFINITION) as unknown as Record<
    string,
    (input: unknown, options: { location: unknown }) => Promise<unknown>
  >
  return async (method, input) => {
    if (!location) return { error: "the project is not loaded yet", code: "location" }
    try {
      return (await rpc[method]!(input, { location })) ?? {}
    } catch (error) {
      // The client throws `{ type, message }` (not an Error). Keep the type of an unregistered RPC: the page tells the
      // person to turn on modules.ui instead of failing on every row.
      const thrown = error as { type?: unknown; message?: unknown } | null
      const type = typeof thrown?.type === "string" && RPC_UNAVAILABLE_TYPES.includes(thrown.type) ? thrown.type : "rpc"
      const message = error instanceof Error ? error.message : typeof thrown?.message === "string" ? thrown.message : String(error)
      return { error: message, code: type }
    }
  }
}

/** The nonce of a pending reply. Read here, handed only to the confirm dialog. */
function nonceOf(reply: any): string {
  return typeof reply?.pending?.nonce === "string" ? reply.pending.nonce : ""
}

/** Loads settings.schema into the search source. Called from setup when a session is routed. */
export async function loadSettingsSchema(session: MountedSession, set: (rows: SettingRow[]) => void): Promise<void> {
  const reply = await callerOf(session)("settings.schema", {})
  if (!errorOf(reply) && Array.isArray(reply.entries)) set(reply.entries as SettingRow[])
}

interface RowState {
  readonly error?: string
  readonly conflict?: boolean
  readonly note?: string
}

const BANNER_KEY = "apex-settings-migrate-banner-dismissed"

function bannerDismissed(): boolean {
  try {
    return globalThis.localStorage?.getItem(BANNER_KEY) === "1"
  } catch {
    return false
  }
}

function dismissBanner(): void {
  try {
    globalThis.localStorage?.setItem(BANNER_KEY, "1")
  } catch {
    // Storage is unavailable: the banner comes back next time, which is harmless.
  }
}

const LINE = { display: "flex", gap: "6px", "align-items": "center", "flex-wrap": "wrap" } as const
const BOX = { display: "flex", "flex-direction": "column", gap: "6px" } as const
const BADGE = { display: "inline-block", padding: "0 6px", "border-radius": "4px", border: "1px solid currentColor", "font-size": "11px" } as const

/** Credentials and callbacks are not settings, but they sit in their own sections. */
const CRED_NOTE =
  "Add, edit or remove a credential by asking the agent, for example: “add a credential for NAME”. The password is typed in the form that opens, never on this page. Removing asks you to approve it."

/** One setting row: control for its type, origin badge, overrides, read-only state, secret summary, errors. */
function SettingRowView(props: {
  ctx: Context
  row: SettingRow
  scope: SettingsScope
  deprecated: DeprecatedFiles | undefined
  state: RowState | undefined
  save: (row: SettingRow, value: unknown) => void
  /** One value of a keyed secret (a header, an environment variable): a reference, or null to remove it. */
  saveEntry: (row: SettingRow, key: string[], value: string | null) => void
  migrate: (scope: SettingsScope) => void
  reload: () => void
}) {
  const ui = props.ctx.ui
  const control = () => controlOf(props.row)
  const keyed = () => isKeyedSecret(props.row)
  const access = () => readOnlyOf(props.row, props.scope)
  const badge = () => badgeFor(props.row.origin)
  const current = () => props.row.value ?? props.row.default
  const [text, setText] = createSignal(draftOf(props.row))
  const [local, setLocal] = createSignal<string | undefined>(undefined)
  createEffect(on(() => props.row.value, () => setText(draftOf(props.row))))

  const commit = (raw: string) => {
    const parsed = parseDraft(props.row, raw)
    if (!parsed.ok) { setLocal(parsed.message); return }
    setLocal(undefined)
    props.save(props.row, parsed.value)
  }

  // Keyed secrets (headers, environment, MCP servers): one draft per value, edited and cleared one by one.
  const [drafts, setDrafts] = createSignal<Record<string, string>>({})
  const [newName, setNewName] = createSignal("")
  const [newRef, setNewRef] = createSignal("")
  const draftFor = (label: string) => drafts()[label] ?? ""
  const commitEntry = (key: string[], text: string) => {
    const change = entryChange(props.row.path, key, text)
    if (!change) { setLocal("references only: env:NAME, {env:NAME}, ${NAME}, file:PATH or {file:PATH}, optionally after Bearer, Basic or Token"); return }
    setLocal(undefined)
    props.saveEntry(props.row, change.key, change.value)
    setDrafts((prev) => ({ ...prev, [key.join(".")]: "" }))
  }
  const flatRecord = () => props.row.path !== "extras.mcp"
  const addEntry = () => {
    const name = newName().trim()
    if (name === "") { setLocal("a name is required"); return }
    const change = entryChange(props.row.path, [name], newRef())
    if (!change || change.value === null) { setLocal("references only: env:NAME, {env:NAME}, ${NAME}, file:PATH or {file:PATH}, optionally after Bearer, Basic or Token"); return }
    setLocal(undefined)
    props.saveEntry(props.row, change.key, change.value)
    setNewName("")
    setNewRef("")
  }

  return (
    <ui.SettingsRow id={props.row.path} title={props.row.path} description={props.row.description}>
      <div style={{ ...BOX, opacity: access().readOnly ? 0.55 : 1 }}>
        <div style={LINE}>
          <span style={BADGE} data-tone={badge().tone}>
            {badge().label}
          </span>
          <Show when={props.row.requiresRestart}>
            <span class="apex-plan-muted">restart needed</span>
          </Show>
          <Show when={props.row.sensitive}>
            <span class="apex-plan-muted">asks to confirm</span>
          </Show>
        </div>

        <Show when={control() === "switch"}>
          <ui.Switch
            label={props.row.path}
            hideLabel
            checked={current() === true}
            disabled={access().readOnly}
            onChange={(checked) => props.save(props.row, checked)}
          />
        </Show>

        <Show when={control() === "select"}>
          <ui.Select
            label={props.row.path}
            options={(props.row.values ?? []).map((value) => ({ value, label: value }))}
            value={String(current() ?? "")}
            disabled={access().readOnly}
            onChange={(value) => props.save(props.row, value)}
          />
        </Show>

        <Show when={(control() === "text" || control() === "list" || control() === "reference") && !keyed()}>
          <div style={LINE}>
            <ui.TextInput
              label={props.row.path}
              type="text"
              value={text()}
              placeholder={control() === "reference" ? "env:NAME" : control() === "list" ? "comma separated or JSON" : String(props.row.default ?? "")}
              disabled={access().readOnly}
              invalid={local() !== undefined}
              onInput={setText}
              onSubmit={commit}
            />
            <ui.Button size="small" variant="submit" disabled={access().readOnly} onClick={() => commit(text())}>
              Save
            </ui.Button>
          </div>
        </Show>

        <Show when={keyed()}>
          <div style={BOX}>
            <For each={secretEntries(props.row.value)} fallback={<span class="apex-plan-muted">no secret values set</span>}>
              {(entry) => (
                <div style={LINE}>
                  <code>{entry.label}</code>
                  <span class="apex-plan-muted">{entry.kind === "literal" ? "literal, replace with a reference" : (entry.reference ?? "reference")}</span>
                  <ui.TextInput
                    label={`${props.row.path} ${entry.label}`}
                    type="text"
                    value={draftFor(entry.key.join("."))}
                    placeholder="env:NAME"
                    disabled={access().readOnly}
                    onInput={(value) => setDrafts((prev) => ({ ...prev, [entry.key.join(".")]: value }))}
                    onSubmit={(value) => commitEntry(entry.key, value)}
                  />
                  <ui.Button size="small" variant="submit" disabled={access().readOnly} onClick={() => commitEntry(entry.key, draftFor(entry.key.join(".")))}>
                    Save
                  </ui.Button>
                  <ui.Button size="small" variant="ghost" disabled={access().readOnly} onClick={() => props.saveEntry(props.row, entry.key, null)}>
                    Clear
                  </ui.Button>
                </div>
              )}
            </For>
            <Show when={flatRecord()}>
              <div style={LINE}>
                <ui.TextInput label={`${props.row.path} name`} type="text" value={newName()} placeholder="name" disabled={access().readOnly} onInput={setNewName} />
                <ui.TextInput label={`${props.row.path} reference`} type="text" value={newRef()} placeholder="env:NAME" disabled={access().readOnly} onInput={setNewRef} onSubmit={addEntry} />
                <ui.Button size="small" variant="submit" disabled={access().readOnly} onClick={addEntry}>
                  Add
                </ui.Button>
              </div>
            </Show>
          </div>
        </Show>

        <Show when={props.row.secret}>
          <p class="apex-plan-muted">
            {secretSummary(props.row.value)}. References only: env:NAME, {"{env:NAME}"}, ${"{NAME}"}, file:PATH, {"{file:PATH}"}, or after Bearer, Basic
            or Token. A literal value is refused. {keyed() && !flatRecord() ? "New MCP servers are added in opencode.json." : ""}
          </p>
        </Show>

        <Show when={props.row.queryStripped}>
          <p class="apex-plan-muted">The query string and password of this URL are hidden. Put a token in it as a reference, for example ?token=${"{NAME}"}.</p>
        </Show>

        <Show when={overrideNote(props.row)}>
          {(note) => (
            <div style={LINE}>
              <span class="apex-plan-muted">{note()}</span>
              <ui.Button size="small" variant="ghost" onClick={() => props.migrate(migrateScopeFor(props.row, props.deprecated ?? { global: null, local: null }))}>
                move to opencode.json
              </ui.Button>
            </div>
          )}
        </Show>

        <Show when={access().readOnly}>
          <p class="apex-plan-muted">read-only: {access().reason ?? "managed by another source"}</p>
        </Show>

        <Show when={local()}>{(message) => <p class="apex-plan-error">{message()}</p>}</Show>
        <Show when={props.state?.error}>
          {(message) => (
            <div style={LINE}>
              <p class="apex-plan-error">{message()}</p>
              <Show when={props.state?.conflict}>
                <ui.Button size="small" variant="ghost" icon="refresh" onClick={() => props.reload()}>
                  Reload
                </ui.Button>
              </Show>
            </div>
          )}
        </Show>
        <Show when={props.state?.note}>{(note) => <p class="apex-plan-muted">{appliesNote(note())}</p>}</Show>
      </div>
    </ui.SettingsRow>
  )
}

/** Confirm dialog of a pending sensitive change. The nonce lives only in this closure. */
function ConfirmDialog(props: {
  ctx: Context
  review: PendingReview
  nonce: string
  call: Call
  state: Accessor<PendingState>
  send: (event: PendingEvent) => void
  done: () => void
}) {
  const ui = props.ctx.ui
  const [error, setError] = createSignal<string | undefined>(undefined)
  // `busy` is true only while a request is in flight. A retryable failure clears it, so Confirm can be pressed again.
  const [busy, setBusy] = createSignal(false)
  const [final, setFinal] = createSignal(false)

  const confirm = async () => {
    if (busy() || final()) return
    if (!canConfirm(props.state(), Date.now())) { setError("this change expired: change the value again"); setFinal(true); return }
    setBusy(true)
    setError(undefined)
    props.send({ type: "confirm" })
    const reply = await props.call("settings.confirm", { pendingID: props.review.pendingID, nonce: props.nonce })
    const err = errorOf(reply)
    if (err) {
      props.send({ type: "failed", code: err.code })
      setError(isRetryable(err.code) ? `${err.message}. Press Confirm to try again, or Cancel.` : err.code === "create-entry" ? `${err.message}. Close this, turn on "Create the apex entry" and save again.` : `${err.message}. Close this and change the value again.`)
      setFinal(!isRetryable(err.code))
      setBusy(false)
      return
    }
    props.send({ type: "confirmed" })
    props.done()
  }

  const cancel = () => {
    if (busy()) return
    props.send({ type: "cancel" })
    void props.call("settings.cancel", { pendingID: props.review.pendingID }).catch(() => undefined)
    props.done()
  }

  return (
    <div style={BOX}>
      <strong>Confirm the change</strong>
      <For each={diffLines(props.review.changes)}>{(line) => <code>{line}</code>}</For>
      <p class="apex-plan-muted">
        This confirmation guards against stray clicks. It is not a security boundary: anyone with the server password can apply a change too.
        Expires at {new Date(props.review.expiresAt).toLocaleTimeString()}.
      </p>
      <Show when={error()}>{(message) => <p class="apex-plan-error">{message()}</p>}</Show>
      <div style={LINE}>
        <ui.Button size="small" variant="submit" disabled={busy() || final()} onClick={() => void confirm()}>
          Confirm
        </ui.Button>
        <ui.Button size="small" variant="ghost" disabled={busy()} onClick={cancel}>
          {final() ? "Close" : "Cancel"}
        </ui.Button>
      </div>
    </div>
  )
}

interface TargetInfo {
  readonly file: string
  readonly pkg: string
  readonly exists: boolean
  readonly createIfMissing: boolean
  readonly needsCreateOk?: boolean
  readonly refused?: { readonly code: string; readonly message: string }
}

/** The text after a migrate: what moved, what was dropped or refused, and the keys skipped because a higher source sets them. */
function migrateNotice(reply: any): string {
  const count = (list: unknown) => (Array.isArray(list) ? list.length : 0)
  const skipped = Array.isArray(reply.skipped) ? (reply.skipped as string[]) : []
  return [
    `migrated ${count(reply.moved)} keys, dropped ${count(reply.dropped)}`,
    count(reply.refused) ? `refused ${count(reply.refused)} literal secret(s): replace them with references and migrate again` : "",
    skipped.length ? `skipped ${skipped.length} key(s) the global config already sets, so their value does not change (${skipped.slice(0, 8).join(", ")}${skipped.length > 8 ? ", …" : ""}); the old values stay in the .migrated file` : "",
  ]
    .filter(Boolean)
    .join("; ")
}

/** The whole page: scope, one-time migrate banner, setting sections, credentials and callbacks. */
function ApexSettings(props: { ctx: Context }) {
  const ui = props.ctx.ui
  const [scope, setScope] = createSignal<SettingsScope>("global")
  const [rows, setRows] = createSignal<SettingRow[]>([])
  const [deprecated, setDeprecated] = createSignal<DeprecatedFiles | undefined>(undefined)
  const [target, setTarget] = createSignal<TargetInfo | undefined>(undefined)
  // The person's OK to create a first apex entry (only asked when no config has one).
  const [allowCreate, setAllowCreate] = createSignal(false)
  const [loadError, setLoadError] = createSignal<string | undefined>(undefined)
  const [notice, setNotice] = createSignal<string | undefined>(undefined)
  const [rowState, setRowState] = createSignal<Record<string, RowState>>({})
  const [pending, setPending] = createSignal<PendingState>(IDLE)
  const [dismissed, setDismissed] = createSignal(bannerDismissed())
  const [creds, setCreds] = createSignal<CredRow[]>([])
  const [callbacks, setCallbacks] = createSignal<CallbackRow[]>([])
  const [newName, setNewName] = createSignal("")
  const [callbackError, setCallbackError] = createSignal<string | undefined>(undefined)

  const send = (event: PendingEvent) => setPending((state) => reducePending(state, event))
  const markRow = (path: string, patch: RowState) => setRowState((prev) => ({ ...prev, [path]: { ...prev[path], ...patch } }))
  const routed = () => props.ctx.sessions.current()

  async function refresh(): Promise<void> {
    const session = routed()
    if (!session) { setLoadError("open a project session: the settings are read from its directory"); return }
    const call = callerOf(session)
    const reply = await call("settings.get", { scope: scope() })
    if (isRpcUnavailable(reply)) { setRows([]); setLoadError(MODULE_UI_NOTICE); return }
    const err = errorOf(reply)
    if (err) { setLoadError(err.message); return }
    setLoadError(undefined)
    setRows(reply.entries ?? [])
    setDeprecated(reply.deprecated)
    setTarget(reply.target)
    const [credReply, callbackReply] = await Promise.all([call("cred.list", {}), call("callbacks.list", {})])
    setCreds(credRows(credReply.entries ?? []))
    setCallbacks(callbackRows(callbackReply.callbacks ?? []))
  }

  /** Opens the confirm dialog for a pending reply. The nonce goes into the dialog only. */
  function openConfirm(review: PendingReview, nonce: string, call: Call): void {
    send({ type: "pending", pendingID: review.pendingID, expiresAt: review.expiresAt })
    props.ctx.dialogs.open((dialog) => (
      <ConfirmDialog
        ctx={props.ctx}
        review={review}
        nonce={nonce}
        call={call}
        state={pending}
        send={send}
        done={() => {
          dialog.close()
          void refresh()
        }}
      />
    ))
  }

  function handleWrite(path: string, reply: any, call: Call): void {
    const err = errorOf(reply)
    if (err) { markRow(path, { error: err.message, conflict: err.conflict }); return }
    const review = pendingOf(reply)
    if (review) { openConfirm(review, nonceOf(reply), call); return }
    markRow(path, { note: reply.applies })
    setTimeout(() => void refresh(), 400)
  }

  async function save(row: SettingRow, value: unknown): Promise<void> {
    const session = routed()
    if (!session) { markRow(row.path, { error: "open a project session first" }); return }
    markRow(row.path, { error: undefined, conflict: undefined, note: undefined })
    const call = callerOf(session)
    handleWrite(row.path, await call("settings.set", { scope: scope(), createEntry: allowCreate(), changes: [{ path: row.path, value }] }), call)
  }

  /** One value of a keyed secret (a header, an environment variable). The row shows the result. */
  async function saveEntry(row: SettingRow, key: string[], value: string | null): Promise<void> {
    const session = routed()
    if (!session) { markRow(row.path, { error: "open a project session first" }); return }
    markRow(row.path, { error: undefined, conflict: undefined, note: undefined })
    const call = callerOf(session)
    handleWrite(row.path, await call("settings.set", { scope: scope(), createEntry: allowCreate(), changes: [{ path: row.path, key, value }] }), call)
  }

  async function migrate(migrateScope: SettingsScope): Promise<void> {
    const session = routed()
    if (!session) { setNotice("open a project session first"); return }
    const call = callerOf(session)
    const reply = await call("settings.migrate", { scope: migrateScope, createEntry: allowCreate() })
    const err = errorOf(reply)
    if (err) { setNotice(`migrate: ${err.message}`); return }
    const review = pendingOf(reply)
    setNotice(migrateNotice(reply))
    if (review) { openConfirm(review, nonceOf(reply), call); return }
    void refresh()
  }

  async function createCallback(): Promise<void> {
    const problem = callbackNameProblem(newName())
    if (problem) { setCallbackError(problem); return }
    const session = routed()
    if (!session) { setCallbackError("open a project session first"); return }
    const reply = await callerOf(session)("callbacks.create", callbackCreateInput(newName()))
    const err = errorOf(reply)
    if (err) { setCallbackError(err.message); return }
    setCallbackError(undefined)
    setNewName("")
    setNotice(`callback created${reply.secretFile ? `; secret file: ${reply.secretFile}` : ""}`)
    void refresh()
  }

  async function deleteCallback(callback: CallbackRow): Promise<void> {
    const ok = await props.ctx.dialogs.confirm({
      title: `Delete callback ${callback.name}?`,
      description: "Its URL stops accepting messages.",
      confirm: "Delete",
      danger: true,
    })
    if (!ok) return
    const session = routed()
    if (!session) return
    const reply = await callerOf(session)("callbacks.delete", { idOrName: callback.id })
    const err = errorOf(reply)
    if (err) { setNotice(`delete: ${err.message}`); return }
    void refresh()
  }

  // Loads when a session with a location is routed; changing the session reloads.
  const key = () => {
    const session = routed()
    return session?.location ? session.id : undefined
  }
  createEffect(on(key, (value) => value !== undefined && void refresh()))

  const groups = () => groupSettings(rows())

  return (
    <ui.SettingsLayout
      title="apex"
      description="apex settings. Free keys apply on save; sensitive keys ask you to confirm. Values are read from the routed project."
    >
      <>
      <ui.SettingsSection title="Scope">
        <ui.SettingsRow id="apex-scope" title="Scope" description="Global: your opencode.json. This project: the project's own file. Sensitive keys are global only.">
          <ui.Select
            label="Scope"
            options={[
              { value: "global", label: "Global" },
              { value: "project", label: "This project" },
            ]}
            value={scope()}
            onChange={(value) => {
              setScope(value)
              // The OK to create a first apex entry belongs to one scope's target: ask again after a switch.
              setAllowCreate(false)
              void refresh()
            }}
          />
        </ui.SettingsRow>
        <Show when={target()?.refused}>
          {(refused) => <p class="apex-plan-error">{refused().message}</p>}
        </Show>
        <Show when={target()?.needsCreateOk}>
          <ui.SettingsRow
            id="apex-create-entry"
            title="Create the apex entry"
            description={`No OpenCode config has an apex entry yet. The first save creates one in ${target()?.file ?? "the config file"} (package ${target()?.pkg ?? "opencode-apex"}). Allow it to save.`}
          >
            <ui.Switch label="Create the apex entry" hideLabel checked={allowCreate()} onChange={(checked) => setAllowCreate(checked)} />
          </ui.SettingsRow>
        </Show>
      </ui.SettingsSection>

      <Show when={migrateBannerVisible(deprecated(), dismissed())}>
        <ui.SettingsSection title="Deprecated opencode-apex.jsonc found">
          <ui.SettingsRow
            id="apex-migrate"
            title="Move it into opencode.json"
            description="apex still reads the old file, but it is deprecated. Migrating moves its keys into the apex entry and renames the file to .migrated. Sensitive keys go through the confirmation."
          >
            <div style={LINE}>
              <Show when={deprecated()?.global}>
                <ui.Button size="small" variant="submit" onClick={() => void migrate("global")}>
                  Migrate global file
                </ui.Button>
              </Show>
              <Show when={deprecated()?.local}>
                <ui.Button size="small" variant="submit" onClick={() => void migrate("project")}>
                  Migrate project file
                </ui.Button>
              </Show>
              <ui.Button
                size="small"
                variant="ghost"
                onClick={() => {
                  dismissBanner()
                  setDismissed(true)
                }}
              >
                Dismiss
              </ui.Button>
            </div>
          </ui.SettingsRow>
        </ui.SettingsSection>
      </Show>

      <Show when={loadError()}>{(message) => <p class="apex-plan-error">{message()}</p>}</Show>
      <Show when={notice()}>{(message) => <p class="apex-plan-muted">{message()}</p>}</Show>

      <For each={groups()}>
        {(group) => (
          <ui.SettingsSection title={group.title}>
            <>
            <For each={group.rows}>
              {(row) => (
                <SettingRowView
                  ctx={props.ctx}
                  row={row}
                  scope={scope()}
                  deprecated={deprecated()}
                  state={rowState()[row.path]}
                  save={(row, value) => void save(row, value)}
                  saveEntry={(row, key, value) => void saveEntry(row, key, value)}
                  migrate={(migrateScope) => void migrate(migrateScope)}
                  reload={() => void refresh()}
                />
              )}
            </For>

            <Show when={group.id === "credentials"}>
              <ui.SettingsRow id="apex-credentials-list" title="Stored credentials" description={CRED_NOTE}>
                <Show when={creds().length > 0} fallback={<span class="apex-plan-muted">none listed</span>}>
                  <div style={BOX}>
                    <For each={creds()}>
                      {(cred) => (
                        <span>
                          <strong>{cred.name}</strong>{" "}
                          <span class="apex-plan-muted">
                            {[cred.kind, cred.username, cred.host ?? cred.url, cred.hasPassword ? "password set" : "no password"]
                              .filter(Boolean)
                              .join(" · ")}
                          </span>
                        </span>
                      )}
                    </For>
                  </div>
                </Show>
              </ui.SettingsRow>
            </Show>

            <Show when={group.id === "callbacks"}>
              <ui.SettingsRow id="apex-callbacks-list" title="Callbacks" description="Callbacks wake an agent from outside. Their secrets stay in their secret file and never appear here.">
                <Show when={callbacks().length > 0} fallback={<span class="apex-plan-muted">none</span>}>
                  <div style={BOX}>
                    <For each={callbacks()}>
                      {(callback) => (
                        <div style={LINE}>
                          <strong>{callback.name}</strong>
                          <span class="apex-plan-muted">
                            {[callback.verify, callback.url, `${callback.pending} pending`].filter(Boolean).join(" · ")}
                          </span>
                          <ui.Button size="small" variant="danger" onClick={() => void deleteCallback(callback)}>
                            Delete
                          </ui.Button>
                        </div>
                      )}
                    </For>
                  </div>
                </Show>
              </ui.SettingsRow>
              <ui.SettingsRow id="apex-callbacks-create" title="New callback" description="Name only. The daemon creates the secret; this form never takes one.">
                <div style={BOX}>
                  <div style={LINE}>
                    <ui.TextInput label="Callback name" value={newName()} onInput={setNewName} onSubmit={() => void createCallback()} />
                    <ui.Button size="small" variant="submit" onClick={() => void createCallback()}>
                      Create
                    </ui.Button>
                  </div>
                  <Show when={callbackError()}>{(message) => <p class="apex-plan-error">{message()}</p>}</Show>
                </div>
              </ui.SettingsRow>
            </Show>
            </>
          </ui.SettingsSection>
        )}
      </For>
      </>
    </ui.SettingsLayout>
  )
}

/** The SettingsPage registration. Search entries are built from the schema loaded at setup. */
export function apexSettingsPage(ctx: Context, schema: Accessor<SettingRow[]>): SettingsPage {
  return {
    id: "apex",
    icon: "settings-gear",
    get title() {
      return "apex"
    },
    get entries() {
      return searchEntries(schema())
    },
    render: () => <ApexSettings ctx={ctx} />,
  }
}
