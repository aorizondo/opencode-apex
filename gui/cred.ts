/**
 * apex credentials for OpenCode Desktop (contract 1.22). The request opens in a dialog by itself (`ctx.AddDialog`,
 * `Dialog.Open`); when the host has no dialog, or refuses to open it, the card is drawn inline above the composer
 * (slot `composer.before`), where Desktop docks its own permission and question forms. While the dialog is claimed
 * and closed, a strip above the composer brings it back.
 *
 * Protocol (core/cred-ui.ts, same as client/tui.tsx):
 *   - `rpc.apex-ui.cred.request` reaches every UI: metadata only. It is queued.
 *   - This window claims only the request of the session it shows (route: session and directory, not the server
 *     ID, which differs between events and routes). Others
 *     stay unclaimed, so in `fallback` mode the phone form can still open for them. Leaving that session with
 *     the request unanswered gives the claim back (`cred.release`); the request is claimed again on return.
 *   - `cred.claim` claims it. Its REPLY carries the token and the values to show. Up to 4 UIs (desktop,
 *     TUI) claim the same request and get the same token; a 5th gets `claimed`, and with the mobile form
 *     open it answers `fallback`. `phoneOpen: true` in the reply: a phone page is also open for it.
 *   - `cred.submit` / `cred.cancel` carry the token. The first accepted one settles the request for every
 *     claimant. An approved show returns its values only in that reply.
 *   - `rpc.apex-ui.cred.settled` closes the card or dialog: the request was answered another way (here or in another UI).
 *
 * Wire shapes (bundled goal plugin, packages/desktop/plugins/goal/init.js:117-133, 261-267):
 *   - `Server.RpcAsync` resolves with the HTTP body, so the method's result is `res.json.output`.
 *   - An event's `data` may be the payload or its envelope (`{ data: payload }`).
 *
 * Values: typed ones live in host editors (ctx.CreateEditor, `secure`); shown ones in plugin memory until
 * the request closes. They never go to an event, a log or a toast.
 */

import plugin from "@opencode/plugin"
import { onLanguage } from "./language"
import ui from "@opencode/ui"
import { windowInstance } from "./presence"
import { CRED_REQUEST_EVENT, CRED_SETTLED_EVENT, RPC_ID } from "./cred-types"
import type { CredClaimGranted, CredReply, CredRequestField } from "./cred-types"
import {
  CLAIM_TIMEOUT_SECONDS,
  SWEEP_SECONDS,
  claimStatusOf,
  fieldGroups,
  dismissOutcome,
  focusIndexOf,
  isCardLeft,
  isClaimStale,
  isGoneReply,
  isHeldRequest,
  isRefusedReply,
  phoneOpenNote,
  phoneOpenOf,
  refusedNotice,
  replyClosesCard,
  replyErrorOf,
  routeShowsSession,
  stripLabelOf,
  surfaceOf,
} from "./cred-model"
import { say as sayText, type EN } from "./cred-text"
import { onServerEvents } from "./server-events"

/** One host editor per input field. A request with more fields than this is cancelled by the server. */
const MAX_FIELDS = 8
/** An approved show keeps its values on screen this long, then clears them (as the TUI does). */
const SHOW_TTL_SECONDS = 300
/** The plugin's dialog id: one dialog per plugin is open at a time. */
const DIALOG_ID = "cred"

/** The result of a host RPC call: the HTTP body (`json`) or the failure (`error`). */
type RpcResult = { ok: boolean; json?: unknown; error?: string }

type Obj = Record<string, unknown>

/** A node of the host UI, as the layout helpers return it. */
type Node = ReturnType<typeof ui.text>

/** What this file uses of the window's Dialog service (`ctx.GetService("Dialog")`). */
interface DialogLike {
  Open(id: string, data?: Obj): void
  Close(): void
  IsOpen(id: string): boolean
}

interface Queued {
  requestID: string
  sessionID: string
  /** The server key of the request's events (`event.serverId`), or undefined before this window heard one. */
  serverID: string | undefined
  directory: string | undefined
}

/**
 * The RPC target of a request: the server key its events carry, else none (the window's own server, as `ui.presence`
 * and `gui/settings.ts` send). Never the route's server key: routes name the server `sidecar`, events `local`.
 */
function targetOf(serverID: string | undefined, directory: string | undefined): { server?: string; directory?: string } {
  return serverID ? { server: serverID, directory } : { directory }
}

interface Current extends Queued {
  granted: CredClaimGranted
  /** Where it is drawn: the dialog, or the card above the composer (fallback). */
  surface: "dialog" | "card"
  /** The dialog was dismissed (Esc, X, outside): hidden, the claim kept; the strip reopens it. */
  hidden: boolean
  /** Values of an approved show. Only after «Show the values». */
  shown: { name: string; field: string; value: string }[] | undefined
  writes: boolean
  error: string | undefined
  /** Done (answered, cancelled, closed or expired): nothing more is sent. */
  settled: boolean
  /** This card sent the answer: the `cred.settled` that follows is its own, not another UI's (tui.tsx:335). */
  answered: boolean
}

function isObj(value: unknown): value is Obj {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

/** The event's payload: bare, or wrapped in its envelope as `{ data }`. */
function payloadOf(data: unknown): Obj | undefined {
  if (!isObj(data)) return undefined
  if (str(data.requestID) || str(data.sessionID) || isObj(data.form)) return data
  return isObj(data.data) ? data.data : data
}

/** The RPC method's result inside the HTTP body (`{ output }`, or `{ data: { output } }`). */
function outputOf(res: { ok: boolean; json?: unknown } | undefined): unknown {
  if (!res?.ok || !isObj(res.json)) return undefined
  if ("output" in res.json) return res.json.output
  return isObj(res.json.data) && "output" in res.json.data ? res.json.data.output : undefined
}

type WindowCtx = Parameters<Parameters<typeof plugin.defineWindow>[0]>[0]

/** The credential request of the window: claims, draws (dialog or card) and answers `apex-ui` credential requests (gui/init.ts is the entry). */
export function attachCred(ctx: WindowCtx): void {
  const App = ctx.GetService("App")
  const Server = ctx.GetService("Server")
  const Toast = ctx.GetService("Toast")
  const locale = (): string => App.Locale()
  const say = (key: keyof typeof EN, vars?: Record<string, string | number>): string => sayText(locale(), key, vars)
  const changed = ctx.CreateSignal()
  const editors = Array.from({ length: MAX_FIELDS }, () => ctx.CreateEditor())

  let queue: Queued[] = []
  /** The claim in flight: `abandoned` when another way answered the request meanwhile, or the sweep gave it up. */
  let claimTicket: { item: Queued; started: number; abandoned: boolean } | undefined
  let current: Current | undefined
  /** Chosen option of each `oneOf` field (select), by field index. Cleared with the editors. */
  let picks: string[] = []
  /** The server key of the last `rpc.apex-ui.` event this window heard (see `targetOf`). */
  let lastEventServerID: string | undefined
  /** Requests this window knows are settled (bounded, oldest dropped): a later `cred.pending` or event never queues them. */
  const settledIDs = new Set<string>()

  // The dialog that opens by itself with the form. Absent (no AddDialog, no Dialog service, or either throws): the
  // card is drawn above the composer instead.
  let dialog: DialogLike | undefined
  let dialogContribution: { Withdraw(): void } | undefined
  let dialogLocale = ""
  // The dialog's title is fixed when it is added: another interface language adds it again.
  const addDialog = (): void => {
    dialogLocale = locale()
    dialogContribution = ctx.AddDialog({
      id: DIALOG_ID,
      title: say("dialogTitle"),
      size: "normal",
      render: () => dialogBody(),
      onDismiss: () => dismissed(),
    })
  }
  try {
    dialog = ctx.GetService("Dialog")
    addDialog()
  } catch (e) {
    dialog = undefined
    console.warn(`apex: dialog unavailable, the credential card is drawn instead: ${errorText(e)}`)
  }
  /** Adds the dialog again when the language changed since it was added (not while it is open). */
  const refreshDialog = (): void => {
    if (!dialog || dialogLocale === locale() || dialog.IsOpen(DIALOG_ID)) return
    dialogContribution?.Withdraw()
    addDialog()
  }
  onLanguage(App, () => {
    refreshDialog()
    changed.Fire()
  })

  async function call(c: Current, method: "cred.submit" | "cred.cancel", fields?: Obj): Promise<CredReply> {
    c.answered = true
    const res = await Server.RpcAsync(
      RPC_ID,
      method,
      { requestID: c.requestID, token: c.granted.token, ...(fields ? { fields } : {}) },
      targetOf(c.serverID, c.directory),
    ).catch((e: unknown) => ({ ok: false, json: undefined, error: e instanceof Error ? e.message : String(e) }))
    const out = outputOf(res)
    if (!isObj(out)) {
      console.warn(`apex: ${method} failed for request ${c.requestID}: ${res.error ?? "no reply"}`)
      return { status: "error", error: res.error ?? "no-reply" }
    }
    return out as unknown as CredReply
  }

  /** Opens the dialog for the claimed request. False when there is no dialog or the host refused it. */
  function openDialog(c: Current): boolean {
    if (!dialog) return false
    try {
      refreshDialog()
      dialog.Open(DIALOG_ID, { requestID: c.requestID })
      return true
    } catch (e) {
      console.warn(`apex: dialog of request ${c.requestID} did not open, the card is drawn instead: ${errorText(e)}`)
      return false
    }
  }

  /** Closes the dialog when it is this request's and still open. A host Esc or X has already closed it. */
  function closeDialog(c: Current): void {
    if (c.surface !== "dialog" || !dialog) return
    try {
      if (dialog.IsOpen(DIALOG_ID)) dialog.Close()
    } catch (e) {
      console.warn(`apex: closing the dialog failed: ${errorText(e)}`)
    }
  }

  /** Clears the request's values (editors and shown list) and lets it go. */
  function finish(c: Current): void {
    if (c.settled) return
    c.settled = true
    // Answered here: the server settled it, so a later `cred.pending` must not queue it again.
    if (c.answered) rememberSettled(c.requestID)
    for (const editor of editors.slice(0, c.granted.fields?.length ?? 0)) editor.SetText("")
    picks = []
    c.shown = undefined
    if (current !== c) return
    closeDialog(c)
    current = undefined
    changed.Fire()
    void pump()
  }

  /**
   * The card keeps open when its settle reply does not close it (a failed call, a refusal): the error shows and the
   * person can try again. The request is still open, so it is not marked answered.
   */
  function keepOpen(c: Current, reply: CredReply): void {
    // «refused»: this window lost its claim, so a retry here cannot work. Close with a notice; the request may still
    // be open in another UI, and `cred.pending` can bring it back (it is not remembered as settled).
    if (isRefusedReply(reply)) {
      c.answered = false
      Toast.Info(refusedNotice(locale()))
      finish(c)
      return
    }
    c.answered = false
    c.error = replyErrorOf(reply, locale())
    changed.Fire()
  }

  async function cancel(c: Current): Promise<void> {
    if (c.settled) return
    const reply = await call(c, "cred.cancel")
    if (c.settled) return
    if (!replyClosesCard(reply)) return keepOpen(c, reply)
    finish(c)
  }

  /** Esc, the dialog's X or a press outside: the dialog hides and the claim stays. Only the dialog's Cancel cancels. */
  function dismissed(): void {
    const c = current
    if (!c || c.settled || c.surface !== "dialog") return
    // Values already shown are not kept behind a hidden dialog: closing the view ends it.
    if (c.shown) return finish(c)
    if (dismissOutcome("dismiss") === "hide") {
      c.hidden = true
      changed.Fire()
    }
  }

  async function save(c: Current): Promise<void> {
    if (c.settled) return
    const fields = Object.fromEntries(
      (c.granted.fields ?? []).map((field, i) => [field.key, field.oneOf ? (picks[i] ?? "") : (editors[i]?.Text() ?? "")]),
    )
    const reply = await call(c, "cred.submit", fields)
    if (c.settled) return
    // «gone»: the server no longer holds the request (its `cred.settled` was lost, e.g. across a plugin reload).
    if (isGoneReply(reply)) {
      console.warn(`apex: request ${c.requestID} is no longer open; its card closes`)
      // Usually the phone page saved first: say so, or the person thinks their typed values were saved.
      Toast.Info(say("alreadyAnswered"))
      finish(c)
      return
    }
    if (isRefusedReply(reply)) return keepOpen(c, reply)
    if (reply.status !== "accepted") {
      // Not accepted (a missing field): the request is still open, so a later settle is another UI's.
      c.answered = false
      c.error = replyErrorOf(reply, locale())
      changed.Fire()
      return
    }
    finish(c)
  }

  async function answer(c: Current, option: string): Promise<void> {
    if (c.settled) return
    const reply = await call(c, "cred.submit", { option, writes: c.granted.writesCheckbox === true && c.writes })
    if (c.settled) return
    if (!replyClosesCard(reply)) return keepOpen(c, reply)
    finish(c)
  }

  /** «Show the values»: the server hands the values over in the reply of the approving submit. */
  async function reveal(c: Current): Promise<void> {
    if (c.settled) return
    const reply = await call(c, "cred.submit", { option: "show" })
    if (c.settled) return
    if (!replyClosesCard(reply)) return keepOpen(c, reply)
    if (reply.status !== "accepted" || !reply.items) return finish(c)
    c.shown = reply.items
    changed.Fire()
    task.delay(SHOW_TTL_SECONDS, () => finish(c))
  }

  /** Brings a claimed request back: the dialog again (its typed values are still in the editors), or the card when the host refuses the dialog. */
  function reopen(c: Current): void {
    if (c.settled) return
    if (!openDialog(c)) {
      c.surface = "card"
      changed.Fire()
      return
    }
    c.hidden = false
    changed.Fire()
  }

  /**
   * The window shows this request's session: only then its request can be drawn here. Matched by session ID (and the
   * directory when both are known), not by server: the same server has different IDs in an event and in the route
   * (live, OpenCode Web 2.6.6: event `local`, route `sidecar`), and that mismatch kept every card from showing.
   */
  function showsRequest(item: Queued): boolean {
    return routeShowsSession(App.Route(), item.sessionID, item.directory)
  }

  /** The claim call, given up after CLAIM_TIMEOUT_SECONDS (a reload can leave it unanswered forever). */
  function claimWithin(item: Queued): Promise<RpcResult> {
    const call = Server.RpcAsync(RPC_ID, "cred.claim", { requestID: item.requestID, instance: windowInstance }, targetOf(item.serverID, item.directory))
      .catch((e: unknown) => ({ ok: false, json: undefined, error: e instanceof Error ? e.message : String(e) }) as RpcResult)
    const timeout = new Promise<RpcResult>((resolve) => {
      task.delay(CLAIM_TIMEOUT_SECONDS, () => resolve({ ok: false, json: undefined, error: "claim timed out" }))
    })
    return Promise.race([call, timeout])
  }

  /** Claims the next queued request this window shows and draws it (dialog, or card). One at a time. Others wait unclaimed. */
  async function pump(): Promise<void> {
    if (current || claimTicket !== undefined) return
    const next = queue.find((item) => showsRequest(item))
    if (!next) return
    queue = queue.filter((item) => item !== next)
    const ticket = { item: next, started: Date.now(), abandoned: false }
    claimTicket = ticket
    const res = await claimWithin(next)
    if (claimTicket === ticket) claimTicket = undefined
    const late = ticket.abandoned
    const reply = outputOf(res)
    const status = claimStatusOf(reply, !res.ok)
    console.info(`apex: credential claim ${status} for request ${next.requestID}${late ? " (answered elsewhere meanwhile)" : ""}${res.error ? `: ${res.error}` : ""}`)
    if (late && isObj(reply) && status === "granted" && typeof reply.token === "string") {
      // Granted after another way answered it (or the sweep gave it up): give the claim back, it is not drawn.
      void Server.RpcAsync(RPC_ID, "cred.release", { requestID: next.requestID, token: reply.token, instance: windowInstance }, targetOf(next.serverID, next.directory))
        .catch((e: unknown) => console.warn(`apex: release of request ${next.requestID} failed: ${errorText(e)}`))
    }
    if (!isObj(reply) || reply.status !== "granted" || late) return pump()
    current = { ...next, granted: reply as unknown as CredClaimGranted, surface: "card", hidden: false, shown: undefined, writes: false, error: undefined, settled: false, answered: false }
    // Edit: the claim reply carries the current values (prefill); finish() clears them.
    picks = (current.granted.fields ?? []).map((field) => selectedOf(field))
    ;(current.granted.fields ?? []).forEach((field, i) => {
      if (!field.oneOf) editors[i]?.SetText(field.value ?? "")
    })
    current.surface = surfaceOf(dialog !== undefined, openDialog(current))
    changed.Fire()
    if (current.granted.kind === "entry") focusField(focusIndexOf(current.granted.fields ?? []))
    Toast.Info(
      current.surface === "dialog"
        ? say("openedDialog", { name: current.granted.name })
        : say("openedCard", { name: current.granted.name }),
    )
  }

  /** Focus to a field's editor. A field not drawn yet (the dialog is still opening) cannot take it: logged, not thrown. */
  function focusField(i: number): void {
    try {
      editors[i]?.Focus()
    } catch (e) {
      console.warn(`apex: focus of field ${i} failed: ${errorText(e)}`)
    }
  }

  function rememberSettled(requestID: string): void {
    settledIDs.add(requestID)
    if (settledIDs.size > 256) settledIDs.delete(settledIDs.values().next().value as string)
  }

  /** Queues a request unless the window holds it or knows it is settled, then pumps. The event and `cred.pending` both come here. */
  function enqueue(item: Queued): void {
    const held = [current?.requestID, claimTicket?.item.requestID, ...queue.map((queued) => queued.requestID)].filter(
      (id): id is string => id !== undefined,
    )
    if (isHeldRequest(item.requestID, held, settledIDs)) return
    queue.push(item)
    void pump()
  }

  /**
   * A window that opens, reloads or enters a session asks for that session's open requests: those were announced by
   * `cred.request` while no window was there to hear it. They go through `enqueue`, like the event.
   */
  function refreshPending(): void {
    const route = App.Route()
    if (route.kind !== "session" || !route.sessionId || !route.directory) return
    const { sessionId, directory } = route
    // Same key as the claim the request will get (`targetOf`): the events' server key, or none before one was heard.
    const serverID = lastEventServerID
    void Server.RpcAsync(RPC_ID, "cred.pending", { directory, sessionID: sessionId }, targetOf(serverID, directory))
      .then((res) => {
        const out = outputOf(res)
        if (!isObj(out) || !Array.isArray(out.requests)) return
        for (const raw of out.requests) {
          if (!isObj(raw)) continue
          enqueue({ requestID: str(raw.requestID) ?? "", sessionID: str(raw.sessionID) ?? "", serverID, directory: str(raw.directory) ?? directory })
        }
      })
      .catch((e: unknown) => console.warn(`apex: cred.pending failed: ${errorText(e)}`))
  }

  /** `cred.settled`: another way (mobile or another window) answered the request. Its card or dialog closes. */
  function settledElsewhere(requestID: string): void {
    rememberSettled(requestID)
    queue = queue.filter((item) => item.requestID !== requestID)
    if (claimTicket?.item.requestID === requestID) claimTicket.abandoned = true
    const c = current
    if (!c || c.requestID !== requestID || c.settled || c.answered) return
    finish(c)
    Toast.Info(say("answeredElsewhere"))
  }

  // --- Pieces (shared by the dialog and the card) -------------------------------------------------

  function frame(children: Node[]) {
    return ui.frame(
      { direction: "col", w: "full", px: 12, py: 10, gap: 10, fill: "surface-1", border: "border-weak", borderWidth: 1, radius: 8 },
      children,
    )
  }

  function header(c: Current, title: string) {
    return ui.row({ gap: 8, align: "center" }, [
      ui.badge({ text: say("brand"), variant: "accent" }),
      ui.text(title, { weight: "semibold" }),
      ...(c.granted.reason ? [ui.text(c.granted.reason, { size: 12, color: "text-weak" })] : []),
    ])
  }

  /** The title of the request: the card's header and the dialog's title. */
  function titleOf(c: Current): string {
    if (c.granted.kind === "entry") return say(c.granted.mode === "edit" ? "entryEdit" : "entryAdd", { name: c.granted.name })
    if (c.granted.kind === "show") return c.shown ? c.granted.name : (c.granted.title ?? c.granted.name)
    return c.granted.title ?? say("approval")
  }

  /** The line under the title when a phone page or form is also open for the request. */
  function phoneOf(c: Current): Node[] {
    return phoneOpenOf(c.granted) ? [ui.text(phoneOpenNote(locale()), { size: 12, color: "text-weak" })] : []
  }

  function errorOf(c: Current): Node[] {
    return c.error ? [ui.text(c.error, { color: "status-danger" })] : []
  }

  /** The option a `oneOf` field starts on: its proposed value when allowed, else the first option. */
  function selectedOf(field: CredRequestField & { value?: string }): string {
    const options = field.oneOf ?? []
    if (options.includes(field.value ?? "")) return field.value ?? ""
    return options[0] ?? ""
  }

  /** One field: its label above it (required ones marked), then its input at the full width. */
  function fieldNode(c: Current, i: number): Node[] {
    const field = c.granted.fields?.[i]
    if (!field) return []
    const label = field.required ? `${field.title} *` : field.title
    if (field.oneOf) {
      // A choice, never free text: a select of the allowed values.
      return [
        ui.col({ gap: 4, w: "full" }, [
          ui.text(label, { size: 12, color: "text-weak" }),
          ui.select({
            key: `cred-${i}`,
            label: field.title,
            w: "full",
            value: picks[i] ?? "",
            options: field.oneOf.map((value) => ({ value, label: value })),
            onChange: (event) => {
              picks[i] = event.value ?? picks[i] ?? ""
              changed.Fire()
            },
          }),
        ]),
      ]
    }
    // A field without an editor (beyond MAX_FIELDS) is not drawn: the server rejects it as «missing field».
    const editor = editors[i]
    if (!editor) return []
    return [
      ui.col({ gap: 4, w: "full" }, [
        ui.text(label, { size: 12, color: "text-weak" }),
        ui.field({ editor, w: "full", secure: field.secret, label: field.title, placeholder: field.required ? say("required") : undefined, onSubmit: () => void save(c) }),
      ]),
    ]
  }

  /** The fields: the required ones first, then a «Optional» heading and the optional ones. */
  function fieldsOf(c: Current): Node[] {
    const groups = fieldGroups(c.granted.fields ?? [])
    const optionalHead: Node[] =
      groups.required.length > 0 && groups.optional.length > 0 ? [ui.text(say("optional"), { size: 12, color: "text-weak", weight: "semibold" })] : []
    return [...groups.required.flatMap((i) => fieldNode(c, i)), ...optionalHead, ...groups.optional.flatMap((i) => fieldNode(c, i))]
  }

  /** The buttons of a request, at the right: the others first (Cancel), then the primary one. */
  function actions(primary: Node[], others: Node[]) {
    return ui.row({ gap: 8, justify: "end" }, [...others, ...primary])
  }

  function cancelButton(c: Current) {
    return ui.button({ text: say("cancel"), variant: "ghost", size: "small", onPress: () => void cancel(c) })
  }

  /** Entry (add or edit): the fields, the error above the buttons, Cancel and Save. */
  function entryBody(c: Current): Node[] {
    return [
      ...fieldsOf(c),
      ...errorOf(c),
      actions([ui.button({ text: say("save"), variant: "submit", size: "small", onPress: () => void save(c) })], [cancelButton(c)]),
    ]
  }

  /** Show, before «Show the values»: the refusal first (the server's), then show. */
  function showAskBody(c: Current): Node[] {
    const options = c.granted.options ?? []
    const primary = options.filter((option) => option.id === "show")
    const others = options.filter((option) => option.id !== "show")
    return [
      ...errorOf(c),
      actions(
        primary.map((option) => ui.button({ text: option.label, variant: "submit", size: "small", onPress: () => void reveal(c) })),
        others.length > 0 ? others.map((option) => ui.button({ text: option.label, variant: "ghost", size: "small", onPress: () => void cancel(c) })) : [cancelButton(c)],
      ),
    ]
  }

  function showRevealBody(c: Current): Node[] {
    return [
      ...(c.shown ?? []).map((item) =>
        ui.col({ gap: 4, w: "full" }, [
          ui.text(item.field, { size: 12, color: "text-weak" }),
          ui.text(item.value, { mono: true, selectable: true, wrap: true }),
        ]),
      ),
      actions([], [ui.button({ text: say("close"), variant: "ghost", size: "small", onPress: () => finish(c) })]),
    ]
  }

  function approveBody(c: Current): Node[] {
    return [
      ...(c.granted.description ? [ui.text(c.granted.description, { color: "text-weak" })] : []),
      ...(c.granted.writesCheckbox
        ? [
            ui.checkbox({
              text: say("writes"),
              checked: c.writes,
              onChange: (event) => {
                c.writes = event.checked === true
                changed.Fire()
              },
            }),
          ]
        : []),
      ...errorOf(c),
      actions(
        (c.granted.options ?? []).map((option) => ui.button({ text: option.label, variant: "submit", size: "small", onPress: () => void answer(c, option.id) })),
        [cancelButton(c)],
      ),
    ]
  }

  /** The body of the request for its kind, below the title and the phone line. */
  function bodyOf(c: Current): Node[] {
    if (c.granted.kind === "entry") return entryBody(c)
    if (c.granted.kind === "show") return c.shown ? showRevealBody(c) : showAskBody(c)
    return approveBody(c)
  }

  /** The inline card above the composer (fallback when the dialog is not available). */
  function card(c: Current) {
    return frame([header(c, titleOf(c)), ...phoneOf(c), ...bodyOf(c)])
  }

  /** The dialog's content: the host's header (title, reason, close button), then the same body as the card. */
  function dialogBody() {
    const c = current
    if (!c || c.surface !== "dialog" || c.settled || c.hidden) return null
    return ui.col({ gap: 12, w: "full" }, [
      ui.dialogHeader({ title: titleOf(c), badge: say("brand"), description: c.granted.reason }),
      ui.col({ gap: 12, w: "full", px: 16, pb: 16 }, [...phoneOf(c), ...bodyOf(c)]),
    ])
  }

  /** While the request is claimed and its dialog is open or hidden: one line above the composer that brings the dialog back. */
  function strip(c: Current) {
    return frame([
      ui.row({ gap: 8, align: "center" }, [
        ui.button({ text: stripLabelOf(c.granted.name, locale()), help: say("stripHelp"), variant: "ghost", size: "small", onPress: () => reopen(c) }),
      ]),
    ])
  }

  // Leaving the session of an unanswered request: give the claim back (the request stays open, nothing settles),
  // drop the card or dialog and queue the request again, so pump claims it when the session is shown again.
  function leave(c: Current): void {
    // One release per claim: finish() below sets `settled` in this same block, so the guard above stops a second one.
    void Server.RpcAsync(RPC_ID, "cred.release", { requestID: c.requestID, token: c.granted.token, instance: windowInstance }, targetOf(c.serverID, c.directory))
      .catch((e: unknown) => console.warn(`apex: release of request ${c.requestID} failed: ${errorText(e)}`))
    queue.unshift({ requestID: c.requestID, sessionID: c.sessionID, serverID: c.serverID, directory: c.directory })
    finish(c)
  }

  App.RouteChanged.Connect(() => {
    const c = current
    if (c && isCardLeft(c, showsRequest(c))) leave(c)
    refreshPending()
    void pump()
  })

  /** Every few seconds: a claim unanswered past its timeout is given up, and the next request is pumped. */
  function sweep(): void {
    // Only an in-flight claim (claimTicket) can go stale. A granted claim, shown or hidden, is never timed out here.
    const ticket = claimTicket
    if (ticket && isClaimStale(ticket.started, Date.now())) {
      // Given up: the request goes back in the queue; a late grant is released by pump.
      console.warn(`apex: credential claim of request ${ticket.item.requestID} got no answer; it is claimed again`)
      ticket.abandoned = true
      claimTicket = undefined
      queue.unshift(ticket.item)
    }
    const c = current
    if (c && isCardLeft(c, showsRequest(c))) leave(c)
    void pump()
  }

  function watch(): void {
    sweep()
    task.delay(SWEEP_SECONDS, watch)
  }
  watch()

  ctx.AddSlot({
    id: "cred",
    at: "composer.before",
    // Editor versions change with text, caret and focus: without them in the key the fields never redraw.
    render: (view, props) =>
      view.Memo("apex-cred", `${locale()}:${props.sessionId ?? ""}:${props.draft}:${changed.Version()}:${editors.map((e) => e.Version()).join(",")}`, () => {
        if (props.draft) return null
        const c = current
        if (!c || c.sessionID !== props.sessionId) return null
        return c.surface === "dialog" ? strip(c) : card(c)
      }),
  })

  // --- Event sources ------------------------------------------------------------------------------

  onServerEvents(Server, "rpc.apex-ui.").Connect((event) => {
    const data = payloadOf(event.data)
    const requestID = str(data?.requestID)
    if (!requestID) return
    lastEventServerID = event.serverId
    if (event.type === CRED_REQUEST_EVENT) {
      enqueue({
        requestID,
        sessionID: str(data?.sessionID) ?? "",
        serverID: event.serverId,
        directory: str(data?.directory) ?? event.directory,
      })
      return
    }
    if (event.type === CRED_SETTLED_EVENT) settledElsewhere(requestID)
  })

  // A window that opens or reloads while a request is pending: the request's event was sent before it existed.
  refreshPending()
}
