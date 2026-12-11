/**
 * Credential UI port (CredUiPort, design-21-cred-ports.md): the person types, sees or approves a
 * credential; the value never reaches the model, the session DB, logs or the event stream.
 *
 * Flow (security review B1, M4):
 *   - The server emits `cred.request` with public metadata only (no value, no token).
 *   - A UI calls `cred.claim({requestID})`. The RPC REPLY (never an event) carries that client's
 *     token and any prefilled or shown values. First claim wins; later claims get `claimed`.
 *   - `cred.submit` / `cred.cancel` need the token (32 random bytes, constant-time compare, bound
 *     to requestID + directory). The first one consumes it and wipes everything pending.
 *   - No UI claims within `fallbackMs`: entry (add/edit secrets, web app) opens a native form.
 *     Show and approval refuse instead, with `reason: "no-ui"`: a native form would publish the
 *     values (show) or put a human-only decision in the session chat (approval). Approvals and show
 *     are answered only in the GUI panel or the TUI dialog.
 *     Once the form is open, claims are refused; once a claim is granted, no form opens.
 *
 * Pure: no OpenCode imports. Emission and form creation are injected through `attach`.
 */

import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto"
import type { CredClaimOutput, CredRequestEvent, CredRequestField } from "../rpc-ui.js"
import type { FormDraft } from "./ui-forms.js"

export type CredField = { key: string; title: string; secret: boolean; value?: string; required?: boolean }

export interface CredUiPort {
  /** Ask the PERSON to type or confirm values. Never returns through the model; values go to the caller only. */
  requestEntry(input: {
    sessionID: string
    directory: string
    kind: "add" | "edit"
    name: string
    fields: CredField[]
    timeoutMs: number
  }): Promise<{ status: "submitted"; values: Record<string, string> } | { status: "cancelled" | "timeout"; reason?: "no-ui" }>
  /** Show values to the PERSON only (show tool). `reason: "no-ui"` when no UI claimed it in time. */
  showValues(input: {
    sessionID: string
    directory: string
    items: { name: string; field: string; value: string }[]
    reason: string
    ttlMs: number
  }): Promise<{ status: "shown" | "cancelled" | "timeout"; reason?: "no-ui" }>
  /** Human-only decision (reveal per read, remove confirm, proxy grant), asked on every use. No AI advisor, no durable grant, no native form: `reason: "no-ui"` when no GUI or TUI claims it in time. */
  askApproval(input: {
    sessionID: string
    directory: string
    title: string
    description: string
    options: { id: string; label: string }[]
    writesCheckbox?: boolean
    timeoutMs: number
  }): Promise<{ status: "answered"; option: string; writes?: boolean } | { status: "cancelled" | "timeout"; reason?: "no-ui" }>
}

/** What the server hands the UI channel. No values: the value travels only in the claim reply. */
export interface CredUiDeps {
  /** Emits `cred.request` on the event stream (every subscriber sees it). */
  emit(event: CredRequestEvent): void
  /** Opens a native form in the session; returns its ID, or null when it could not be opened. */
  openForm(input: { sessionID: string; directory: string; draft: FormDraft }): Promise<string | null>
}

export interface CredUiOptions {
  /** How long no UI may claim before the native-form fallback opens. Default 3 s. */
  fallbackMs?: number
}

/** Respuesta de `cred.submit` / `cred.cancel`. Solo un show aprobado lleva `items` (con valores), y solo a esa llamada. */
export type CredReply = {
  status: "accepted" | "cancelled" | "gone" | "refused" | "invalid" | "error"
  error?: string
  items?: { name: string; field: string; value: string }[]
}

export interface CredUi {
  readonly port: CredUiPort
  /** Connects the UI channel. Until then every request is cancelled (fail closed). */
  attach(deps: CredUiDeps): void
  claim(input: { requestID?: unknown }, directory: string): CredClaimOutput
  submit(input: { requestID?: unknown; token?: unknown; fields?: unknown }, directory: string): CredReply
  cancel(input: { requestID?: unknown; token?: unknown }, directory: string): CredReply
  /** A native form was answered. Returns false when the form is not one of ours. */
  formReplied(formID: string, answer: unknown): boolean
  /** A native form was cancelled. Returns false when the form is not one of ours. */
  formCancelled(formID: string): boolean
  /** Open requests (tests and diagnostics). */
  size(): number
}

const FALLBACK_MS = 3_000
const ENTRY_MS = 10 * 60_000
const SHOW_TTL_MS = 5 * 60_000
const MAX_FIELD_LENGTH = 16_384

type Kind = "entry" | "show" | "approve"
type Option = { id: string; label: string }
type ShowItem = { name: string; field: string; value: string }

/** Scalar metadata that is public (safe for the event stream). */
interface Head {
  mode?: "add" | "edit"
  name: string
  title?: string
  description?: string
  reason?: string
}

interface Pending {
  readonly requestID: string
  readonly sessionID: string
  readonly directory: string
  readonly kind: Kind
  readonly head: Head
  readonly token: Buffer
  /** In-memory payload, wiped on settle. Values live here only until the claim reply or the result. */
  fields: CredField[]
  items: ShowItem[]
  options: Option[]
  writesCheckbox: boolean
  claimed: boolean
  opening: boolean
  formID?: string
  settled: boolean
  fallbackTimer?: ReturnType<typeof setTimeout>
  deadline?: ReturnType<typeof setTimeout>
  resolve: (result: unknown) => void
}

interface Spec {
  kind: Kind
  sessionID: string
  directory: string
  head: Head
  fields?: CredField[]
  items?: ShowItem[]
  options?: Option[]
  writesCheckbox?: boolean
}

const publicField = (field: CredField): CredRequestField => ({
  key: field.key,
  title: field.title,
  secret: field.secret,
  ...(field.required !== undefined ? { required: field.required } : {}),
})

/** Constant-time check of the token. Only the claimant holds it: the event never carries it. */
function sameToken(expected: Buffer, given: unknown): boolean {
  if (typeof given !== "string" || given.length === 0 || given.length > 64) return false
  const raw = Buffer.from(given, "base64url")
  return raw.length === expected.length && timingSafeEqual(raw, expected)
}

/** Validates entry values. Errors name the field, never the value. */
function checkEntry(fields: readonly CredField[], given: unknown): { values: Record<string, string> } | { error: string } {
  if (!given || typeof given !== "object" || Array.isArray(given)) return { error: "fields must be an object" }
  const source = given as Record<string, unknown>
  const values: Record<string, string> = {}
  for (const field of fields) {
    const raw = source[field.key]
    if (raw === undefined) {
      if (field.required) return { error: `missing field: ${field.key}` }
      values[field.key] = ""
      continue
    }
    if (typeof raw !== "string") return { error: `field must be text: ${field.key}` }
    if (raw.length > MAX_FIELD_LENGTH) return { error: `field too long: ${field.key}` }
    if (field.required && raw.length === 0) return { error: `missing field: ${field.key}` }
    values[field.key] = raw
  }
  return { values }
}

/** Validates an approval answer. Null when the option is not one offered. */
function checkApproval(options: readonly Option[], given: unknown, writesCheckbox: boolean): { option: string; writes: boolean } | null {
  if (!given || typeof given !== "object") return null
  const source = given as Record<string, unknown>
  const option = source.option
  if (typeof option !== "string" || !options.some((item) => item.id === option)) return null
  const writes = writesCheckbox && source.writes === true
  return { option, writes }
}

function entryDraft(pending: Pending): FormDraft {
  const verb = pending.head.mode === "edit" ? "Edit" : "Add"
  return {
    title: `${verb} credential: ${pending.head.name}`,
    // No prefilled values: a form definition is published on the event stream.
    fields: pending.fields.map((field) => ({
      key: field.key,
      type: "string",
      title: field.title,
      required: field.required === true,
    })),
  }
}

export function createCredUi(options: CredUiOptions = {}): CredUi {
  const fallbackMs = options.fallbackMs ?? FALLBACK_MS
  const pendings = new Map<string, Pending>()
  let deps: CredUiDeps | undefined

  function finish(pending: Pending, result: unknown): void {
    if (pending.settled) return
    pending.settled = true
    clearTimeout(pending.fallbackTimer)
    clearTimeout(pending.deadline)
    pending.token.fill(0)
    pending.fields = []
    pending.items = []
    pending.options = []
    pendings.delete(pending.requestID)
    pending.resolve(result)
  }

  /** The public event: metadata only. Values and token never go in. */
  function eventOf(pending: Pending): CredRequestEvent {
    const event: CredRequestEvent = {
      requestID: pending.requestID,
      sessionID: pending.sessionID,
      kind: pending.kind,
      name: pending.head.name,
    }
    if (pending.head.mode) event.mode = pending.head.mode
    if (pending.head.title) event.title = pending.head.title
    if (pending.head.description) event.description = pending.head.description
    if (pending.head.reason) event.reason = pending.head.reason
    if (pending.kind === "entry") event.fields = pending.fields.map(publicField)
    if (pending.kind === "show") event.items = pending.items.map(({ name, field }) => ({ name, field }))
    // Deny first in every human decision (show included): the first option is the default in the GUI and TUI.
    if (pending.kind === "approve" || pending.kind === "show") {
      event.options = pending.options.map((option) => ({ id: option.id, label: option.label }))
    }
    if (pending.kind === "approve") event.writesCheckbox = pending.writesCheckbox
    return event
  }

  async function onFallback(pending: Pending): Promise<void> {
    if (pending.settled || pending.claimed || pending.opening || pending.formID !== undefined) return
    // Show and approval never fall back to a form: a form definition would publish the values (show),
    // and a decision belongs to the GUI or TUI, not the session chat (approval). They refuse.
    if (pending.kind === "show" || pending.kind === "approve") {
      finish(pending, { status: "cancelled", reason: "no-ui" })
      return
    }
    if (!deps) return
    pending.opening = true
    let formID: string | null = null
    try {
      formID = await deps.openForm({
        sessionID: pending.sessionID,
        directory: pending.directory,
        draft: entryDraft(pending),
      })
    } catch {
      formID = null
    }
    pending.opening = false
    if (pending.settled || pending.claimed) return
    if (formID) pending.formID = formID
  }

  function start<T>(spec: Spec, deadlineMs: number): Promise<T> {
    return new Promise<T>((resolve) => {
      const pending: Pending = {
        requestID: randomUUID(),
        sessionID: spec.sessionID,
        directory: spec.directory,
        kind: spec.kind,
        head: spec.head,
        token: randomBytes(32),
        fields: spec.fields ?? [],
        items: spec.items ?? [],
        options: spec.options ?? [],
        writesCheckbox: spec.writesCheckbox === true,
        claimed: false,
        opening: false,
        settled: false,
        resolve: resolve as (result: unknown) => void,
      }
      // Fail closed: nothing to show the person, nothing to store. `no-ui` also when apex's ui module is off.
      if (!deps) {
        finish(pending, { status: "cancelled", reason: "no-ui" })
        return
      }
      pendings.set(pending.requestID, pending)
      try {
        deps.emit(eventOf(pending))
      } catch {
        finish(pending, { status: "cancelled" })
        return
      }
      pending.deadline = setTimeout(() => finish(pending, { status: "timeout" }), deadlineMs)
      pending.fallbackTimer = setTimeout(() => void onFallback(pending), fallbackMs)
    })
  }

  function lookup(requestID: unknown, directory: string): Pending | undefined {
    if (typeof requestID !== "string") return undefined
    const pending = pendings.get(requestID)
    if (!pending || pending.settled || pending.directory !== directory) return undefined
    return pending
  }

  const port: CredUiPort = {
    requestEntry(input) {
      return start<{ status: "submitted"; values: Record<string, string> } | { status: "cancelled" | "timeout" }>(
        {
          kind: "entry",
          sessionID: input.sessionID,
          directory: input.directory,
          head: { mode: input.kind, name: input.name },
          fields: input.fields.map((field) => ({
            key: field.key,
            title: field.title,
            secret: field.secret,
            ...(field.required !== undefined ? { required: field.required } : {}),
            ...(field.value !== undefined ? { value: field.value } : {}),
          })),
        },
        Number.isFinite(input.timeoutMs) && input.timeoutMs > 0 ? input.timeoutMs : ENTRY_MS,
      )
    },
    showValues(input) {
      return start<{ status: "shown" | "cancelled" | "timeout"; reason?: "no-ui" }>(
        {
          kind: "show",
          sessionID: input.sessionID,
          directory: input.directory,
          head: { name: input.items[0]?.name ?? "", reason: input.reason },
          items: input.items.map((item) => ({ name: item.name, field: item.field, value: item.value })),
          options: [
            { id: "deny", label: "Deny" },
            { id: "show", label: "Show the values" },
          ],
        },
        Number.isFinite(input.ttlMs) && input.ttlMs > 0 ? input.ttlMs : SHOW_TTL_MS,
      )
    },
    askApproval(input) {
      return start<{ status: "answered"; option: string; writes?: boolean } | { status: "cancelled" | "timeout" }>(
        {
          kind: "approve",
          sessionID: input.sessionID,
          directory: input.directory,
          head: { name: "", title: input.title, description: input.description },
          options: input.options.map((option) => ({ id: option.id, label: option.label })),
          writesCheckbox: input.writesCheckbox === true,
        },
        Number.isFinite(input.timeoutMs) && input.timeoutMs > 0 ? input.timeoutMs : ENTRY_MS,
      )
    },
  }

  return {
    port,
    attach(next) {
      deps = next
    },
    claim(input, directory) {
      const pending = lookup(input?.requestID, directory)
      if (!pending) return { status: "gone" }
      if (pending.formID !== undefined || pending.opening) return { status: "fallback" }
      if (pending.claimed) return { status: "claimed" }
      pending.claimed = true
      clearTimeout(pending.fallbackTimer)
      const reply = {
        status: "granted" as const,
        token: pending.token.toString("base64url"),
        kind: pending.kind,
        name: pending.head.name,
        ...(pending.head.mode ? { mode: pending.head.mode } : {}),
        ...(pending.head.title ? { title: pending.head.title } : {}),
        ...(pending.head.description ? { description: pending.head.description } : {}),
        ...(pending.head.reason ? { reason: pending.head.reason } : {}),
      }
      if (pending.kind === "entry") return { ...reply, fields: pending.fields.map((field) => ({ ...publicField(field), ...(field.value !== undefined ? { value: field.value } : {}) })) }
      // Show: nombres y campos, nunca valores. El valor viaja solo en la respuesta del submit que aprueba.
      if (pending.kind === "show") {
        return { ...reply, items: pending.items.map(({ name, field }) => ({ name, field })), options: pending.options.map((option) => ({ ...option })) }
      }
      return { ...reply, options: pending.options.map((option) => ({ ...option })), writesCheckbox: pending.writesCheckbox }
    },
    submit(input, directory) {
      try {
        const pending = lookup(input?.requestID, directory)
        if (!pending) return { status: "gone" }
        if (pending.formID !== undefined || pending.opening) return { status: "refused" }
        if (!pending.claimed || !sameToken(pending.token, input.token)) return { status: "refused" }
        if (pending.kind === "entry") {
          const checked = checkEntry(pending.fields, input.fields)
          if ("error" in checked) return { status: "invalid", error: checked.error }
          finish(pending, { status: "submitted", values: checked.values })
          return { status: "accepted" }
        }
        if (pending.kind === "show") {
          // Deny first: any option but "show" cancels, and no value leaves.
          const answer = checkApproval(pending.options, input.fields, false)
          if (!answer) return { status: "invalid", error: "invalid option" }
          if (answer.option !== "show") {
            finish(pending, { status: "cancelled" })
            return { status: "cancelled" }
          }
          const items = pending.items.map((item) => ({ name: item.name, field: item.field, value: item.value }))
          finish(pending, { status: "shown" })
          return { status: "accepted", items }
        }
        const answer = checkApproval(pending.options, input.fields, pending.writesCheckbox)
        if (!answer) return { status: "invalid", error: "invalid option" }
        finish(pending, { status: "answered", option: answer.option, writes: answer.writes })
        return { status: "accepted" }
      } catch {
        return { status: "error", error: "submit failed" }
      }
    },
    cancel(input, directory) {
      try {
        const pending = lookup(input?.requestID, directory)
        if (!pending) return { status: "gone" }
        if (!pending.claimed || !sameToken(pending.token, input.token)) return { status: "refused" }
        finish(pending, { status: "cancelled" })
        return { status: "cancelled" }
      } catch {
        return { status: "error", error: "cancel failed" }
      }
    },
    formReplied(formID, answer) {
      const pending = [...pendings.values()].find((item) => item.formID === formID)
      if (!pending) return false
      try {
        // Only entry opens a form (see onFallback): any other pending settles as cancelled.
        if (pending.kind !== "entry") {
          finish(pending, { status: "cancelled" })
          return true
        }
        // The form is consumed by the answer: an invalid one settles as cancelled.
        const checked = checkEntry(pending.fields, answer)
        finish(pending, "error" in checked ? { status: "cancelled" } : { status: "submitted", values: checked.values })
      } catch {
        finish(pending, { status: "cancelled" })
      }
      return true
    },
    formCancelled(formID) {
      const pending = [...pendings.values()].find((item) => item.formID === formID)
      if (!pending) return false
      finish(pending, { status: "cancelled" })
      return true
    },
    size: () => pendings.size,
  }
}
