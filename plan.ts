/**
 * apex plan — lista de tareas adjunta a un plan, mantenida por código.
 *
 * Diseño: docs/design/PLAN.md (fase 1). Decisiones clave:
 *   - El agente la registra UNA vez (`apex_plan_set`); después la mantiene apex
 *     leyendo las delegaciones del swarm, sin gastar turnos del modelo.
 *   - `build` marca el paso al delegar: la primera línea del encargo al
 *     subagente es `[step N]`. apex la lee en `tool.hook("execute.before")`
 *     sobre la herramienta `subagent` (fase 0: el hook ve el encargo entero;
 *     la salida de `execute.after` llega vacía, sin el ID de la hija).
 *   - La hija se enlaza por `parentID` cuando arranca (`execution.started`),
 *     porque el bus no emite `session.created` (fase 0).
 *   - El estado vive en el registro de la máquina (`core/registry.ts`), ligado
 *     al ID de la sesión RAÍZ: sobrevive a compactar, reiniciar y mover.
 *   - El bus entrega cada evento a TODAS las instancias del plugin (fase 0):
 *     un único dueño por proceso procesa los eventos (celda `Symbol.for`).
 *
 * Recitado (plan.recite, fase 2): el hook `context` añade el bloque al final de cada
 * petición de la raíz con plan activo, después de redact. Medida de caché en tour-stats
 * (módulo `plan`, ver PLAN.md «Medición»).
 *
 * 2.4.12: split into modules under core/ (plan-tree, plan-text, plan-live, plan-store, plan-panel, plan-env,
 * plan-tools, plan-recite, plan-tracking). This file keeps the wiring and re-exports what others import.
 */
import { Effect } from "effect"
import type { Scope } from "effect"
import type { Plugin } from "@opencode/plugin/effect"
import { createPlanEnv, type ReciteDeps } from "./core/plan-env.js"
import type { PanelOptions } from "./core/plan-panel.js"
import { registerPlanRecite } from "./core/plan-recite.js"
import { registerPlanTools } from "./core/plan-tools.js"
import { registerPlanTracking } from "./core/plan-tracking.js"
import type { PlanConfig } from "./core/plan-tree.js"

export * from "./core/plan-tree.js"
export * from "./core/plan-text.js"
export * from "./core/plan-live.js"
export * from "./core/plan-store.js"
export * from "./core/plan-panel.js"
export type { ReciteDeps } from "./core/plan-env.js"

export function register(
  ctx: Plugin.Context,
  config: PlanConfig,
  panel?: PanelOptions,
  deps: ReciteDeps = {},
): Effect.Effect<void, never, Scope.Scope> {
  return Effect.gen(function* () {
    const env = yield* createPlanEnv(ctx, config, panel, deps)
    yield* registerPlanTools(env)
    const recite = yield* registerPlanRecite(env)
    yield* registerPlanTracking(env, recite)
  })
}
