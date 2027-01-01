/**
 * Apex Guard — el módulo que aplica los meta-permisos y los reporta.
 *
 * Dos piezas:
 *   1. `permission.hook("evaluate")` → reescribe el efecto según las reglas de
 *      `core/guard.ts` y anota la decisión.
 *   2. la tool `apex_guard_report` → devuelve lo anotado, para auditar qué ha
 *      intentado cada agente y qué se le dejó hacer.
 *
 * ORDEN DE REGISTRO. Debe registrarse ANTES del advisor. `hooks.trigger` del host
 * recorre los callbacks en orden de registro mutando el mismo evento, y el
 * advisor solo interviene cuando el efecto sigue siendo `"ask"`. Registrando el
 * guard primero, lo que el guard resuelve ya no llega al advisor, y lo que deja
 * en `"ask"` es exactamente lo que el advisor debe juzgar. Invertir el orden
 * haría que el advisor aprobara cosas que el guard iba a prohibir.
 *
 * EL CASO DEL PROPIO ADVISOR. El agente `apex-advisor` pasa por el guard como
 * cualquier otro: su política por defecto le deja `execute` (imprescindible —
 * opencode v2 invoca las herramientas desde el sandbox JS) y
 * `apex_advisor_decide`, y le deniega el resto. Así, si su modelo intenta
 * `write`, el guard lo corta sin consultarle a él mismo: el guard no llama a
 * ningún modelo, de modo que no hay recursión posible.
 */

import { Effect } from "effect"
import type { Scope } from "effect"
import type { Plugin } from "@opencode/plugin/effect"
import { homedir } from "node:os"
import { ADVISOR_EXTRA_TOOLS } from "./core/advisor-agent.js"
import { ASK_TOOL, SESSION_CARD_TOOL } from "./core/advisor-ask.js"
import { markForcedAsk } from "./core/forced-ask.js"
import { ADVICE_TOOL } from "./core/swarm-policy.js"
import { ownedPIDs, rootOfSession } from "./core/plan-processes.js"
import { riskMarkOf } from "./core/risk-mark.js"
import { BUTLER_AGENT_ID } from "./core/voice/butler.js"
import { defaultLearnedSkillsDir, defaultProjectsDir, defaultWikiDir, projectSkillPatterns, LIBRARIAN_AGENT_ID, LIBRARIAN_LEARN_TOOL, LIBRARIAN_REWRITE_TOOL, LIBRARIAN_STAGE_TOOL } from "./core/learn-librarian.js"
import {
  decide,
  GuardReport,
  ruleLabel,
  type GuardConfigShape,
  type GuardEffect,
  type GuardEntry,
} from "./core/guard.js"
import { countStat } from "./core/tour-stats.js"
import { sayHidden } from "./core/hidden-messages.js"
import { commandArgument } from "./core/command-args.js"
import { personSay } from "./core/speaking.js"
import { EN, ES } from "./core/text/guard-text.js"
import { commandText, speaking } from "./core/language.js"


export type { GuardConfigShape }

const TOOL_NAME = "apex_guard_report"
const ADVISOR_AGENT = "apex-advisor"
const ADVISOR_TOOL = "apex_advisor_decide"

/**
 * Defaults: nada prohibido salvo lo del advisor, y en modo enforce (2.1).
 *
 * `wikiDir` is the configured librarian wiki dir (`advisor.learn.wiki.dir`).
 * Sin reglas del usuario, `enforce` solo aplica lo de serie (el advisor y el
 * librarian no escriben) y `fallback: "keep"` deja intacto lo que decida el host.
 * `apex_guard_report` solo se ofrece cuando el usuario escribe sus propias reglas.
 */
export function createDefaultGuardConfig(
  wikiDir: string = defaultWikiDir(),
  skillsDir: string = defaultLearnedSkillsDir(),
  projectsDir: string = defaultProjectsDir(),
): GuardConfigShape & { enabled: boolean } {
  const wikiRoot = wikiDir.replace(/\/+$/, "")
  const skillsRoot = skillsDir.replace(/\/+$/, "")
  return {
    enabled: false,
    mode: "enforce",
    fallback: "keep",
    keep: 500,
    agents: {
      // Reglas de serie: marcadas `origin: "default"`, así que un `allow` de aquí nunca levanta un
      // `deny` de entrada (guard.ts decide; oracle, 4). Su `deny` sí baja un `allow` de entrada: OpenCode añade
      // los permisos globales a todos los agentes después de los del plugin (config/plugin/agent.ts:70-71).
      [ADVISOR_AGENT]: [
        { action: "*", effect: "deny", reason: "the advisor only decides; it does not touch the workspace", origin: "default" },
        // Swarm advice is for build and plan only, as for subagents (core/swarm-policy.ts).
        { action: ADVICE_TOOL, effect: "deny", reason: "swarm advice is for build and plan", origin: "default" },
        { action: "execute", effect: "allow", origin: "default" },
        { action: ADVISOR_TOOL, effect: "allow", origin: "default" },
        // Phase 2: answers to queries, hints and card summaries (advisor-agent.ts).
        ...ADVISOR_EXTRA_TOOLS.map((action) => ({ action, effect: "allow" as const, origin: "default" as const })),
      ],
      [LIBRARIAN_AGENT_ID]: [
        { action: "*", effect: "deny", reason: "the librarian does not write: it leaves its decision in the /learn-pending queue", origin: "default" },
        // Swarm advice is for build and plan only, as for subagents (core/swarm-policy.ts).
        { action: ADVICE_TOOL, effect: "deny", reason: "swarm advice is for build and plan", origin: "default" },
        // Code Mode needs `execute`; `fetch` inside it is gated by `webfetch`, which the deny-all blocks.
        { action: "execute", effect: "allow", origin: "default" },
        { action: LIBRARIAN_STAGE_TOOL, effect: "allow", origin: "default" },
        // Learning pass: what it extracts from the new part (learn.ts, `learn`).
        { action: LIBRARIAN_LEARN_TOOL, effect: "allow", origin: "default" },
        // Consolidación de la wiki (learn.ts): solo dentro de un pase vigente, lo comprueba la tool.
        { action: LIBRARIAN_REWRITE_TOOL, effect: "allow", origin: "default" },
        // Read access to the configured wiki dir (`advisor.learn.wiki.dir`, default `defaultWikiDir()`) and, since 2.5.4, to
        // apex's learned skills folder and each project's learned skills (`<config>/project/<id>/skills/learned-…`): an update
        // starts from the skill's current text.
        // La raíz de cada carpeta y lo que hay debajo: `/**` no casa con la raíz misma.
        ...["read", "glob", "grep", "list", "external_directory"].flatMap((action) =>
          [`${wikiRoot}/**`, wikiRoot, `${skillsRoot}/**`, skillsRoot, ...projectSkillPatterns(projectsDir)].map((resource) => ({
            action,
            resource,
            effect: "allow" as const,
            origin: "default" as const,
          })),
        ),
      ],
      // The butler of a voice call only answers text (core/voice-call-agent.ts).
      [BUTLER_AGENT_ID]: [{ action: "*", effect: "deny", reason: "the call's butler has no tools: apex carries out what it decides", origin: "default" }],
      // Agentes de trabajo: consultar al advisor y leer una ficha (ambas solo leen o preguntan).
      "*": [
        { action: ASK_TOOL, effect: "allow", origin: "default" },
        { action: SESSION_CARD_TOOL, effect: "allow", origin: "default" },
      ],
    },
  }
}

/**
 * Informe vivo, compartido por PROCESO.
 *
 * opencode instancia el plugin una vez por location (el propio advisor corre en
 * `<tmp>/opencode/apex-<uid>/helpers`, que es otra), así que con el informe en ámbito de
 * módulo el hook de una instancia anota donde la tool de otra no mira — y sale un
 * informe vacío con el guard funcionando. `Symbol.for` es el único ámbito que
 * coincide con el del recurso.
 */
const CELL = Symbol.for("apex.guard.report.v1")

function cell(keep: number): GuardReport {
  const holder = globalThis as Record<symbol, GuardReport | undefined>
  return (holder[CELL] ??= new GuardReport(keep))
}

export function guardReport(): GuardReport | null {
  return (globalThis as Record<symbol, GuardReport | undefined>)[CELL] ?? null
}

/**
 * Anota una decisión tomada fuera del guard (los permisos por rol del enjambre) en el mismo
 * informe, para que `apex_guard_report` cuente todo lo que se le negó a cada agente. Sin guard
 * activo no hay informe y no se anota nada.
 */
export function recordDecision(entry: GuardEntry): void {
  guardReport()?.add(entry)
}

interface PermissionEvaluationEvent {
  readonly sessionID: string
  readonly agent?: string
  readonly action: string
  readonly resources: readonly string[]
  /** `reason` solo llega cuando OpenCode no pudo analizar el comando (ver `opaque`). */
  readonly metadata?: { readonly reason?: string }
  effect: GuardEffect
  message?: string
}

/** Filters of the report: the tool takes them as input, the command as words (/apex-guard allow build 5). */
export interface ReportFilter {
  limit?: number
  agent?: string
  effect?: GuardEffect
}

/** Wording of the report: the tool answers a model in English, the command answers the person in their language. */
export interface ReportLabels {
  header: (mode: string, fallback: string, recorded: number) => string
  empty: string
  summary: string
  noMatch: string
  last: (shown: number) => string
  rule: string
  reportNote: string
}

export const REPORT_LABELS_EN: ReportLabels = {
  header: (mode, fallback, recorded) => `apex.guard · mode=${mode} · fallback=${fallback} · ${recorded} decisions recorded`,
  empty: "no decisions recorded yet",
  summary: "summary (allow/deny/ask per agent):",
  noMatch: "no decisions match the filter",
  last: (shown) => `last ${shown} (most recent first):`,
  rule: "rule",
  reportNote: 'mode "report": the → column shows what WOULD have been applied; the permission was not touched.',
}

const say = personSay(EN, ES)
/** The command's report, in the language of the person. */
export const reportLabelsPerson = (): ReportLabels => ({
  header: (mode, fallback, recorded) => say("header", { mode, fallback, n: recorded }),
  empty: say("empty"),
  summary: say("summary"),
  noMatch: say("noMatch"),
  last: (shown) => say("last", { n: shown }),
  rule: say("rule"),
  reportNote: say("reportNote"),
})

/** Words after /apex-guard: a number is the limit, allow|deny|ask the effect, anything else the agent. */
export function parseReportWords(words: readonly string[]): ReportFilter {
  const filter: ReportFilter = {}
  for (const word of words) {
    if (/^\d+$/.test(word)) filter.limit = Number(word)
    else if (word === "allow" || word === "deny" || word === "ask") filter.effect = word
    else if (word.length > 0) filter.agent = word
  }
  return filter
}

/** The report as text: header, per-agent summary, and the most recent decisions. Pure. */
export function renderGuardReport(config: GuardConfigShape, live: GuardReport, filter: ReportFilter, labels: ReportLabels): string {
  const limit = Math.max(1, Math.min(filter.limit ?? 40, config.keep))
  let rows = live.recent(config.keep)
  if (filter.agent) rows = rows.filter((r) => r.agent === filter.agent)
  if (filter.effect) rows = rows.filter((r) => r.applied === filter.effect)
  const shown = rows.slice(0, limit)

  const lineas: string[] = [labels.header(config.mode, config.fallback, live.all().length)]
  if (live.all().length === 0) {
    lineas.push("", labels.empty)
    return lineas.join("\n")
  }

  const resumen = live.summary()
  const agentes = Object.keys(resumen).sort()
  if (agentes.length > 0) {
    lineas.push("", labels.summary)
    for (const a of agentes) {
      const r = resumen[a]!
      lineas.push(`  ${a.padEnd(20)} allow=${r.allow} deny=${r.deny} ask=${r.ask}`)
    }
  }

  if (shown.length === 0) {
    lineas.push("", labels.noMatch)
  } else {
    lineas.push("", labels.last(shown.length))
    for (const r of shown) {
      const hora = new Date(r.at).toISOString().slice(11, 19)
      const flecha = r.incoming === r.applied ? r.applied : `${r.incoming}→${r.applied}`
      const recursos = r.resources.length > 0 ? ` ${r.resources.slice(0, 2).join(" ")}` : ""
      const regla = r.rule ? ` · ${labels.rule}: ${r.rule}` : ""
      const motivo = r.reason && r.applied === "deny" ? ` · ${r.reason}` : ""
      lineas.push(`  ${hora} ${r.agent} ${r.action}${recursos} → ${flecha}${regla}${motivo}`)
    }
  }

  if (config.mode === "report") lineas.push("", labels.reportNote)
  return lineas.join("\n")
}

/**
 * The report tool adds schema tokens to every agent, so it is offered only when the person wrote guard
 * rules (`userAgents`, the config without the built-in defaults). Without them the report is still
 * recorded; the person reads it with /apex-guard.
 */
export function reportToolVisible(userAgents: Record<string, unknown> | undefined): boolean {
  return Object.keys(userAgents ?? {}).length > 0
}

export function register(
  ctx: Plugin.Context,
  config: GuardConfigShape & { enabled: boolean },
  options: { escalate?: readonly string[]; userAgents?: Record<string, unknown> } = {},
): Effect.Effect<void, never, Scope.Scope> {
  return Effect.gen(function* () {
    const projectDir = ctx.location?.directory ?? process.cwd()
    const home = homedir()
    const enforce = config.mode === "enforce"
    const live = cell(config.keep)
    // Subagentes del enjambre: ante un deny no deben rodearlo, sino pedirlo al orquestador.
    const escalate = new Set(options.escalate ?? [])
    const reportTool = reportToolVisible(options.userAgents ?? config.agents)

    yield* Effect.logInfo(
      `[apex.guard] active · mode=${config.mode} · fallback=${config.fallback} · agents with rules: ${
        Object.keys(config.agents).join(", ") || "(none)"
      }`,
    )

    // El cuerpo va envuelto porque `hooks.trigger` del host recorre los
    // callbacks con `yield* result`: si este lanza, la cadena se corta y los
    // hooks REGISTRADOS DESPUÉS no llegan a ejecutarse — el advisor, sin ir más
    // lejos, dejaría de evaluar y nadie se enteraría. Un fallo del guard debe
    // dejar el permiso como estaba, no desactivar lo que viene detrás.
    yield* ctx.permission.hook("evaluate", (event) =>
      Effect.sync(() => {
        try {
          aplicar(event as unknown as PermissionEvaluationEvent)
        } catch (error) {
          console.error(`[apex.guard] evaluation failed, left as it was: ${String(error)}`)
        }
      }),
    )

    function aplicar(e: PermissionEvaluationEvent): void {
      {
        const agent = e.agent ?? "(no agent)"
        // `kill` de un proceso que arrancó esta tarea (core/plan-processes.ts): solo se mira en shell.
        // ownedPIDs verifica la huella ahora (arranque, línea de comando, sesión, padre): un PID reutilizado no entra.
        // In a risk class that only the person answers (core/risk-classes.ts), the task's own process is no exception.
        const root = e.action === "shell" && riskMarkOf(e)?.route !== "person" ? rootOfSession(e.sessionID) : undefined
        const owned = root ? ownedPIDs(root) : new Set<number>()
        const verdict = decide(
          config,
          { agent: e.agent, action: e.action, resources: e.resources, incoming: e.effect, opaque: e.action === "shell" && Boolean(e.metadata?.reason) },
          { projectDir, home },
          owned,
        )

        // En modo informe se anota lo que HABRÍA pasado y no se toca el permiso.
        const applied: GuardEffect = enforce ? verdict.effect : e.effect

        const entry: GuardEntry = {
          at: Date.now(),
          agent,
          action: e.action,
          resources: e.resources,
          incoming: verdict.incoming,
          effect: verdict.effect,
          applied,
          reason: verdict.reason,
          rule: ruleLabel(verdict.rule),
        }
        live.add(entry)
        if (process.env.APEX_GUARD_TRACE)
          console.log(`[apex.guard] ${agent} ${e.action} ${verdict.incoming}→${applied} ${verdict.reason ?? ""}`)

        if (!enforce) return
        // Un `ask` que pone una regla explícita (o un comando opaco) no lo convierte un grant (core/grants.ts).
        if (verdict.effect === "ask" && (verdict.rule || e.metadata?.reason)) markForcedAsk(e)
        // Solo se escribe cuando hay veredicto propio. Sin regla que coincida el
        // permiso se deja intacto (`fallback: "keep"`), y eso es lo que permite
        // que las reglas de `shell` de la config y el advisor sigan operando en
        // los agentes para los que el guard no dice nada.
        //
        // Un `allow` SÍ eleva un `ask`, y es deliberado: es lo que deja a un
        // subagente escribir en su propio directorio sin molestar al usuario. La
        // elevación exige una regla explícita que permita TODOS los recursos de la
        // llamada (core/guard.ts, decide) — nunca sale del fallback.
        if (verdict.effect === e.effect) return
        e.effect = verdict.effect
        countStat("guard", verdict.effect === "deny" ? "blocked" : verdict.effect === "allow" ? "allowed" : "asked")
        if (verdict.effect === "deny") {
          const motivo = verdict.reason ?? "forbidden by apex meta-permissions"
          e.message = `⛔ apex.guard: ${motivo}${verdict.rule ? ` [${ruleLabel(verdict.rule)}]` : ""}`
          if (e.agent && escalate.has(e.agent))
            e.message += " Do not work around it: if your task needs this, stop and end your turn with a NEEDS block for the orchestrator."
        }
      }
    }

    // --- Tool de informe -------------------------------------------------
    if (reportTool) yield* ctx.tool.transform((editor) => {
      editor.add({
        name: TOOL_NAME,
        description:
          "apex guard report: per-agent tool attempts, decision (allow/deny/ask), deciding rule. Audit blocks, tune rules before enforce.",
        input: {
          type: "object",
          properties: {
            limit: { type: "number", description: "recent decisions (default 40)" },
            agent: { type: "string", description: "filter by agent" },
            effect: { type: "string", enum: ["allow", "deny", "ask"], description: "filter by applied effect" },
          },
          additionalProperties: false,
        },
        // El informe sale como TEXTO, no como objeto: un `type: "object"` con
        // claves dinámicas (el resumen va por agente) lo rechaza el validador de
        // salida del host — «Tool returned a non-JSON value for its output
        // schema» —, y además una tabla compacta cuesta bastantes menos tokens
        // que el mismo contenido en JSON anidado.
        output: {
          type: "object",
          properties: { report: { type: "string", description: "Report as text" } },
          required: ["report"],
          additionalProperties: false,
        },
        execute: (rawInput: unknown) =>
          Effect.sync(() => ({
            output: { report: renderGuardReport(config, live, (rawInput ?? {}) as ReportFilter, REPORT_LABELS_EN) },
          })),
      })
    })

    // Person-only readout (sayHidden, core/hidden-messages.ts): no model call and no tool schema. It is registered
    // with the guard whatever its rules, so a report in report mode is never recorded where nobody can read it.
    yield* ctx.command.transform((editor) => {
      editor.add({
        name: "apex-guard",
        description: commandText(ctx, "apex-guard"),
        execute: (input) =>
          Effect.promise(async () => {
            try {
              const { sessionID, prompt } = input as { sessionID?: unknown; prompt?: { text?: unknown } }
              const words = commandArgument(prompt, "apex-guard").split(" ").filter(Boolean)
              const id = String(sessionID ?? "")
              await sayHidden(ctx, id, speaking(ctx, id, () => renderGuardReport(config, live, parseReportWords(words), reportLabelsPerson())))
            } catch (error) {
              console.error(`[apex.guard] /apex-guard failed: ${String(error)}`)
            }
          }),
      })
    })
  })
}
