/**
 * Credential UI port (CredUiPort, design-21-cred-ports.md): the person types, sees or approves a
 * credential; the value never reaches the model, the session DB, logs or the event stream.
 *
 * Flow (security review B1, M4):
 *   - The server emits `cred.request` with public metadata only (no value, no token).
 *   - A UI calls `cred.claim({requestID})`. The RPC REPLY (never an event) carries the token and any
 *     prefilled or shown values. Up to MAX_CLAIMS UIs (desktop, TUI) claim the same request and get the
 *     same token; later claims get `claimed`.
 *   - `cred.submit` / `cred.cancel` need the token (32 random bytes, constant-time compare, bound
 *     to requestID + directory). The first accepted one settles the request for every claimant and
 *     wipes everything pending; the others then get `gone`.
 *
 * Mobile channel (OpenCode app, `cred.mobile`; design: docs/CRED.md "OpenCode mobile app"):
 *   - mode "fallback" (default): the channel opens by the presence of the UIs on the session (core/ui-presence.ts).
 *     No UI on it: at once. A UI in use (focused, or input within RECENT_MS): after `fallbackMs`, if none claims.
 *     Only stale or unfocused UIs: at once, and a UI may still claim. Without presence (`viewers` unset): after
 *     `fallbackMs`. mode "always": it opens at once, next to the desktop/TUI dialog. The first answer wins.
 *   - Approvals (remove, reveal, proxy): one native form, refusal first, no default. The answer is an
 *     option id (and `writes` for proxies).
 *   - Entry and show: a native form with an external link to a one-time daemon page (daemon/cred-pages.ts)
 *     and a 2-digit code field. The page shows the code, the person types it, and the daemon verifies it.
 *     A wrong code reopens the form (same page) up to MAX_CODE_TRIES; the last one cancels. Values never
 *     travel through the form: they go page -> daemon -> plugin
 *     (entry) or plugin -> daemon -> page (show).
 *   - Every settle cancels the native form still open, closes the page and emits `cred.settled`.
 *   - `cred.mobile.enabled: false`: approvals and show refuse with `no-ui`, entry too. There is no plain
 *     text form: a typed secret would become a stored form answer.
 *
 * Pure: no OpenCode imports. Emission, forms and pages are injected through `attach`.
 */

import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto"
import type { CredClaimOutput, CredRequestEvent, CredRequestField } from "../rpc-ui.js"
import type { FormDraft } from "./ui-forms.js"

export type CredField = {
  key: string
  title: string
  secret: boolean
  value?: string
  required?: boolean
  minLength?: number
  oneOf?: string[]
  /** Edit: an empty answer from the phone page or the inline view keeps `value` (the current one). */
  keepWhenEmpty?: boolean
}

/** Tool metadata update of the running call (OpenCode `ctx.progress`). `mcpApp` publishes the inline view; `{ mcpApp: null }` clears it. */
export type CredProgress = (update: { mcpApp?: { server: string; resourceUri: string; content: unknown[] } | null }) => Promise<void>

/** "no-ui": nobody can answer (desktop, TUI or mobile). "no-tunnel": the mobile page needs an HTTPS tunnel. */
export type CredNoReason = "no-ui" | "no-tunnel"

export interface CredUiPort {
  /** Ask the PERSON to type or confirm values. Never returns through the model; values go to the caller only. */
  requestEntry(input: {
    sessionID: string
    directory: string
    kind: "add" | "edit"
    name: string
    fields: CredField[]
    timeoutMs: number
    /** Publishes tool metadata while the request waits (inline view). Optional: callers without it get no inline view. */
    progress?: CredProgress
  }): Promise<{ status: "submitted"; values: Record<string, string> } | { status: "cancelled" | "timeout"; reason?: CredNoReason }>
  /** Show values to the PERSON only (show tool). `reason` when no UI could answer in time. */
  showValues(input: {
    sessionID: string
    directory: string
    items: { name: string; field: string; value: string }[]
    reason: string
    ttlMs: number
  }): Promise<{ status: "shown" | "cancelled" | "timeout"; reason?: CredNoReason }>
  /** Human-only decision (reveal per read, remove confirm, proxy grant), asked on every use. No AI advisor, no durable grant. */
  askApproval(input: {
    sessionID: string
    directory: string
    title: string
    description: string
    options: { id: string; label: string }[]
    writesCheckbox?: boolean
    timeoutMs: number
  }): Promise<{ status: "answered"; option: string; writes?: boolean } | { status: "cancelled" | "timeout"; reason?: CredNoReason }>
}

/** Estado de una página de un solo uso (daemon/cred-pages.ts). `null` en `status`: no existe (caducó o se cerró). */
export type CredPageStatus = "open" | "bound" | "verified" | "submitted" | "delivered" | "done" | "contested" | "killed" | "closed"

export interface CredPageInput {
  kind: "entry" | "show"
  title: string
  /** Show: «nombre · campo» de cada valor. Nunca valores. */
  labels: string[]
  /** Entry: los campos del formulario. Un `value` solo en los que no son secretos. `minLength` y `oneOf` se validan al guardar. */
  fields: { key: string; title: string; secret: boolean; required: boolean; value?: string; minLength?: number; oneOf?: string[] }[]
  showSeconds: number
  ttlMs: number
}

/** Páginas de un solo uso del daemon, vistas desde el plugin (core/cred-pages-client.ts). */
export interface CredPagePort {
  create(input: CredPageInput): Promise<{ status: "ok"; id: string; url: string; viewID?: string } | { status: "no-tunnel" | "error" }>
  /** El código escrito en el formulario. Un fallo cuenta como intento; el último mata la página. */
  verify(id: string, code: string): Promise<boolean>
  /** Entry: los valores que la página guardó. Se entregan una vez y el daemon los borra. */
  take(id: string): Promise<Record<string, string> | null>
  /** Show: entrega los valores a la página (que los pide una vez). */
  deliver(id: string, items: { name: string; field: string; value: string }[]): Promise<boolean>
  status(id: string): Promise<CredPageStatus | null>
  close(id: string): Promise<void>
}

/** What the server hands the UI channel. No values: the value travels only in the claim reply. */
export interface CredUiDeps {
  /** Emits `cred.request` on the event stream (every subscriber sees it). */
  emit(event: CredRequestEvent): void
  /** Emits `cred.settled` with the request ID: the desktop or TUI dialog closes. */
  emitSettled(requestID: string): void
  /** Opens a native form in the session; returns its ID, or null when it could not be opened. */
  openForm(input: { sessionID: string; directory: string; draft: FormDraft }): Promise<string | null>
  /** Cancels a native form that is still open (session.form.cancel). Errors are ignored by the caller. */
  cancelForm(input: { sessionID: string; directory: string; formID: string; message: string }): Promise<unknown>
  /** Páginas de un solo uso. Sin ellas, entry y show por móvil responden `no-tunnel`. */
  pages?: CredPagePort
  /** Push al móvil cuando se abre el formulario móvil (texto genérico: nada de nombres ni valores). Errores ignorados. */
  notify?(input: { requestID: string; sessionID: string }): Promise<void>
  /** Quita ese push cuando la petición se resuelve. Solo si `notify` llegó a enviar algo. */
  clearNotice?(requestID: string): Promise<void>
  /**
   * Presencia de las UI en una sesión (core/ui-presence.ts): cada instancia que la muestra, con si está en primer plano,
   * cuándo hubo actividad y si su último reporte es reciente. Sin ella (`undefined`) rige el plazo `fallbackMs`.
   */
  viewers?(sessionID: string, now: number): readonly { focused: boolean; activeAt: number; fresh: boolean }[]
}

export interface CredMobileOptions {
  /** false: no hay formularios de credenciales (approvals y show se rechazan con `no-ui`; entry también). */
  enabled: boolean
  /** "fallback": el canal móvil se abre si ninguna UI reclama en `fallbackMs`. "always": se abre ya, junto a la UI. */
  mode: "fallback" | "always"
  /** Segundos que la página móvil muestra los valores de un show. */
  showSeconds: number
}

export interface CredUiOptions {
  /** With a UI in use on the session: how long no UI may claim before the mobile channel opens. Default 3 s. */
  fallbackMs?: number
  mobile?: Partial<CredMobileOptions>
  /** Páginas de un solo uso del daemon (core/cred-pages-client.ts). Si `attach` trae las suyas, mandan éstas. */
  pages?: CredPagePort
}

/** Respuesta de `cred.submit` / `cred.cancel`. Solo un show aprobado lleva `items` (con valores), y solo a esa llamada. */
export type CredReply = {
  status: "accepted" | "cancelled" | "gone" | "refused" | "invalid" | "error"
  error?: string
  items?: { name: string; field: string; value: string }[]
}

/** Respuesta de `cred.release`: la UI deja su reclamación sin contestar. Nunca cierra la petición. */
export type CredReleaseReply = {
  status: "released" | "gone" | "refused" | "error"
  error?: string
}

export interface CredUi {
  readonly port: CredUiPort
  /** Connects the UI channel. Until then every request is cancelled (fail closed). */
  attach(deps: CredUiDeps): void
  claim(input: { requestID?: unknown }, directory: string): CredClaimOutput
  submit(input: { requestID?: unknown; token?: unknown; fields?: unknown }, directory: string): CredReply
  cancel(input: { requestID?: unknown; token?: unknown }, directory: string): CredReply
  /** A claimant gives its claim back (its window stopped showing the request). Settles nothing. */
  release(input: { requestID?: unknown; token?: unknown }, directory: string): CredReleaseReply
  /** A native form was answered. Returns false when the form is not one of ours. */
  formReplied(formID: string, answer: unknown): boolean
  /** A native form was cancelled. Returns false when the form is not one of ours. */
  formCancelled(formID: string): boolean
  /** Open requests (tests and diagnostics). */
  size(): number
  /**
   * Cancels every open request (plugin unload): each form still open is cancelled, each page closed and
   * `cred.settled` emitted, and every waiting tool call resolves as cancelled.
   */
  closeAll(): void
}

const FALLBACK_MS = 3_000
/** Una UI con actividad (entrada o foco) en este tiempo cuenta como «en uso» aunque no tenga el foco. */
const RECENT_MS = 2 * 60_000
const ENTRY_MS = 10 * 60_000
const SHOW_TTL_MS = 5 * 60_000
const MAX_FIELD_LENGTH = 16_384
const POLL_MS = 1_000
const SHOW_SECONDS = 60
/** Most UIs that may claim one request at once (all get the same token). */
const MAX_CLAIMS = 4
/** Códigos mal escritos antes de cancelar. El daemon mata la página en el mismo número (PAGE_MAX_CODE_TRIES). */
const MAX_CODE_TRIES = 3
const CODE_PATTERN = /^[0-9]{2}$/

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
  /** Mode "always": the mobile form opens at once and a UI can still claim alongside it. */
  alwaysMode: boolean
  /**
   * Routed to the phone while the session has no UI in use (no reports yet, or only stale or unfocused UIs).
   * A UI can still claim alongside it. Otherwise the first claim closes the phone channel.
   */
  alongside: boolean
  readonly deadlineAt: number
  /** In-memory payload, wiped on settle. Values live here only until the claim reply or the result. */
  fields: CredField[]
  items: ShowItem[]
  options: Option[]
  writesCheckbox: boolean
  /** Mobile: wrong codes so far. The form reopens until MAX_CODE_TRIES, then the request cancels. */
  wrong: number
  /** Mobile: the page link, to reopen the form on the same page. */
  pageURL?: string
  /** Tool metadata publisher of the running call (inline view). Absent for callers that did not pass it. */
  progress?: CredProgress
  /** The inline view was published for this request: cleared on settle, and the native form says so. */
  inlineView: boolean
  /** Mobile: the phone notice sent when the form opened; cleared after it on settle. */
  notice?: Promise<void>
  /** UIs that claimed the request (0..MAX_CLAIMS). Every claim gets the same token. */
  claims: number
  opening: boolean
  formID?: string
  /** The form was answered or cancelled by the person: nothing to cancel on settle. */
  formAnswered: boolean
  pageID?: string
  /** A mobile answer is being verified or delivered. */
  busy: boolean
  /** Show: the values were delivered to the page; the page fetching them settles the request. */
  delivered: boolean
  settled: boolean
  fallbackTimer?: ReturnType<typeof setTimeout>
  deadline?: ReturnType<typeof setTimeout>
  poll?: ReturnType<typeof setInterval>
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
  progress?: CredProgress
}

const publicField = (field: CredField): CredRequestField => ({
  key: field.key,
  title: field.title,
  secret: field.secret,
  ...(field.required !== undefined ? { required: field.required } : {}),
  ...(field.oneOf !== undefined ? { oneOf: field.oneOf } : {}),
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
    if (raw.length > 0 && field.oneOf !== undefined && !field.oneOf.includes(raw)) return { error: `${field.key} must be one of: ${field.oneOf.join(", ")}` }
    if (raw.length > 0 && field.minLength !== undefined && raw.length < field.minLength) return { error: `${field.key} must be at least ${field.minLength} characters` }
    values[field.key] = raw
  }
  return { values }
}

/** Phone and inline answers only: an empty non-secret field marked `keepWhenEmpty` keeps its prefilled value. */
function keepEmptyValues(fields: readonly CredField[], values: Record<string, string>): void {
  for (const field of fields) {
    if (field.keepWhenEmpty === true && !field.secret && field.value !== undefined && values[field.key] === "") values[field.key] = field.value
  }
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

/** Título de la entrada, según sea alta o cambio. */
function entryTitle(pending: Pending): string {
  const verb = pending.head.mode === "edit" ? "Edit" : "Add"
  return `${verb} credential: ${pending.head.name || "new"}`
}

/** Formulario móvil de una aprobación: una elección (la negativa primero, sin valor por defecto) y, si se pide, `writes`. */
function approvalDraft(pending: Pending): FormDraft {
  return {
    title: pending.head.title ?? "Credential approval",
    metadata: { apex: "cred", requestID: pending.requestID, kind: "approve" },
    fields: [
      {
        key: "option",
        type: "string",
        title: pending.head.title,
        description: pending.head.description,
        required: true,
        custom: false,
        options: pending.options.map((option) => ({ value: option.id, label: option.label })),
      },
      ...(pending.writesCheckbox
        ? [{ key: "writes", type: "boolean" as const, title: "Allow writes (POST, PUT, PATCH, DELETE)", default: false }]
        : []),
    ],
  }
}

/**
 * Formulario móvil de entrada o show: el enlace a la página y el código que la persona escribe. Sin negativa:
 * cancelar el formulario cancela la petición. El servidor valida `pattern` al responder.
 */
function mobileDraft(pending: Pending, url: string): FormDraft {
  const hint =
    pending.kind === "show"
      ? "On your phone: open the page, then type the 2-digit code it shows. On a computer, use the apex card above the composer."
      : "On your phone: save on the page, then type the 2-digit code it shows. On a computer, use the apex card above the composer."
  const retry = `Wrong code, try again. ${MAX_CODE_TRIES - pending.wrong} attempts left.`
  return {
    title: pending.kind === "show" ? "Show credential values on your phone" : `${entryTitle(pending)} on your phone`,
    metadata: { apex: "cred", requestID: pending.requestID, kind: pending.kind },
    fields: [
      {
        key: "page",
        type: "external",
        url,
        title: "Open the page",
        description: "Opens in your browser. It shows a 2-digit code.",
      },
      {
        key: "answer",
        type: "string",
        title: "Code shown on the page",
        description: pending.wrong > 0 ? retry : hint + (pending.inlineView ? " Or use the form above in the conversation." : ""),
        placeholder: "2-digit code",
        required: true,
        custom: true,
        pattern: "^[0-9]{2}$",
      },
    ],
  }
}

export function createCredUi(options: CredUiOptions = {}): CredUi {
  const fallbackMs = options.fallbackMs ?? FALLBACK_MS
  const mobile: CredMobileOptions = {
    enabled: options.mobile?.enabled ?? true,
    mode: options.mobile?.mode ?? "fallback",
    showSeconds: options.mobile?.showSeconds ?? SHOW_SECONDS,
  }
  const pendings = new Map<string, Pending>()
  let deps: CredUiDeps | undefined
  const pagesOf = (): CredPagePort | undefined => deps?.pages ?? options.pages

  function finish(pending: Pending, result: unknown): void {
    if (pending.settled) return
    pending.settled = true
    clearTimeout(pending.fallbackTimer)
    clearTimeout(pending.deadline)
    if (pending.poll) clearInterval(pending.poll)
    // Inline view: clear the published MCP App with the request. Progress metadata merges and no layer deletes a
    // key; `undefined` vanishes in JSON, so `null` is the clear (Android and Desktop render no view for it). A
    // completed part keeps only the result's metadata; a failed one keeps this last progress update (2.6.6
    // publish-stream-event.ts:127-130), so the null also covers the error path.
    if (pending.inlineView && pending.progress) {
      const progress = pending.progress
      void Promise.resolve()
        .then(() => progress({ mcpApp: null }))
        .catch(() => undefined)
    }
    pending.token.fill(0)
    pending.fields = []
    pending.items = []
    pending.options = []
    pendings.delete(pending.requestID)
    const current = deps
    if (current) {
      // Una carrera perdida: el formulario abierto se cancela, la página se cierra y las cajas se cierran.
      if (pending.formID !== undefined && !pending.formAnswered) {
        const formID = pending.formID
        void Promise.resolve()
          .then(() => current.cancelForm({ sessionID: pending.sessionID, directory: pending.directory, formID, message: "apex: request settled elsewhere" }))
          .catch(() => undefined)
      }
      const pages = pagesOf()
      if (pending.pageID !== undefined && pages) {
        const pageID = pending.pageID
        void Promise.resolve()
          .then(() => pages.close(pageID))
          .catch(() => undefined)
      }
      // La quita va detrás del aviso: si el envío aún no terminó, primero sale y luego se quita.
      if (pending.notice && current.clearNotice) {
        const requestID = pending.requestID
        void pending.notice.then(() => current.clearNotice?.(requestID)).catch(() => undefined)
      }
      try {
        current.emitSettled(pending.requestID)
      } catch {
        // la caja no es imprescindible: el resultado ya está fijado
      }
    }
    pending.resolve(result)
  }

  /** The public event: metadata only. Values and token never go in. */
  function eventOf(pending: Pending): CredRequestEvent {
    const event: CredRequestEvent = {
      requestID: pending.requestID,
      sessionID: pending.sessionID,
      directory: pending.directory,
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

  /** Espera de la página: vigila que siga válida y que los valores de un show se hayan visto. */
  async function pollMobile(pending: Pending): Promise<void> {
    const pages = pagesOf()
    if (pending.settled || pending.busy || pending.pageID === undefined || !pages) return
    const state = await pages.status(pending.pageID).catch(() => null)
    if (pending.settled || pending.busy) return
    // Contestada, cortada por un segundo navegador, muerta o caducada: nadie más puede decidir.
    if (state === null || state === "contested" || state === "killed" || state === "closed") {
      finish(pending, { status: "cancelled" })
      return
    }
    if (pending.delivered && state === "done") finish(pending, { status: "shown" })
  }

  /**
   * El canal móvil no se pudo abrir. Con «always», la caja de escritorio sigue esperando (y sigue el plazo);
   * en «fallback» nadie más puede contestar, así que la petición se cierra.
   */
  function mobileFailed(pending: Pending, reason: CredNoReason): void {
    pending.opening = false
    if (!pending.alwaysMode && pending.claims === 0) finish(pending, { status: "cancelled", reason })
  }

  /** Abre el canal móvil: un formulario nativo (aprobación, o entrada y show con su página). */
  async function openMobile(pending: Pending): Promise<void> {
    if (pending.settled || pending.opening || pending.formID !== undefined || !deps) return
    const current = deps
    const pages = pagesOf()
    pending.opening = true
    let formID: string | null = null
    try {
      if (pending.kind === "approve") {
        formID = await current.openForm({ sessionID: pending.sessionID, directory: pending.directory, draft: approvalDraft(pending) })
      } else {
        if (!pages) {
          mobileFailed(pending, "no-tunnel")
          return
        }
        const created = await pages.create({
          kind: pending.kind,
          title: pending.kind === "show" ? "Show credential values" : entryTitle(pending),
          labels: pending.items.map((item) => `${item.name} · ${item.field}`),
          fields: pending.fields.map((field) => ({
            key: field.key,
            title: field.title,
            secret: field.secret,
            required: field.required === true,
            ...(!field.secret && field.value !== undefined ? { value: field.value } : {}),
            ...(field.minLength !== undefined ? { minLength: field.minLength } : {}),
            ...(field.oneOf !== undefined ? { oneOf: field.oneOf } : {}),
          })),
          showSeconds: mobile.showSeconds,
          ttlMs: Math.max(1_000, pending.deadlineAt - Date.now()),
        })
        if (created.status !== "ok") {
          mobileFailed(pending, created.status === "no-tunnel" ? "no-tunnel" : "no-ui")
          return
        }
        pending.pageID = created.id
        pending.pageURL = created.url
        // Inline view (Android): publish the MCP App while the request waits. The viewID is only in the URI, never logged.
        if (created.viewID !== undefined && pending.progress && !pending.settled) {
          pending.inlineView = true
          const resourceUri = `ui://apex/cred/${created.viewID}`
          const progress = pending.progress
          void Promise.resolve()
            .then(() => progress({ mcpApp: { server: "apex", resourceUri, content: [] } }))
            .catch(() => undefined)
        }
        // Respondida o cancelada mientras se creaba la página: se cierra aquí (finish no la conocía).
        if (pending.settled) {
          pending.opening = false
          void Promise.resolve().then(() => pages.close(created.id)).catch(() => undefined)
          return
        }
        formID = await current.openForm({ sessionID: pending.sessionID, directory: pending.directory, draft: mobileDraft(pending, created.url) })
      }
    } catch {
      formID = null
    }
    pending.opening = false
    if (pending.settled) {
      // Settled while the form was being created: finish could not cancel it yet.
      if (formID) void Promise.resolve().then(() => current.cancelForm({ sessionID: pending.sessionID, directory: pending.directory, formID: formID as string, message: "apex: request settled elsewhere" })).catch(() => undefined)
      return
    }
    if (!formID) {
      mobileFailed(pending, "no-ui")
      return
    }
    pending.formID = formID
    // Aviso al móvil con el formulario ya abierto. Un error (o que la API no exista) no cambia la petición.
    if (current.notify) {
      pending.notice = Promise.resolve()
        .then(() => current.notify?.({ requestID: pending.requestID, sessionID: pending.sessionID }))
        .catch(() => undefined)
    }
    if (pending.pageID !== undefined) pending.poll = setInterval(() => void pollMobile(pending), POLL_MS)
  }

  async function onFallback(pending: Pending): Promise<void> {
    if (pending.settled || pending.claims > 0 || pending.opening || pending.formID !== undefined) return
    // Mobile off: nothing can answer here, so the request refuses now (no plain-text form).
    if (!mobile.enabled) {
      finish(pending, { status: "cancelled", reason: "no-ui" })
      return
    }
    await openMobile(pending)
  }

  /**
   * Decide cuándo sale el canal móvil, según las UI que muestran la sesión (core/ui-presence.ts):
   *   - Ninguna UI ha reportado la sesión (`views` vacío): tras `fallbackMs`, y una UI aún puede reclamar. Es
   *     «desconocido», no «ausente»: la primera UI puede no haber enviado aún su primer reporte.
   *   - Una UI en uso (en primer plano, o con actividad en RECENT_MS): tras `fallbackMs`, si nadie reclama.
   *   - Solo UI caducadas o sin primer plano: ya, y una UI aún puede reclamar (la primera respuesta gana).
   *   - Sin presencia (`viewers` no conectado): tras `fallbackMs`, como antes.
   */
  function route(pending: Pending, now: number): void {
    if (pending.alwaysMode) {
      void openMobile(pending)
      return
    }
    const views = deps?.viewers?.(pending.sessionID, now)
    const arm = () => {
      pending.fallbackTimer = setTimeout(() => void onFallback(pending), fallbackMs)
    }
    if (views === undefined) return arm()
    if (views.length === 0) {
      if (mobile.enabled) pending.alongside = true
      return arm()
    }
    if (views.some((view) => view.fresh && (view.focused || now - view.activeAt <= RECENT_MS))) return arm()
    // Solo UI caducadas o sin primer plano: el canal sale ya, y la UI (si vuelve) aún puede reclamar.
    if (!mobile.enabled) return arm()
    pending.alongside = true
    void openMobile(pending)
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
        alwaysMode: mobile.enabled && mobile.mode === "always",
        alongside: false,
        deadlineAt: Date.now() + deadlineMs,
        fields: spec.fields ?? [],
        items: spec.items ?? [],
        options: spec.options ?? [],
        writesCheckbox: spec.writesCheckbox === true,
        progress: spec.progress,
        inlineView: false,
        wrong: 0,
        claims: 0,
        opening: false,
        formAnswered: false,
        busy: false,
        delivered: false,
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
      route(pending, Date.now())
    })
  }

  /** Un código que no sirve (mal escrito o equivocado) cuenta como intento. Hasta MAX_CODE_TRIES el formulario vuelve a salir; el último cancela. */
  function wrongCode(pending: Pending): void {
    if (pending.settled) return
    pending.wrong++
    if (pending.wrong >= MAX_CODE_TRIES) {
      finish(pending, { status: "cancelled" })
      return
    }
    pending.formID = undefined
    pending.formAnswered = false
    void reopenCodeForm(pending)
  }

  /** Vuelve a abrir el formulario de código, con la misma página y sin nuevo aviso al móvil. */
  async function reopenCodeForm(pending: Pending): Promise<void> {
    const current = deps
    const url = pending.pageURL
    if (!current || url === undefined) return
    pending.opening = true
    const formID = await current.openForm({ sessionID: pending.sessionID, directory: pending.directory, draft: mobileDraft(pending, url) }).catch(() => null)
    pending.opening = false
    if (pending.settled) {
      if (formID) void Promise.resolve().then(() => current.cancelForm({ sessionID: pending.sessionID, directory: pending.directory, formID, message: "apex: request settled elsewhere" })).catch(() => undefined)
      return
    }
    if (!formID) {
      finish(pending, { status: "cancelled" })
      return
    }
    pending.formID = formID
  }

  /** Respuesta del formulario móvil de entrada o show: `page` tocado, código verificado y el valor. */
  async function answerMobile(pending: Pending, answer: unknown): Promise<void> {
    const pages = pagesOf()
    const source = (answer && typeof answer === "object" ? answer : {}) as Record<string, unknown>
    const code = source.answer
    // Sin tocar el enlace o sin página: nada sale. Un código mal formado no llega a verificarse: cuenta como intento.
    if (!pages || pending.pageID === undefined || source.page !== true) {
      finish(pending, { status: "cancelled" })
      return
    }
    const pageID = pending.pageID
    pending.busy = true
    try {
      if (typeof code !== "string" || !CODE_PATTERN.test(code) || !(await pages.verify(pageID, code))) {
        wrongCode(pending)
        return
      }
      // «always»: la caja de escritorio pudo negar mientras se verificaba. Nada se toma ni se entrega ya.
      if (pending.settled) return
      if (pending.kind === "entry") {
        const given = await pages.take(pageID)
        const checked = given ? checkEntry(pending.fields, given) : { error: "no values" }
        if ("error" in checked) {
          finish(pending, { status: "cancelled" })
          return
        }
        keepEmptyValues(pending.fields, checked.values)
        finish(pending, { status: "submitted", values: checked.values })
        return
      }
      const items = pending.items.map((item) => ({ name: item.name, field: item.field, value: item.value }))
      if (!(await pages.deliver(pageID, items))) {
        finish(pending, { status: "cancelled" })
        return
      }
      // El settle llega cuando la página pide los valores (pollMobile vigila `done`).
      pending.delivered = true
    } catch {
      finish(pending, { status: "cancelled" })
    } finally {
      pending.busy = false
    }
  }

  function lookup(requestID: unknown, directory: string): Pending | undefined {
    if (typeof requestID !== "string") return undefined
    const pending = pendings.get(requestID)
    if (!pending || pending.settled || pending.directory !== directory) return undefined
    return pending
  }

  function byForm(formID: string): Pending | undefined {
    return [...pendings.values()].find((item) => item.formID === formID)
  }

  const port: CredUiPort = {
    requestEntry(input) {
      return start<{ status: "submitted"; values: Record<string, string> } | { status: "cancelled" | "timeout"; reason?: CredNoReason }>(
        {
          kind: "entry",
          sessionID: input.sessionID,
          directory: input.directory,
          head: { mode: input.kind, name: input.name },
          progress: input.progress,
          fields: input.fields.map((field) => ({
            key: field.key,
            title: field.title,
            secret: field.secret,
            ...(field.required !== undefined ? { required: field.required } : {}),
            ...(field.value !== undefined ? { value: field.value } : {}),
            ...(field.keepWhenEmpty !== undefined ? { keepWhenEmpty: field.keepWhenEmpty } : {}),
            ...(field.minLength !== undefined ? { minLength: field.minLength } : {}),
            ...(field.oneOf !== undefined ? { oneOf: field.oneOf } : {}),
          })),
        },
        Number.isFinite(input.timeoutMs) && input.timeoutMs > 0 ? input.timeoutMs : ENTRY_MS,
      )
    },
    showValues(input) {
      return start<{ status: "shown" | "cancelled" | "timeout"; reason?: CredNoReason }>(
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
      return start<{ status: "answered"; option: string; writes?: boolean } | { status: "cancelled" | "timeout"; reason?: CredNoReason }>(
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
      // Fallback mode: once the mobile form is open (or opening), the desktop/TUI can no longer claim.
      if (!pending.alwaysMode && !pending.alongside && (pending.formID !== undefined || pending.opening)) return { status: "fallback" }
      if (pending.claims >= MAX_CLAIMS) return { status: "claimed" }
      pending.claims++
      clearTimeout(pending.fallbackTimer)
      // Every claimant gets the same token and payload: the first accepted submit or cancel settles it for all.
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
        if (!pending.alwaysMode && !pending.alongside && (pending.formID !== undefined || pending.opening)) return { status: "refused" }
        if (pending.claims === 0 || !sameToken(pending.token, input.token)) return { status: "refused" }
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
        if (pending.claims === 0 || !sameToken(pending.token, input.token)) return { status: "refused" }
        finish(pending, { status: "cancelled" })
        return { status: "cancelled" }
      } catch {
        return { status: "error", error: "cancel failed" }
      }
    },
    release(input, directory) {
      try {
        const pending = lookup(input?.requestID, directory)
        if (!pending) return { status: "gone" }
        if (pending.claims === 0 || !sameToken(pending.token, input.token)) return { status: "refused" }
        pending.claims = Math.max(0, pending.claims - 1)
        // Fallback with no claimant left and no form open: the timer starts again, as at request start.
        // Mobile off: nothing to open, so no timer (it would cancel the request).
        if (pending.claims === 0 && mobile.enabled && pending.formID === undefined && !pending.opening) {
          clearTimeout(pending.fallbackTimer)
          pending.fallbackTimer = setTimeout(() => void onFallback(pending), fallbackMs)
        }
        return { status: "released" }
      } catch {
        return { status: "error", error: "release failed" }
      }
    },
    formReplied(formID, answer) {
      const pending = byForm(formID)
      if (!pending) return false
      pending.formAnswered = true
      try {
        if (pending.kind === "approve") {
          // Refusal first: the option answered is the decision (checkApproval rejects anything not offered).
          const checked = checkApproval(pending.options, answer, pending.writesCheckbox)
          finish(pending, checked ? { status: "answered", option: checked.option, writes: checked.writes } : { status: "cancelled" })
          return true
        }
        if (pending.kind === "entry" || pending.kind === "show") {
          void answerMobile(pending, answer)
          return true
        }
        finish(pending, { status: "cancelled" })
      } catch {
        finish(pending, { status: "cancelled" })
      }
      return true
    },
    formCancelled(formID) {
      const pending = byForm(formID)
      if (!pending) return false
      pending.formAnswered = true
      finish(pending, { status: "cancelled" })
      return true
    },
    size: () => pendings.size,
    closeAll() {
      for (const pending of [...pendings.values()]) finish(pending, { status: "cancelled" })
    },
  }
}
