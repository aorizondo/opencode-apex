/**
 * Link to the plan panel (/apex-plan, /apex-plan-approve): the options from ui.panel.backend and the MCP artifact call.
 * Split out of plan.ts in 2.4.12 with no change in behaviour.
 */
import { commitRecord, readRecord } from "./registry.js"
import { readServerPassword, resolveServerEndpoint, type ServerEndpoint } from "./server-endpoint.js"
import { currentServer } from "./ui-server.js"
import { planPanelUrl } from "../endpoints.js"
import type { PanelBackend } from "./config.js"
import { PlanSummary, matchPlan } from "./plan-store.js"
import { PlanState, orderedSteps, readySteps } from "./plan-tree.js"
import { ICONS, hasTree, waitSuffix } from "./plan-text.js"
import { personSay, spoken } from "./speaking.js"
import { EN, ES } from "./text/plan-text.js"

const say = personSay(EN, ES)

// ---------------------------------------------------------------------------
// Enlace al panel del plan (/apex-plan, /apex-plan-approve). Opciones de ui.panel.backend (config.ts).
// Nunca rompe el comando: sin enlace, la respuesta sale igual que antes.
// ---------------------------------------------------------------------------

/** Lo que el registro del plan y de la UI necesitan para enlazar el panel (las pone index.ts). */
export interface PanelOptions {
  backend: PanelBackend
  /** Versión del plugin (el daemon se verifica contra ella). */
  version: string
  /** Del módulo events; null si está apagado: sin él el panel no alcanza al servidor. */
  endpoint: (() => ServerEndpoint) | null
  /** Directorio del proyecto (`location[directory]` de las llamadas al servidor). */
  directory: string
}

/** Vida del enlace que da /apex-plan: cada comando crea una entrada en el daemon, así que caduca. */
export const PANEL_LINK_TTL_MINUTES = 60

/** Línea final de un comando: «Panel: <url>» si hay URL; el texto intacto si no. */
export function appendPanelLine(text: string, url: string | null | undefined): string {
  return url ? `${text}\n${say("panel", { url })}` : text
}

/**
 * De qué plan es el panel que se enlaza: el de esta sesión (sin argumento o `list`), o el que
 * pidió el argumento. Undefined si el argumento no es un plan único.
 */
export function panelRootFor(argument: string, rootID: string, plans: PlanSummary[]): string | undefined {
  if (!argument || argument.toLowerCase() === "list") return rootID
  const found = matchPlan(plans, argument)
  return found && found !== "ambiguous" ? found.rootID : undefined
}

const escapeHtml = (text: string): string =>
  text.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch] ?? ch)

/**
 * El plan como página HTML para el artefacto del panel (backend artifact). Solo lectura: el
 * artefacto corre con CSP sandbox, así que sus botones no podrían llamar al RPC.
 */
export function renderPlanHtml(plan: PlanState): string {
  const goal = escapeHtml(plan.goal.split("\n").find((line) => line.trim().length > 0)?.trim() ?? plan.goal)
  const delivered = plan.steps.filter((step) => step.status === "delivered").length
  const rows = orderedSteps(plan).map(({ step, depth }) => {
    const who = step.specialist ? ` <span class="n">(${escapeHtml(step.specialist)})</span>` : ""
    const note = step.note ? ` <span class="n">· ${escapeHtml(step.note)}</span>` : ""
    const wait = waitSuffix(plan, step)
    const waiting = wait ? ` <span class="n">${escapeHtml(wait.trim())}</span>` : ""
    const indent = "&nbsp;&nbsp;&nbsp;&nbsp;".repeat(depth)
    return `<tr><td>${ICONS[step.status]}</td><td>${step.id}</td><td>${indent}${escapeHtml(step.title)}${who}${note}${waiting}</td></tr>`
  })
  const ready = hasTree(plan) ? readySteps(plan) : []
  return [
    "<!doctype html>",
    `<html lang="${spoken()}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">`,
    "<title>apex · plan</title>",
    "<style>body{font:15px/1.6 system-ui;max-width:700px;margin:2rem auto;padding:0 1rem;background:#111;color:#ddd}" +
      "h1{font-size:1.15rem}table{border-collapse:collapse;width:100%}td{padding:.4rem .6rem;border-top:1px solid #333;vertical-align:top}" +
      ".n{color:#999;font-size:.85rem}</style>",
    "</head><body>",
    `<h1>${goal}</h1>`,
    `<p class="n">${say("version", { n: plan.version })} · ${say(plan.active ? "active" : "closed")} · ${say("delivered", { n: delivered, total: plan.steps.length })}</p>`,
    `<table>${rows.join("")}</table>`,
    ...(ready.length ? [`<p class="n">${say("ready", { ids: ready.join(", ") })}</p>`] : []),
    "</body></html>",
  ].join("\n")
}

/** Llamada JSON al servidor de OpenCode con PATCH también (core/ui-server.ts solo hace GET y POST). */
async function artifactCall(
  directory: string,
  method: "POST" | "PATCH",
  path: string,
  body: unknown,
): Promise<{ status: number; body: unknown } | null> {
  const endpoint = resolveServerEndpoint({ directory })
  const password = readServerPassword(endpoint.auth.password)
  if (!endpoint.baseUrl || !password) return null
  const url = `${endpoint.baseUrl.replace(/\/+$/, "")}${path}?location%5Bdirectory%5D=${encodeURIComponent(directory)}`
  try {
    const response = await fetch(url, {
      method,
      headers: {
        authorization: `Basic ${Buffer.from(`${endpoint.auth.username}:${password}`).toString("base64")}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    })
    const text = await response.text()
    let parsed: unknown = undefined
    try {
      parsed = text ? JSON.parse(text) : undefined
    } catch {
      parsed = text
    }
    return { status: response.status, body: parsed }
  } catch {
    return null
  }
}

/**
 * Crea (o actualiza, si ya existe) el artefacto HTML del plan y devuelve su URL de vista.
 * Guarda el ID en la ficha de la raíz. 403 = artefactos desactivados en OpenCode: sin enlace, sin error.
 */
async function artifactLink(directory: string, rootID: string, plan: PlanState): Promise<string | null> {
  const goalLine = plan.goal.split("\n").find((line) => line.trim().length > 0)?.trim() ?? plan.goal
  const body = {
    title: say("pageTitle", { goal: goalLine }),
    entry: "index.html",
    files: { "index.html": renderPlanHtml(plan) },
    sessionID: rootID,
  }
  const stored = readRecord(rootID).panelArtifact
  const patched = typeof stored === "string" ? await artifactCall(directory, "PATCH", `/api/experimental/artifacts/${encodeURIComponent(stored)}`, body) : null
  const reply = patched && patched.status !== 404 ? patched : await artifactCall(directory, "POST", "/api/experimental/artifacts", body)
  if (!reply) return null
  if (reply.status === 403) {
    console.info("[apex.plan] artifacts disabled in OpenCode (experimental.artifacts): /apex-plan without panel link")
    return null
  }
  if (reply.status >= 300) {
    console.warn(`[apex.plan] plan artifact: HTTP ${reply.status}, no panel link`)
    return null
  }
  const data = (reply.body as { data?: { id?: unknown; url?: unknown } } | undefined)?.data
  const id = typeof data?.id === "string" ? data.id : undefined
  const url = typeof data?.url === "string" ? data.url : undefined
  if (!id || !url) return null
  commitRecord(rootID, (record) => ({ ...record, panelArtifact: id }))
  const base = currentServer(directory)
  try {
    return base ? new URL(url, `${base}/`).toString() : url
  } catch {
    return null
  }
}

/**
 * URL del panel del plan de `rootID` según el backend, o null: backend off, sin plan, sin
 * módulo events (daemon), o cualquier error. Nunca lanza.
 */
export async function planPanelLink(options: PanelOptions, rootID: string, plan: PlanState | undefined): Promise<string | null> {
  try {
    if (!plan || options.backend === "off") return null
    if (options.backend === "daemon") {
      if (!options.endpoint) return null
      const panel = await planPanelUrl({
        version: options.version,
        endpoint: options.endpoint,
        directory: options.directory,
        sessionID: rootID,
        ttlMinutes: PANEL_LINK_TTL_MINUTES,
      })
      return panel.url
    }
    return await artifactLink(options.directory, rootID, plan)
  } catch (error) {
    console.error(`[apex.plan] no panel link, command continues: ${String((error as Error)?.message ?? error)}`)
    return null
  }
}

