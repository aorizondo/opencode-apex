/**
 * apex credentials for OpenCode Desktop (contract 1.22): an inline card above the composer
 * (slot `composer.before`), where Desktop docks its own permission and question forms.
 *
 * Protocol (core/cred-ui.ts, same as client/tui.tsx):
 *   - `rpc.apex-ui.cred.request` reaches every UI: metadata only. It is queued.
 *   - This window claims only the request of the session it shows (route: server, session, directory). Others
 *     stay unclaimed, so in `fallback` mode the phone form can still open for them. Leaving that session with
 *     the card unanswered gives the claim back (`cred.release`); the request is claimed again on return.
 *   - `cred.claim` claims it. Its REPLY carries the token and the values to show. Up to 4 UIs (desktop,
 *     TUI) claim the same request and get the same token; a 5th gets `claimed`, and with the mobile form
 *     open it answers `fallback`.
 *   - `cred.submit` / `cred.cancel` carry the token. The first accepted one settles the request for every
 *     claimant. An approved show returns its values only in that reply.
 *   - `rpc.apex-ui.cred.settled` closes the card: the request was answered another way (here or in another UI).
 *
 * Wire shapes (bundled goal plugin, packages/desktop/plugins/goal/init.js:117-133, 261-267):
 *   - `Server.RpcAsync` resolves with the HTTP body, so the method's result is `res.json.output`.
 *   - An event's `data` may be the payload or its envelope (`{ data: payload }`).
 *
 * Values: typed ones live in host editors (ctx.CreateEditor, `secure`); shown ones in plugin memory until
 * the card closes. They never go to an event, a log or a toast.
 */

import plugin from "@opencode/plugin"
import ui from "@opencode/ui"
import { CRED_REQUEST_EVENT, CRED_SETTLED_EVENT, RPC_ID } from "./cred-types"
import type { CredClaimGranted, CredReply, CredRequestField } from "./cred-types"

/** One host editor per input field. A request with more fields than this is cancelled by the server. */
const MAX_FIELDS = 8
/** An approved show keeps its values on screen this long, then clears them (as the TUI does). */
const SHOW_TTL_SECONDS = 300

type Obj = Record<string, unknown>

interface Queued {
  requestID: string
  sessionID: string
  serverID: string
  directory: string | undefined
}

interface Current extends Queued {
  granted: CredClaimGranted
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

/** The credential card of the window: claims, draws and answers `apex-ui` credential requests (gui/init.ts is the entry). */
export function attachCred(ctx: WindowCtx): void {
  const App = ctx.GetService("App")
  const Server = ctx.GetService("Server")
  const Toast = ctx.GetService("Toast")
  const changed = ctx.CreateSignal()
  const editors = Array.from({ length: MAX_FIELDS }, () => ctx.CreateEditor())

  let queue: Queued[] = []
  /** Request being claimed right now; `claimSettled` when another way answered it meanwhile. */
  let claiming: string | undefined
  let claimSettled = false
  let current: Current | undefined
  /** Chosen option of each `oneOf` field (select), by field index. Cleared with the editors. */
  let picks: string[] = []

  async function call(c: Current, method: "cred.submit" | "cred.cancel", fields?: Obj): Promise<CredReply> {
    c.answered = true
    const res = await Server.RpcAsync(
      RPC_ID,
      method,
      { requestID: c.requestID, token: c.granted.token, ...(fields ? { fields } : {}) },
      { server: c.serverID, directory: c.directory },
    ).catch((e: unknown) => ({ ok: false, json: undefined, error: e instanceof Error ? e.message : String(e) }))
    const out = outputOf(res)
    if (!isObj(out)) return { status: "error", error: res.error ?? "could not send" }
    return out as unknown as CredReply
  }

  /** Clears the request's values (editors and shown list) and lets it go. */
  function finish(c: Current): void {
    if (c.settled) return
    c.settled = true
    for (const editor of editors.slice(0, c.granted.fields?.length ?? 0)) editor.SetText("")
    picks = []
    c.shown = undefined
    if (current !== c) return
    current = undefined
    changed.Fire()
    void pump()
  }

  function cancel(c: Current): void {
    if (c.settled) return
    void call(c, "cred.cancel")
    finish(c)
  }

  async function save(c: Current): Promise<void> {
    if (c.settled) return
    const fields = Object.fromEntries(
      (c.granted.fields ?? []).map((field, i) => [field.key, field.oneOf ? (picks[i] ?? "") : (editors[i]?.Text() ?? "")]),
    )
    const reply = await call(c, "cred.submit", fields)
    if (c.settled) return
    if (reply.status !== "accepted") {
      // Not accepted (a missing field): the request is still open, so a later settle is another UI's.
      c.answered = false
      c.error = reply.error ?? "not accepted"
      changed.Fire()
      return
    }
    finish(c)
  }

  async function answer(c: Current, option: string): Promise<void> {
    if (c.settled) return
    void call(c, "cred.submit", { option, writes: c.granted.writesCheckbox === true && c.writes })
    finish(c)
  }

  /** «Show the values»: the server hands the values over in the reply of the approving submit. */
  async function reveal(c: Current): Promise<void> {
    if (c.settled) return
    const reply = await call(c, "cred.submit", { option: "show" })
    if (c.settled) return
    if (reply.status !== "accepted" || !reply.items) return finish(c)
    c.shown = reply.items
    changed.Fire()
    task.delay(SHOW_TTL_SECONDS, () => finish(c))
  }

  /** The window shows this request's session (server, session and directory): only then its card can be drawn here. */
  function showsRequest(item: Queued): boolean {
    const route = App.Route()
    return route.kind === "session" && route.sessionId === item.sessionID && route.server === item.serverID && route.directory === item.directory
  }

  /** Claims the next queued request this window shows and draws its card. One at a time. Others wait unclaimed. */
  async function pump(): Promise<void> {
    if (current || claiming !== undefined) return
    const next = queue.find((item) => showsRequest(item))
    if (!next) return
    queue = queue.filter((item) => item !== next)
    claiming = next.requestID
    claimSettled = false
    const res = await Server.RpcAsync(RPC_ID, "cred.claim", { requestID: next.requestID }, { server: next.serverID, directory: next.directory })
      .catch((e: unknown) => ({ ok: false, json: undefined, error: e instanceof Error ? e.message : String(e) }))
    const late = claimSettled
    claiming = undefined
    const reply = outputOf(res)
    if (!isObj(reply) || reply.status !== "granted" || late) return pump()
    current = { ...next, granted: reply as unknown as CredClaimGranted, shown: undefined, writes: false, error: undefined, settled: false, answered: false }
    // Edit: the claim reply carries the current values (prefill); finish() clears them.
    picks = (current.granted.fields ?? []).map((field) => selectedOf(field))
    ;(current.granted.fields ?? []).forEach((field, i) => {
      if (!field.oneOf) editors[i]?.SetText(field.value ?? "")
    })
    changed.Fire()
    // The first required field still empty (usually the secret), else the first field; same as the TUI.
    const focusAt = (current.granted.fields ?? []).findIndex((field) => !field.oneOf && field.required && (field.value ?? "") === "")
    if (current.granted.kind === "entry") editors[Math.max(0, focusAt)]?.Focus()
    Toast.Info(`apex: credential request «${current.granted.name}» above the composer`)
  }

  /** `cred.settled`: another way (mobile or another window) answered the request. Its card closes. */
  function settledElsewhere(requestID: string): void {
    queue = queue.filter((item) => item.requestID !== requestID)
    if (claiming === requestID) claimSettled = true
    const c = current
    if (!c || c.requestID !== requestID || c.settled || c.answered) return
    finish(c)
    Toast.Info("A credential request was answered elsewhere (mobile app or another window).")
  }

  // --- Card pieces -------------------------------------------------------------------------------

  function frame(children: ReturnType<typeof ui.text>[]) {
    return ui.frame(
      { direction: "col", w: "full", px: 12, py: 10, gap: 10, fill: "surface-1", border: "border-weak", borderWidth: 1, radius: 8 },
      children,
    )
  }

  function header(c: Current, title: string) {
    return ui.row({ gap: 8, align: "center" }, [
      ui.badge({ text: "apex", variant: "accent" }),
      ui.text(title, { weight: "semibold" }),
      ...(c.granted.reason ? [ui.text(c.granted.reason, { size: 12, color: "text-weak" })] : []),
    ])
  }

  /** The option a `oneOf` field starts on: its proposed value when allowed, else the first option. */
  function selectedOf(field: CredRequestField & { value?: string }): string {
    const options = field.oneOf ?? []
    if (options.includes(field.value ?? "")) return field.value ?? ""
    return options[0] ?? ""
  }

  /** A field without an editor (beyond MAX_FIELDS) is not drawn: the server rejects it as «missing field». */
  function fieldsOf(c: Current) {
    return (c.granted.fields ?? []).flatMap((field, i) => {
      if (field.oneOf) {
        // A choice, never free text: a select of the allowed values.
        return [
          ui.col({ gap: 4 }, [
            ui.text(field.required ? `${field.title} *` : field.title, { size: 12, color: "text-weak" }),
            ui.select({
              key: `cred-${i}`,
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
      const editor = editors[i]
      if (!editor) return []
      return [
        ui.col({ gap: 4 }, [
          ui.text(field.required ? `${field.title} *` : field.title, { size: 12, color: "text-weak" }),
          ui.field({ editor, secure: field.secret, placeholder: field.required ? "required" : undefined, onSubmit: () => void save(c) }),
        ]),
      ]
    })
  }

  function entryCard(c: Current) {
    return frame([
      header(c, `${c.granted.mode === "edit" ? "Edit" : "Add"} credential · ${c.granted.name}`),
      ...fieldsOf(c),
      ...(c.error ? [ui.text(c.error, { color: "status-danger" })] : []),
      ui.row({ gap: 8, justify: "end" }, [
        ui.button({ text: "Cancel", variant: "ghost", size: "small", onPress: () => cancel(c) }),
        ui.button({ text: "Save", variant: "submit", size: "small", onPress: () => void save(c) }),
      ]),
    ])
  }

  /** Show, before «Show the values»: the refusal first (the server's), then show. */
  function showAskCard(c: Current) {
    return frame([
      header(c, c.granted.title ?? c.granted.name),
      ui.row({ gap: 8, justify: "end" }, (c.granted.options ?? []).map((option) =>
        option.id === "show"
          ? ui.button({ text: option.label, variant: "submit", size: "small", onPress: () => void reveal(c) })
          : ui.button({ text: option.label, variant: "ghost", size: "small", onPress: () => cancel(c) }),
      )),
    ])
  }

  function showRevealCard(c: Current) {
    return frame([
      header(c, c.granted.name),
      ...(c.shown ?? []).map((item) =>
        ui.col({ gap: 4 }, [
          ui.text(item.field, { size: 12, color: "text-weak" }),
          ui.text(item.value, { mono: true, selectable: true, wrap: true }),
        ]),
      ),
      ui.row({ justify: "end" }, [ui.button({ text: "Close", variant: "ghost", size: "small", onPress: () => finish(c) })]),
    ])
  }

  function approveCard(c: Current) {
    return frame([
      header(c, c.granted.title ?? "Approval"),
      ...(c.granted.description ? [ui.text(c.granted.description, { color: "text-weak" })] : []),
      ...(c.granted.writesCheckbox
        ? [
            ui.checkbox({
              text: "Allow writes (POST, PUT, PATCH, DELETE)",
              checked: c.writes,
              onChange: (event) => {
                c.writes = event.checked === true
                changed.Fire()
              },
            }),
          ]
        : []),
      ...(c.error ? [ui.text(c.error, { color: "status-danger" })] : []),
      ui.row({ gap: 8, justify: "end" }, [
        ...(c.granted.options ?? []).map((option) =>
          ui.button({ text: option.label, variant: "submit", size: "small", onPress: () => void answer(c, option.id) }),
        ),
        ui.button({ text: "Cancel", variant: "ghost", size: "small", onPress: () => cancel(c) }),
      ]),
    ])
  }

  function card(c: Current) {
    if (c.granted.kind === "entry") return entryCard(c)
    if (c.granted.kind === "show") return c.shown ? showRevealCard(c) : showAskCard(c)
    return approveCard(c)
  }

  // Leaving the session of an unanswered card: give the claim back (the request stays open, nothing settles),
  // drop the card and queue the request again, so pump claims it when the session is shown again.
  App.RouteChanged.Connect(() => {
    const c = current
    if (c && !c.settled && !c.answered && !showsRequest(c)) {
      // One release per claim: finish() below sets `settled` in this same block, so the guard above stops a second one.
      void Server.RpcAsync(RPC_ID, "cred.release", { requestID: c.requestID, token: c.granted.token }, { server: c.serverID, directory: c.directory }).catch(() => undefined)
      queue.unshift({ requestID: c.requestID, sessionID: c.sessionID, serverID: c.serverID, directory: c.directory })
      finish(c)
    }
    void pump()
  })

  ctx.AddSlot({
    id: "cred",
    at: "composer.before",
    // Editor versions change with text, caret and focus: without them in the key the fields never redraw.
    render: (view, props) =>
      view.Memo("apex-cred", `${props.sessionId ?? ""}:${props.draft}:${changed.Version()}:${editors.map((e) => e.Version()).join(",")}`, () => {
        if (props.draft) return null
        const c = current
        if (c && c.sessionID === props.sessionId) return card(c)
        return null
      }),
  })

  // --- Event sources ------------------------------------------------------------------------------

  Server.OnEvent("rpc.apex-ui.", { server: "*" }).Connect((event) => {
    const data = payloadOf(event.data)
    const requestID = str(data?.requestID)
    if (!requestID) return
    if (event.type === CRED_REQUEST_EVENT) {
      queue.push({
        requestID,
        sessionID: str(data?.sessionID) ?? "",
        serverID: event.serverId,
        directory: str(data?.directory) ?? event.directory,
      })
      void pump()
      return
    }
    if (event.type === CRED_SETTLED_EVENT) settledElsewhere(requestID)
  })
}
