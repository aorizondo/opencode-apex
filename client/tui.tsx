/**
 * apex · credentials in the TUI (docs/design/UI.md, capa 4; core/cred-ui.ts).
 *
 * Entry, show and approve dialogs for `cred.request` events, with the values kept in this box only. The plan part
 * (`/plan`, the footer status and the side panel) lives in client/tui-plan.tsx and is attached by `setupPlan`.
 *
 * Build: client/build.mjs generates dist/tui.js (and dist/tui-plan.js, dist/rpc-ui.js, which these files import).
 */

import { createSignal, For, onCleanup, Show } from "solid-js"
import { Plugin } from "@opencode/plugin/tui"
import { TextAttributes } from "@opentui/core"
import { useKeyboard } from "@opentui/solid"
import {
  UI_RPC_DEFINITION,
  maskText,
  stepMask,
  type CredClaimGranted,
  type CredClaimOutput,
  type CredRequestEvent,
} from "../rpc-ui.js"
import { setupPlan } from "./tui-plan.js"
import { setupSettings } from "./tui-settings.js"

/** Peticiones de credenciales que esta TUI reclamó y aún no ha contestado (para avisar de `cred.settled`). */
const tuiOpenRequests = new Set<string>()

/** Respuesta de `cred.submit` / `cred.cancel`. Nunca lleva valores. */
type CredAck = { status?: string; error?: string }

/** Tiempo de vida de lo mostrado (`show`): igual que el TTL del servidor. */
const CRED_SHOW_TTL_MS = 5 * 60_000
/** Presencia (core/ui-presence.ts): reenvío cada tanto, aunque no cambie la sesión. El servidor guarda 45 s. */
const PRESENCE_EVERY_MS = 20_000

export default Plugin.define({
  id: "apex-tui-plan",
  setup(ctx) {
    const apex = () => ctx.client.rpc(UI_RPC_DEFINITION)
    const cleanupPlan = setupPlan(ctx)
    const cleanupSettings = setupSettings(ctx)

    // --- Credenciales (core/cred-ui.ts): entrada enmascarada, mostrar y aprobar. El valor llega solo en la
    // respuesta de `cred.claim` y vive en esta caja; al cerrar se envía el acuse o la cancelación y se borra.
    /** Llamada de credenciales: un fallo de red sale como error sin cuerpo (nunca con un valor). */
    const credCall = (
      method: "cred.submit" | "cred.cancel",
      requestID: string,
      token: string,
      fields?: Record<string, unknown>,
    ): Promise<CredAck> =>
      Promise.resolve(apex()[method]({ requestID, token, ...(fields ? { fields } : {}) }, { location: ctx.location })).then(
        (ack) => ack as CredAck,
      )

    function CredEntry(props: { requestID: string; token: string; granted: CredClaimGranted }) {
      const fields = () => props.granted.fields ?? []
      // Start on the first required field that is still empty (usually the secret), else the first field.
      const [index, setIndex] = createSignal(Math.max(0, fields().findIndex((field) => field.required && (field.value ?? "") === "")))
      // A choice field (`oneOf`) starts on its proposed value when allowed, else on the first option.
      const [texts, setTexts] = createSignal<string[]>(
        fields().map((field) => (field.oneOf ? (field.oneOf.includes(field.value ?? "") ? (field.value ?? "") : (field.oneOf[0] ?? "")) : (field.value ?? ""))),
      )
      const [error, setError] = createSignal<string | undefined>(undefined)
      let settled = false

      const cancel = () => {
        if (settled) return
        settled = true
        tuiOpenRequests.delete(props.requestID)
        void credCall("cred.cancel", props.requestID, props.token).catch(() => undefined)
      }
      const submit = async () => {
        if (settled) return
        const values = Object.fromEntries(fields().map((field, i) => [field.key, texts()[i] ?? ""]))
        try {
          const ack = await credCall("cred.submit", props.requestID, props.token, values)
          if (ack.status !== "accepted") return setError(ack.error ?? "not accepted")
          settled = true
          tuiOpenRequests.delete(props.requestID)
          ctx.ui.dialog.clear()
        } catch {
          setError("could not send the value")
        }
      }
      // Cerrar sin enviar (Esc, clic fuera): se cancela y no queda nada en memoria.
      onCleanup(() => {
        cancel()
        setTexts([])
      })

      useKeyboard((key) => {
        const current = fields()[index()]
        // A choice field: left/right move through its options; typed text never changes it.
        if (current?.oneOf && (key.name === "left" || key.name === "right")) {
          const options = current.oneOf
          const at = Math.max(0, options.indexOf(texts()[index()] ?? ""))
          const next = (at + (key.name === "right" ? 1 : options.length - 1)) % options.length
          return setTexts((prev) => prev.map((text, i) => (i === index() ? (options[next] ?? text) : text)))
        }
        const step = stepMask(texts()[index()] ?? "", key)
        if (step.action === "cancel") return ctx.ui.dialog.clear()
        if (step.action === "submit") return index() >= fields().length - 1 ? void submit() : setIndex(index() + 1)
        if (step.action === "next") return setIndex(Math.min(index() + 1, fields().length - 1))
        if (step.action === "prev") return setIndex(Math.max(index() - 1, 0))
        if (step.action === "edit" && !current?.oneOf) setTexts((prev) => prev.map((text, i) => (i === index() ? step.text : text)))
      })

      return (
        <box flexDirection="column" paddingLeft={2} paddingRight={2} paddingTop={1} paddingBottom={1}>
          <text fg={ctx.theme.text.base} attributes={TextAttributes.BOLD}>
            {props.granted.mode === "edit" ? "Edit" : "Add"} credential · {props.granted.name}
          </text>
          <For each={fields()}>
            {(field, i) => (
              <box flexDirection="column" marginTop={1}>
                <text fg={ctx.theme.text.muted}>
                  {field.title}
                  {field.required ? " *" : ""}
                </text>
                <text fg={i() === index() ? ctx.theme.text.action.primary.focused : ctx.theme.text.base}>
                  {field.oneOf
                    ? `‹ ${texts()[i()] ?? ""} ›${i() === index() ? "  (←/→ to choose)" : ""}`
                    : (field.secret ? maskText(texts()[i()] ?? "") : (texts()[i()] ?? "")) + (i() === index() ? "▏" : "")}
                </text>
              </box>
            )}
          </For>
          <Show when={error()}>
            <text fg={ctx.theme.text.muted} marginTop={1}>
              {error()}
            </text>
          </Show>
          <text fg={ctx.theme.text.muted} marginTop={1}>
            tab / ↑↓ next field · ←/→ choose option · enter submit · esc cancel
          </text>
        </box>
      )
    }

    /** Valores de un show ya aprobado (llegan en la respuesta de `cred.submit`). Se cierra sin más llamadas. */
    function CredShow(props: { name: string; reason?: string; items: { name: string; field: string; value: string }[] }) {
      // Pasado el TTL, se cierra y se olvidan los valores (el servidor ya lo dio por vencido).
      const timer = setTimeout(() => ctx.ui.dialog.clear(), CRED_SHOW_TTL_MS)
      onCleanup(() => clearTimeout(timer))
      useKeyboard((key) => {
        if (key.name === "return" || key.name === "escape") ctx.ui.dialog.clear()
      })

      return (
        <box flexDirection="column" paddingLeft={2} paddingRight={2} paddingTop={1} paddingBottom={1}>
          <text fg={ctx.theme.text.base} attributes={TextAttributes.BOLD}>
            {props.name}
          </text>
          <Show when={props.reason}>
            <text fg={ctx.theme.text.muted}>{props.reason}</text>
          </Show>
          <For each={props.items}>
            {(item) => (
              <box flexDirection="column" marginTop={1}>
                <text fg={ctx.theme.text.muted}>{item.field}</text>
                <text fg={ctx.theme.text.base}>{item.value}</text>
              </box>
            )}
          </For>
          <text fg={ctx.theme.text.muted} marginTop={1}>
            enter or esc to close · hidden after 5 min
          </text>
        </box>
      )
    }

    /** Reclama la petición y abre su caja. Solo la primera UI la obtiene; las demás reciben `claimed`. */
    async function openCredRequest(request: CredRequestEvent): Promise<void> {
      const reply = (await apex()["cred.claim"]({ requestID: request.requestID }, { location: ctx.location })) as CredClaimOutput
      if (!("status" in reply) || reply.status !== "granted") return
      const granted = reply
      const { requestID } = request
      const { token } = granted
      tuiOpenRequests.add(requestID)

      if (granted.kind === "entry") {
        ctx.ui.dialog.show(() => <CredEntry requestID={requestID} token={token} granted={granted} />)
        return
      }
      if (granted.kind === "show") {
        // Deny first (the server sends it first): Enter or Esc declines. Only "show" gets the values back.
        const choice = await ctx.ui.dialog.select({
          title: granted.title ?? "Show secrets",
          options: (granted.options ?? []).map((item) => ({ title: item.label, value: item.id, description: granted.description })),
        })
        tuiOpenRequests.delete(requestID)
        if (choice !== "show") {
          await credCall("cred.cancel", requestID, token).catch(() => undefined)
          return
        }
        const reply = (await credCall("cred.submit", requestID, token, { option: "show" })) as CredAck & { items?: { name: string; field: string; value: string }[] }
        if (reply.status !== "accepted" || !reply.items) return
        ctx.ui.dialog.show(() => <CredShow name={granted.name} reason={granted.reason} items={reply.items ?? []} />)
        return
      }
      // Aprobación: opciones del servidor; la elección y las escrituras son de la persona.
      const option = await ctx.ui.dialog.select({
        title: granted.title ?? "Approval",
        options: (granted.options ?? []).map((item) => ({ title: item.label, value: item.id, description: granted.description })),
      })
      tuiOpenRequests.delete(requestID)
      if (!option) {
        await credCall("cred.cancel", requestID, token).catch(() => undefined)
        return
      }
      const writes = granted.writesCheckbox ? (await ctx.ui.dialog.confirm({ title: "Allow writes?", message: granted.name })) === true : false
      await credCall("cred.submit", requestID, token, { option, writes }).catch(() => undefined)
    }

    const offCred: unknown = apex().events.on("cred.request", (event) => {
      const data = event?.data as Partial<CredRequestEvent> | undefined
      if (data?.requestID && data.sessionID) openCredRequest(data as CredRequestEvent).catch(() => undefined)
    })
    // `cred.settled`: otra vía (formulario del móvil, GUI) contestó una petición que esta TUI tenía abierta.
    // Su caja se cierra (`dialog.clear`); si la TUI no la cerrara, su respuesta llega como `gone`.
    const offSettled: unknown = apex().events.on("cred.settled", (event) => {
      const requestID = (event?.data as { requestID?: unknown } | undefined)?.requestID
      if (typeof requestID === "string" && tuiOpenRequests.delete(requestID)) {
        try {
          ctx.ui.dialog.clear()
        } catch {
          // la caja ya estaba cerrada
        }
        ctx.ui.toast.show({ message: "A credential request was answered elsewhere (mobile app or desktop).", variant: "info" })
      }
    })

    // Presencia (core/ui-presence.ts): la TUI dice qué sesión muestra. La API de la TUI no expone el foco de la
    // terminal, así que se considera en uso mientras muestra una sesión. La ruta se mira cada segundo (sin RPC) y se
    // envía al cambiar, y en cualquier caso cada PRESENCE_EVERY_MS. Solo metadatos.
    const presenceInstance = `tui-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
    let presenceSession: string | undefined
    let presenceSentAt = 0
    const reportPresence = (force: boolean) => {
      const route = ctx.ui.router.current()
      const sessionID = route.type === "session" ? route.sessionID : undefined
      const now = Date.now()
      if (!force && sessionID === presenceSession && now - presenceSentAt < PRESENCE_EVERY_MS) return
      presenceSession = sessionID
      presenceSentAt = now
      void Promise.resolve()
        .then(() =>
          apex()["ui.presence"](
            { client: "tui", instance: presenceInstance, ...(sessionID ? { sessionID } : {}), focused: sessionID !== undefined, activeAt: now },
            { location: ctx.location },
          ),
        )
        .catch(() => undefined)
    }
    reportPresence(true)
    const presenceTimer = setInterval(() => reportPresence(false), 1_000)

    return () => {
      clearInterval(presenceTimer)
      cleanupPlan()
      cleanupSettings()
      if (typeof offCred === "function") (offCred as () => void)()
      if (typeof offSettled === "function") (offSettled as () => void)()
    }
  },
})
