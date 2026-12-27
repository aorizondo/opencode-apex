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
 *   - Phone (entry and show) needs a registered device: the push probe (ui.ts) tells `notify` whether a device got the
 *     push (a notice with no code). No device, no push API, or a failed send: no phone channel (`no-ui`). The code push
 *     (2 digits only, never the name, URL or value) goes out once the page is bound, and again on each resend.
 *   - Entry and show: a one-time daemon page (daemon/cred-pages.ts) and a native form with ONE external field (the
 *     page link), so Desktop and Web show nothing for it. The person types the push's code on the page: before save
 *     (entry) or show. The daemon checks it (3 tries, then the request cancels). Entry: the page's save leaves the
 *     values in the daemon and the plugin takes them on its next step. Show: the code check verifies, the plugin
 *     delivers the values, and the page fetches them once.
 *   - Completed in the app without a save: the same form reopens once («Save on the page first»), with no new push;
 *     the next Completed without a save cancels. The form answer is never read.
 *   - Approvals: one native form (refusal first, no default).
 *   - Every settle cancels the native form still open, closes the page, clears the push and emits `cred.settled`.
 *   - `cred.mobile.enabled: false`: approvals and show refuse with `no-ui`, entry too.
 *
 * Pure: no OpenCode imports. Emission, forms and pages are injected through `attach`.
 */

import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto"
import type { CredClaimOutput, CredRequestEvent, CredRequestField } from "../rpc-ui.js"
import type { FormDraft } from "./ui-forms.js"
import { personSay, spoken } from "./speaking.js"
import { EN, ES } from "./text/cred-text.js"
import type { Locale } from "../gui/i18n.js"

const say = personSay(EN, ES)

export type CredField = {
  key: string
  title: string
  secret: boolean
  value?: string
  required?: boolean
  minLength?: number
  oneOf?: string[]
  /** Edit: an empty answer from the phone page keeps `value` (the current one). */
  keepWhenEmpty?: boolean
}

/** "no-ui": nobody can answer (desktop, TUI or mobile). "no-tunnel": the mobile page needs an HTTPS tunnel. */
export type CredNoReason = "no-ui" | "no-tunnel"

export interface CredUiPort {
  /** Runs `body`, which writes the question, in the language of whoever looks at that session (core/language.ts). */
  speak?: <T>(sessionID: string, body: () => T) => T
  /** Ask the PERSON to type or confirm values. Never returns through the model; values go to the caller only. */
  requestEntry(input: {
    sessionID: string
    directory: string
    kind: "add" | "edit"
    name: string
    fields: CredField[]
    timeoutMs: number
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
  /** Language of the page (core/language.ts). */
  locale?: Locale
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
  /** El código de dos dígitos sale aquí (para el push) y en ningún otro sitio: la página lo pide al guardar o mostrar. */
  create(input: CredPageInput): Promise<{ status: "ok"; id: string; url: string; code: string } | { status: "no-tunnel" | "error" }>
  /** Entry: los valores que la página guardó (con el código correcto). Se entregan una vez y el daemon los borra. */
  take(id: string): Promise<Record<string, string> | null>
  /** Show: entrega los valores a la página (que los pide una vez). */
  deliver(id: string, items: { name: string; field: string; value: string }[]): Promise<boolean>
  /** null: the page does not exist (expired, closed or killed). undefined: the daemon could not be asked (transient). */
  status(id: string): Promise<CredPageStatus | null | undefined>
  /** Reenvíos del código que la página ha pedido (el plugin vuelve a enviar el push). undefined: no se sabe ahora. */
  resends?(id: string): Promise<number | undefined>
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
  /**
   * Push al móvil. Devuelve true solo si un dispositivo lo recibió (la sonda de ui.ts). Entry y show lo necesitan: sin
   * él no hay canal móvil. El aviso inicial no lleva código; el código sale cuando la página se abre (`part: "code"`).
   */
  notify?(input: { requestID: string; sessionID: string; body: string; attention: boolean; part?: "code" }): Promise<boolean>
  /** Quita los push de la petición (el aviso y cada código) y sus sesiones hijas cuando se resuelve. ui.ts solo quita lo que se envió. */
  clearNotice?(requestID: string): Promise<void>
  /**
   * Presencia de las UI en una sesión (core/ui-presence.ts): cada instancia que la muestra, con si está en primer plano,
   * cuándo hubo actividad y si su último reporte es reciente. Sin ella (`undefined`) rige el plazo `fallbackMs`.
   */
  viewers?(sessionID: string, now: number): readonly { focused: boolean; activeAt: number; fresh: boolean }[]
  /**
   * Presencia de una instancia (core/ui-presence.ts isPresent): una reclamación de una instancia que ya no reporta deja
   * de contar (no bloquea el canal móvil ni llena el tope). Con `sessionID` (la sesión de la petición), también deja de
   * contar la instancia que muestra otra sesión. Sin ella, toda reclamación cuenta, como antes.
   */
  isPresent?(instance: string, now: number, sessionID: string): boolean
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
  /** Runs `body` in the language of whoever looks at that session (core/language.ts). Default English. */
  speak?: <T>(sessionID: string, body: () => T) => T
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
  claim(input: { requestID?: unknown; instance?: unknown }, directory: string): CredClaimOutput
  submit(input: { requestID?: unknown; token?: unknown; fields?: unknown }, directory: string): CredReply
  cancel(input: { requestID?: unknown; token?: unknown }, directory: string): CredReply
  /**
   * A claimant gives its claim back (its window stopped showing the request). With `instance`, that instance's claim;
   * without, one anonymous claim (old clients). Settles nothing.
   */
  release(input: { requestID?: unknown; token?: unknown; instance?: unknown }, directory: string): CredReleaseReply
  /** A native form was answered. Returns false when the form is not one of ours. */
  formReplied(formID: string, answer: unknown): boolean
  /** A native form was cancelled. Returns false when the form is not one of ours. */
  formCancelled(formID: string): boolean
  /** Open requests (tests and diagnostics). */
  size(): number
  /**
   * Open (unsettled) requests of one directory, and of one session when given, in the `cred.request` event's shape
   * (`eventOf`): what a window that opened or reloaded missed. Never values, token, page link or code.
   */
  list(input: { directory?: unknown; sessionID?: unknown }): CredRequestEvent[]
  /**
   * Cancels every open request (plugin unload): each form still open is cancelled, each page closed and
   * `cred.settled` emitted, and every waiting tool call resolves as cancelled. The promise resolves once the cleanup
   * (push clears, form and page closes) has finished, or after CLOSE_WAIT_MS at most. Never rejects.
   */
  closeAll(): Promise<void>
}

const FALLBACK_MS = 3_000
/** Una UI con actividad (entrada o foco) en este tiempo cuenta como «en uso» aunque no tenga el foco. */
const RECENT_MS = 2 * 60_000
const ENTRY_MS = 10 * 60_000
const SHOW_TTL_MS = 5 * 60_000
const MAX_FIELD_LENGTH = 16_384
/** Same rule as the presence instance (core/ui-presence.ts parsePresence). A claim with another value counts as anonymous. */
const MAX_INSTANCE_LENGTH = 64
const INSTANCE_PATTERN = /^[A-Za-z0-9._:-]+$/
/** Key prefix of an anonymous claim (old client). Not a valid instance (`#`), so it never collides with one. */
const ANON = "anon#"
const POLL_MS = 1_000
const SHOW_SECONDS = 60
/** Most UIs that may claim one request at once (all get the same token). */
const MAX_CLAIMS = 4
/** Margen que la página de un show vive más allá de la ventana de la petición. */
const SHOW_MARGIN_MS = 30_000
/** Most time closeAll waits for the cleanup of the requests it cancels (plugin unload). */
export const CLOSE_WAIT_MS = 3_000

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
  /** Mobile: the page link, to reopen the form on the same page. */
  pageURL?: string
  /** Mobile, entry and show: the 2-digit code sent in the push. In memory only; never logged, evented or in a form. */
  code?: string
  /** Mobile: the Completed answer arrived and has not been handled yet (see pageStep). */
  completed: boolean
  /** Mobile: the form was reopened once after a Completed without a save. A second one cancels. */
  reopened: boolean
  /** Mobile: the push send (true when a device got it); cleared after it on settle when true. */
  notice?: Promise<boolean>
  /** Mobile, entry and show: the code push went out once the page was bound; `resendsSeen` = resends it answered. */
  codeSent: boolean
  resendsSeen: number
  /** The last code push (true when a device got it); cleared after it on settle when true. */
  codeNotice?: Promise<boolean>
  /**
   * The UIs that claimed the request, keyed by presence instance (0..MAX_CLAIMS live ones). An anonymous claim gets a
   * unique `ANON` key. Every claim gets the same token. Liveness: `liveClaimants`.
   */
  claimants: Map<string, number>
  /**
   * A claim was granted and no release left the request without claimants since. The token alone authorizes submit and
   * cancel while this holds: liveness (`liveClaimants`) only decides the fallback and the cap, never the answer.
   */
  granted: boolean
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
  if (!given || typeof given !== "object" || Array.isArray(given)) return { error: say("fieldsObject") }
  const source = given as Record<string, unknown>
  const values: Record<string, string> = {}
  for (const field of fields) {
    const raw = source[field.key]
    if (raw === undefined) {
      if (field.required) return { error: say("missingField", { field: field.key }) }
      values[field.key] = ""
      continue
    }
    if (typeof raw !== "string") return { error: say("notText", { field: field.key }) }
    if (raw.length > MAX_FIELD_LENGTH) return { error: say("tooLong", { field: field.key }) }
    if (field.required && raw.length === 0) return { error: say("missingField", { field: field.key }) }
    if (raw.length > 0 && field.oneOf !== undefined && !field.oneOf.includes(raw)) return { error: say("oneOf", { field: field.key, list: field.oneOf.join(", ") }) }
    if (raw.length > 0 && field.minLength !== undefined && raw.length < field.minLength) return { error: say("atLeast", { field: field.key, n: field.minLength }) }
    values[field.key] = raw
  }
  return { values }
}

/** Phone answers only: an empty non-secret field marked `keepWhenEmpty` keeps its prefilled value. */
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
  return say(pending.head.mode === "edit" ? "editTitle" : "addTitle", { name: pending.head.name || say("newName") })
}

/** Formulario móvil de una aprobación: una elección (la negativa primero, sin valor por defecto) y, si se pide, `writes`. */
function approvalDraft(pending: Pending): FormDraft {
  return {
    title: pending.head.title ?? say("approval"),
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
        ? [{ key: "writes", type: "boolean" as const, title: say("allowWrites"), default: false }]
        : []),
    ],
  }
}

/**
 * Formulario móvil de entrada o show: solo el enlace a la página (un campo `external`). Desktop y Web no lo pintan,
 * así que no hay formulario allí. No lleva URL en ningún texto ni valor alguno. `again`: la reapertura una vez.
 */
function mobileDraft(pending: Pending, url: string, again = false): FormDraft {
  return {
    title: again ? say("saveFirst") : pending.kind === "show" ? say("showOnPhone") : say("onPhone", { title: entryTitle(pending) }),
    metadata: { apex: "cred", requestID: pending.requestID, kind: pending.kind },
    fields: [{ key: "page", type: "external", url, title: say("openPage") }],
  }
}

/** Texto del aviso inicial (sin código): el push que la sonda de dispositivo espera. Nada más (ni nombre, ni enlace). */
const noticeBody = (): string => say("noticeRequest")

/** Texto del push con el código: el código y nada más (ni nombre, ni enlace, ni valor). */
function pushBodyOf(pending: Pending, code: string): string {
  return say(pending.kind === "show" ? "codeShow" : "codePage", { code })
}



export function createCredUi(options: CredUiOptions = {}): CredUi {
  const fallbackMs = options.fallbackMs ?? FALLBACK_MS
  const mobile: CredMobileOptions = {
    enabled: options.mobile?.enabled ?? true,
    mode: options.mobile?.mode ?? "fallback",
    showSeconds: options.mobile?.showSeconds ?? SHOW_SECONDS,
  }
  const speak = options.speak ?? (<T>(_sessionID: string, body: () => T): T => body())
  const pendings = new Map<string, Pending>()
  let deps: CredUiDeps | undefined
  const pagesOf = (): CredPagePort | undefined => deps?.pages ?? options.pages

  /** A claim's instance, when it is a valid one (same rule as presence). */
  function validInstance(value: unknown): string | undefined {
    return typeof value === "string" && value.length > 0 && value.length <= MAX_INSTANCE_LENGTH && INSTANCE_PATTERN.test(value) ? value : undefined
  }

  /**
   * Claimants that still count. An anonymous one always does (presence cannot tell it). A keyed one counts while presence
   * sees its instance on this request's session; without presence wired, every one counts. A stale or off-session keyed
   * one is forgotten here: a reclaim brings it back. Only the fallback and the cap read this, never submit or cancel.
   */
  function liveClaimants(pending: Pending, now: number = Date.now()): number {
    let live = 0
    for (const key of [...pending.claimants.keys()]) {
      if (key.startsWith(ANON) || deps?.isPresent === undefined || deps.isPresent(key, now, pending.sessionID)) live++
      else pending.claimants.delete(key)
    }
    return live
  }

  /** A live keyed claimant can only go stale by time, so the fallback timer looks again. Anonymous claims never do (as before). */
  function watchable(pending: Pending): boolean {
    if (deps?.isPresent === undefined) return false
    return [...pending.claimants.keys()].every((key) => !key.startsWith(ANON))
  }

  /**
   * After a claim or a release (mobile on, no form open): with no live claimant, the fallback starts as at request start.
   * With live keyed claimants only, it looks again in fallbackMs, so a claimant that goes stale opens the phone form.
   * Anonymous claims, or mobile off, leave no timer (as before).
   */
  function watchClaims(pending: Pending): void {
    clearTimeout(pending.fallbackTimer)
    pending.fallbackTimer = undefined
    if (!mobile.enabled || pending.formID !== undefined || pending.opening) return
    if (liveClaimants(pending) === 0 || watchable(pending)) {
      pending.fallbackTimer = setTimeout(() => void onFallback(pending), fallbackMs)
    }
  }

  /** Cleanup still running (form cancels, page closes, push clears). closeAll waits for them, up to CLOSE_WAIT_MS. */
  const cleanups = new Set<Promise<unknown>>()
  function track(work: Promise<unknown>): void {
    cleanups.add(work)
    const done = () => {
      cleanups.delete(work)
    }
    void work.then(done, done)
  }

  function finish(pending: Pending, result: unknown): void {
    if (pending.settled) return
    pending.settled = true
    clearTimeout(pending.fallbackTimer)
    clearTimeout(pending.deadline)
    if (pending.poll) clearInterval(pending.poll)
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
        track(
          Promise.resolve()
            .then(() => current.cancelForm({ sessionID: pending.sessionID, directory: pending.directory, formID, message: speak(pending.sessionID, () => say("elsewhere")) }))
            .catch(() => undefined),
        )
      }
      const pages = pagesOf()
      if (pending.pageID !== undefined && pages) {
        const pageID = pending.pageID
        track(
          Promise.resolve()
            .then(() => pages.close(pageID))
            .catch(() => undefined),
        )
      }
      // La quita de todos los push de la petición (aviso y códigos) y de sus sesiones hijas. ui.ts espera los envíos en
      // vuelo antes de quitarlos y solo quita los que un dispositivo recibió.
      if ((pending.notice || pending.codeNotice) && current.clearNotice) {
        const requestID = pending.requestID
        track(Promise.resolve().then(() => current.clearNotice?.(requestID)).catch(() => undefined))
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

  /**
   * Un paso del canal de la página (cada segundo, y cuando la persona contesta el formulario):
   *   - Entry «submitted» (guardada con el código): toma los valores y settle; «done» sin settle (la respuesta del `take` se perdió): cancela. Show «verified»: entrega y espera a `done`.
   *   - Página contestada, cortada, muerta o caducada: cancela.
   *   - «Completed» sin guardar: reabre el formulario una vez («Save on the page first»); la siguiente vez, cancela.
   * Sin `busy` concurrente; `settled` se mira antes de tomar o entregar.
   */
  async function pageStep(pending: Pending): Promise<void> {
    const pages = pagesOf()
    if (pending.settled || pending.busy || pending.pageID === undefined || !pages) return
    const pageID = pending.pageID
    pending.busy = true
    try {
      // A transient failure (daemon down, 5xx, fetch error) is not an answer: the step tries again, and the deadline decides.
      const state = await pages.status(pageID).catch(() => undefined)
      if (pending.settled) return
      if (state === undefined) return
      if (state === null || state === "contested" || state === "killed" || state === "closed") {
        finish(pending, { status: "cancelled" })
        return
      }
      // El código sale cuando la página la abre el navegador («bound»), y otra vez por cada reenvío que pida la página.
      if (state === "bound" && pending.code !== undefined) {
        const resends = (await pages.resends?.(pageID).catch(() => undefined)) ?? 0
        if (pending.settled) return
        if (!pending.codeSent || resends > pending.resendsSeen) {
          pending.codeSent = true
          pending.resendsSeen = Math.max(pending.resendsSeen, resends)
          sendCode(pending)
        }
      }
      // «done» on an entry page that is not settled: the daemon handed the values over (`take` wipes them and moves the
      // page to done) but the reply never reached us. They cannot be read twice and nobody else takes them, so waiting
      // only holds the request until its deadline: cancel now and let the person enter them again.
      if (pending.kind === "entry" && state === "done") {
        finish(pending, { status: "cancelled" })
        return
      }
      if (pending.kind === "entry" && state === "submitted") {
        const given = await pages.take(pageID)
        if (pending.settled) return
        // No values yet (a failed call): the next step asks again.
        if (!given) return
        const checked = speak(pending.sessionID, () => checkEntry(pending.fields, given))
        if ("error" in checked) {
          finish(pending, { status: "cancelled" })
          return
        }
        keepEmptyValues(pending.fields, checked.values)
        finish(pending, { status: "submitted", values: checked.values })
        return
      }
      if (pending.kind === "show" && (state === "verified" || state === "delivered") && !pending.delivered) {
        // «delivered» here means our earlier deliver went through but its reply was lost: no second delivery.
        if (state === "delivered") {
          pending.delivered = true
          return
        }
        const items = pending.items.map((item) => ({ name: item.name, field: item.field, value: item.value }))
        const delivered = await pages.deliver(pageID, items)
        if (pending.settled) return
        // Not delivered yet (a failed call): the next step asks again.
        if (delivered) pending.delivered = true
        return
      }
      if (pending.delivered && state === "done") {
        finish(pending, { status: "shown" })
        return
      }
      if (pending.completed) {
        pending.completed = false
        if (pending.reopened || pending.pageURL === undefined) {
          finish(pending, { status: "cancelled" })
          return
        }
        pending.reopened = true
        await reopenPageForm(pending)
      }
    } catch {
      finish(pending, { status: "cancelled" })
    } finally {
      pending.busy = false
    }
  }

  /** Push con el código (ui.ts: id nuevo y sesión hija archivada): uno por página abierta y otro por cada reenvío. */
  function sendCode(pending: Pending): void {
    const current = deps
    if (!current?.notify || pending.code === undefined) return
    pending.codeNotice = current
      .notify({ requestID: pending.requestID, sessionID: pending.sessionID, body: speak(pending.sessionID, () => pushBodyOf(pending, pending.code!)), attention: true, part: "code" })
      .catch(() => false)
  }

  /** Reabre el formulario de la página una vez («Save on the page first»), sin nuevo push. */
  async function reopenPageForm(pending: Pending): Promise<void> {
    const current = deps
    const url = pending.pageURL
    if (!current || url === undefined) {
      finish(pending, { status: "cancelled" })
      return
    }
    pending.opening = true
    let formID: string | null = null
    try {
      formID = await current.openForm({ sessionID: pending.sessionID, directory: pending.directory, draft: speak(pending.sessionID, () => mobileDraft(pending, url, true)) })
    } catch {
      formID = null
    }
    pending.opening = false
    if (pending.settled) {
      if (formID) void Promise.resolve().then(() => current.cancelForm({ sessionID: pending.sessionID, directory: pending.directory, formID: formID as string, message: speak(pending.sessionID, () => say("elsewhere")) })).catch(() => undefined)
      return
    }
    if (!formID) {
      finish(pending, { status: "cancelled" })
      return
    }
    pending.formID = formID
    pending.formAnswered = false
  }

  /**
   * El canal móvil no se pudo abrir. Con «always», la caja de escritorio sigue esperando (y sigue el plazo);
   * en «fallback» nadie más puede contestar, así que la petición se cierra.
   */
  function mobileFailed(pending: Pending, reason: CredNoReason): void {
    pending.opening = false
    if (!pending.alwaysMode && liveClaimants(pending) === 0) finish(pending, { status: "cancelled", reason })
  }

  /**
   * Abre el canal móvil. Aprobación: un formulario nativo y un aviso genérico. Entrada y show: primero la página
   * (que da el código), luego el push con el código (sin él, nadie lo ve: sin dispositivo no hay canal), y solo
   * entonces el formulario con su único campo, el enlace. Sin dispositivo que reciba el push, la página se cierra.
   */
  async function openMobile(pending: Pending): Promise<void> {
    if (pending.settled || pending.opening || pending.formID !== undefined || !deps) return
    const current = deps
    const pages = pagesOf()
    pending.opening = true
    let formID: string | null = null
    try {
      if (pending.kind === "approve") {
        formID = await current.openForm({ sessionID: pending.sessionID, directory: pending.directory, draft: speak(pending.sessionID, () => approvalDraft(pending)) })
        if (pending.settled) {
          pending.opening = false
          if (formID) void Promise.resolve().then(() => current.cancelForm({ sessionID: pending.sessionID, directory: pending.directory, formID: formID as string, message: speak(pending.sessionID, () => say("elsewhere")) })).catch(() => undefined)
          return
        }
        if (formID) {
          pending.formID = formID
          pending.opening = false
          if (current.notify) {
            pending.notice = current.notify({ requestID: pending.requestID, sessionID: pending.sessionID, body: speak(pending.sessionID, () => say("noticeApproval")), attention: false }).catch(() => false)
          }
          return
        }
      } else {
        if (!pages) {
          mobileFailed(pending, "no-tunnel")
          return
        }
        const created = await pages.create({
          kind: pending.kind,
          title: speak(pending.sessionID, () => (pending.kind === "show" ? say("showTitle") : entryTitle(pending))),
          locale: speak(pending.sessionID, spoken),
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
          // Entry: diez minutos. Show: la ventana de la petición más un margen corto.
          ttlMs: pending.kind === "show" ? Math.max(1_000, pending.deadlineAt - Date.now()) + SHOW_MARGIN_MS : ENTRY_MS,
        })
        // Settled while the page was being created: finish() ran before the page existed, so it closed nothing. Close the
        // page here and send no push. The clear is a no-op when nothing reached a device.
        if (pending.settled) {
          if (created.status === "ok") {
            const pageID = created.id
            track(Promise.resolve().then(() => pages.close(pageID)).catch(() => undefined))
          }
          track(Promise.resolve().then(() => current.clearNotice?.(pending.requestID)).catch(() => undefined))
          return
        }
        if (created.status !== "ok") {
          mobileFailed(pending, created.status === "no-tunnel" ? "no-tunnel" : "no-ui")
          return
        }
        pending.code = created.code
        pending.pageID = created.id
        pending.pageURL = created.url
        // El aviso inicial (sin código: la sonda de dispositivo). Sin dispositivo (o sin API) no hay canal: la página se cierra y nada se abre.
        // El código sale después, cuando la página se abre (pageStep).
        const sent = current.notify ? current.notify({ requestID: pending.requestID, sessionID: pending.sessionID, body: speak(pending.sessionID, noticeBody), attention: true }).catch(() => false) : Promise.resolve(false)
        pending.notice = sent
        const reached = await sent
        // Settled while the notice was in flight: finish() ran after pageID and notice were set, so it already closed the
        // page and cleared the push. Nothing more to do here.
        if (pending.settled) return
        if (!reached) {
          pending.pageID = undefined
          pending.pageURL = undefined
          void Promise.resolve().then(() => pages.close(created.id)).catch(() => undefined)
          mobileFailed(pending, "no-ui")
          return
        }
        formID = await current.openForm({ sessionID: pending.sessionID, directory: pending.directory, draft: speak(pending.sessionID, () => mobileDraft(pending, created.url)) })
      }
    } catch {
      formID = null
    }
    pending.opening = false
    if (pending.settled) {
      // Settled while the form was being created: finish could not cancel it yet.
      if (formID) void Promise.resolve().then(() => current.cancelForm({ sessionID: pending.sessionID, directory: pending.directory, formID: formID as string, message: speak(pending.sessionID, () => say("elsewhere")) })).catch(() => undefined)
      return
    }
    if (!formID) {
      mobileFailed(pending, "no-ui")
      return
    }
    pending.formID = formID
    pending.formAnswered = false
    if (pending.pageID !== undefined) pending.poll = setInterval(() => void pageStep(pending), POLL_MS)
  }

  async function onFallback(pending: Pending): Promise<void> {
    if (pending.settled || pending.opening || pending.formID !== undefined) return
    if (liveClaimants(pending) > 0) {
      // A live window holds the claim: look again in fallbackMs, so that once its instance goes stale the phone form opens.
      if (mobile.enabled && watchable(pending)) pending.fallbackTimer = setTimeout(() => void onFallback(pending), fallbackMs)
      return
    }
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
        completed: false,
        reopened: false,
        claimants: new Map(),
        granted: false,
        opening: false,
        formAnswered: false,
        busy: false,
        delivered: false,
        codeSent: false,
        resendsSeen: 0,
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
    speak,
    requestEntry(input) {
      return start<{ status: "submitted"; values: Record<string, string> } | { status: "cancelled" | "timeout"; reason?: CredNoReason }>(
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
            { id: "deny", label: speak(input.sessionID, () => say("deny")) },
            { id: "show", label: speak(input.sessionID, () => say("show")) },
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
      // Take-over: a GUI/TUI claim is granted even while the phone form or page is open. Its submit or cancel
      // settles the request and closes the phone form and page (finish), so the first answer wins.
      // The claimant: its presence instance (a reclaim from the same instance adds nothing), or an anonymous one (old client).
      const key = validInstance(input?.instance) ?? `${ANON}${randomUUID()}`
      if (!pending.claimants.has(key) && liveClaimants(pending) >= MAX_CLAIMS) return { status: "claimed" }
      const phoneOpen = pending.formID !== undefined || pending.pageID !== undefined || pending.opening
      pending.claimants.set(key, Date.now())
      pending.granted = true
      watchClaims(pending)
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
        ...(phoneOpen ? { phoneOpen: true } : {}),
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
        if (!pending.granted || !sameToken(pending.token, input.token)) return { status: "refused" }
        if (pending.kind === "entry") {
          const checked = speak(pending.sessionID, () => checkEntry(pending.fields, input.fields))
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
        if (!pending.granted || !sameToken(pending.token, input.token)) return { status: "refused" }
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
        if (pending.claimants.size === 0 || !sameToken(pending.token, input.token)) return { status: "refused" }
        // With an instance: that instance's claim. Without: one anonymous claim (old client, as before).
        const instance = validInstance(input?.instance)
        const key = instance ?? [...pending.claimants.keys()].find((item) => item.startsWith(ANON))
        if (key === undefined || !pending.claimants.has(key)) return { status: "refused" }
        pending.claimants.delete(key)
        // No claimant left: the token no longer answers (granted off) until a new claim grants it again.
        if (pending.claimants.size === 0) pending.granted = false
        // Fallback with no live claimant left and no form open: the timer starts again, as at request start.
        // Mobile off: nothing to open, so no timer (it would cancel the request).
        watchClaims(pending)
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
        // Completed in the app (the form has only the link, so the answer is ignored). The page step decides: a saved
        // page settles; otherwise the form reopens once, and the next Completed without a save cancels.
        if (pending.kind === "entry" || pending.kind === "show") {
          pending.formID = undefined
          pending.completed = true
          void pageStep(pending)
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
    list(input) {
      const directory = typeof input?.directory === "string" ? input.directory : ""
      const sessionID = typeof input?.sessionID === "string" && input.sessionID !== "" ? input.sessionID : undefined
      if (directory === "") return []
      return [...pendings.values()]
        .filter((pending) => !pending.settled && pending.directory === directory && (sessionID === undefined || pending.sessionID === sessionID))
        .map(eventOf)
    },
    async closeAll() {
      for (const pending of [...pendings.values()]) finish(pending, { status: "cancelled" })
      let timer: ReturnType<typeof setTimeout> | undefined
      const limit = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, CLOSE_WAIT_MS)
      })
      await Promise.race([Promise.allSettled([...cleanups]), limit])
      clearTimeout(timer)
    },
  }
}
