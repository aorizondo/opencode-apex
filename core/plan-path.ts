/**
 * Planes del modo Plan en la carpeta del proyecto (decisión de Antonio, 2026-12-09: «los planes van en el
 * .opencode del proyecto» y «permisos a Plan para escribir en .opencode/plan del proyecto»). OpenCode guarda
 * los planes en `<HOME>/.opencode/plan`: su texto del modo Plan nombra esa carpeta y su permiso `edit` solo
 * deja escribir ahí. Con `plan.projectDir` (true por defecto), en el proyecto distinto de HOME:
 *  - el agente `plan` recibe, después del suyo, un permiso `edit` sobre `<proyecto>/.opencode/plan/*`;
 *  - el texto del modo Plan nombra las dos carpetas en cada petición de la sesión (la del proyecto, y HOME
 *    por defecto), solo dentro de ese texto;
 *  - el tablero del plan (plan.ts) sigue el `.md` que Plan escriba en cualquiera de las dos.
 * Con el proyecto en HOME no cambia nada. Mismo patrón que core/silent-sentinel.ts.
 */
import { homedir } from "node:os"
import { isAbsolute, join, relative, resolve, sep } from "node:path"
import { Effect } from "effect"
import type { Plugin } from "@opencode/plugin/effect"
import { pluginLog } from "./plugin-log.js"

/** Frase inicial del texto del modo Plan de OpenCode: la reescritura solo actúa en los textos que la llevan. */
export const PLAN_MODE_MARK = "You are in Plan mode."

/** Id del agente Plan de OpenCode (el que recibe el permiso de la carpeta del proyecto). */
export const PLAN_AGENT_ID = "plan"

/** Carpeta de planes de un directorio base: `<base>/.opencode/plan`. */
export function planDirIn(base: string): string {
  return join(base, ".opencode", "plan")
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

/**
 * Texto del modo Plan: «write them only in:» seguido de `<home>/.opencode/plan` pasa a nombrar las dos carpetas,
 * la del proyecto y la de HOME por defecto. Sin la frase, o con el proyecto en HOME, devuelve el texto igual. Pura.
 */
export function rewritePlanPath(text: string, home: string, projectDir: string): string {
  if (!text.includes(PLAN_MODE_MARK)) return text
  const from = planDirIn(home)
  const to = planDirIn(projectDir)
  if (from === to) return text
  // Coincide con el directorio y con lo que cuelga de él (`plan/x.md`), no con `planner`.
  const re = new RegExp(`only in:\\s+${escapeRegExp(from)}(?![\\w.-])`, "g")
  return text.replace(re, () => `in the folder the user names: ${to}, or ${from} by default`)
}

/**
 * Permisos del agente plan para la carpeta de planes del proyecto; lista vacía si el proyecto es HOME. Pura.
 * Dos formas del recurso: el host entrega los ficheros del proyecto como ruta relativa (medido con `read`,
 * core/guard.ts), y la absoluta cubre el resto. `*` casa también con subcarpetas en core/guard.ts.
 */
export function projectPlanPermissions(
  home: string,
  projectDir: string,
): Array<{ action: string; resource: string; effect: "allow" }> {
  if (planDirIn(home) === planDirIn(projectDir)) return []
  const relative = join(".opencode", "plan", "*")
  const absolute = join(planDirIn(projectDir), "*")
  return [
    { action: "edit", resource: relative, effect: "allow" },
    { action: "edit", resource: absolute, effect: "allow" },
  ]
}

/**
 * Fichero de plan que escribe Plan: un `.md` dentro de la carpeta de planes de HOME o del proyecto (también en
 * subcarpetas). Undefined para cualquier otra ruta. Pura.
 */
export function planFileFromWrite(path: unknown, home: string, projectDir: string): string | undefined {
  if (typeof path !== "string" || !path.trim()) return undefined
  const file = resolve(projectDir, path)
  if (!file.endsWith(".md")) return undefined
  for (const dir of new Set([planDirIn(home), planDirIn(projectDir)])) {
    const rel = relative(dir, file)
    if (rel && rel.split(sep)[0] !== ".." && !isAbsolute(rel)) return file
  }
  return undefined
}

/** Sesiones cuya reescritura ya se anotó en el log (una vez por sesión). */
const rewriteLogged = new Set<string>()
const MAX_SESSIONS = 200

/** Reescribe las partes de texto de una lista; devuelve cuántas cambió. */
function rewriteParts(parts: unknown, rewrite: (text: string) => string): number {
  if (!Array.isArray(parts)) return 0
  let changed = 0
  parts.forEach((part, index) => {
    if (typeof part?.text !== "string") return
    const next = rewrite(part.text)
    if (next === part.text) return
    parts[index] = { ...part, text: next }
    changed++
  })
  return changed
}

/**
 * Permiso y texto del modo Plan para la carpeta de planes del proyecto. El permiso va en el transform del
 * agente, después del de OpenCode (su `edit` deny sobre todo y su allow sobre HOME); el texto, en el hook
 * `context` de la sesión (system y mensajes de rol system; los demás mensajes no se tocan).
 */
export function registerPlanPath(ctx: Plugin.Context, home: string = homedir()) {
  return Effect.gen(function* () {
    const projectDir = ctx.location.directory
    const permissions = projectPlanPermissions(home, projectDir)
    if (permissions.length === 0) return
    yield* ctx.agent.transform((editor) => {
      if (!editor.get(PLAN_AGENT_ID as never)) return
      editor.update(PLAN_AGENT_ID as never, (agent) => {
        for (const permission of permissions) agent.permissions.push(permission as never)
      })
    })
    yield* ctx.session.hook("context", (event) =>
      Effect.sync(() => {
        const rewrite = (text: string) => rewritePlanPath(text, home, projectDir)
        const sessionID = String(event.sessionID)
        const messages = (event.messages ?? []) as Array<{ role?: unknown; content?: unknown }>
        let changed = rewriteParts(event.system, rewrite)
        for (const message of messages) {
          if (message?.role === "system") changed += rewriteParts(message.content, rewrite)
        }
        if (changed > 0 && !rewriteLogged.has(sessionID)) {
          if (rewriteLogged.size > MAX_SESSIONS) rewriteLogged.clear()
          rewriteLogged.add(sessionID)
          pluginLog("info", `[apex.plan] ${sessionID}: plan folders ${planDirIn(projectDir)} and ${planDirIn(home)} (${changed} Plan mode part(s))`)
        }
      }),
    )
  })
}
