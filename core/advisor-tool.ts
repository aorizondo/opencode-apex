/**
 * Apex Advisor — la ÚNICA herramienta que expone el agente advisor.
 *
 * Contrato (el vocabulario es allow/deny, no "consejo"):
 *   - Aprobar la ejecución de una tool  → decision: "allow"
 *   - Denegarla                        → decision: "deny" + reason (obligatorio)
 *   - Not its call (defer)             → decision: "defer": the request stays at `ask` and the person answers
 *
 * Una llamada de riesgo solo se aprueba con `quote`: palabras de una línea `[user]`, que apex comprueba
 * (core/advisor-risk.ts). Sin ellas pasa a "defer".
 *
 * El aspecto decisorio/aconsejador NO lo elige el modelo: lo determina el
 * llamante (config `advisor.decisive`) y se le comunica en la petición. La
 * herramienta solo resuelve la decisión y devuelve qué se hará con ella.
 */

import { Effect } from "effect"
import type { Scope } from "effect"
import type { Plugin } from "@opencode/plugin/effect"
import { ADVISOR_TOOL_NAME } from "./advisor-agent.js"
import { resolvePendingDecision, type AdvisorVerdict } from "./advisor-session.js"

export interface AdvisorDecisionInput {
  readonly requestID: string
  readonly decision: AdvisorVerdict
  readonly reason?: string
  readonly quote?: string
}

/** Registra la herramienta de decisión (solo visible para el agente advisor). */
export function registerAdvisorTool(
  ctx: Plugin.Context,
): Effect.Effect<void, never, Scope.Scope> {
  return Effect.gen(function* () {
    yield* ctx.tool.transform((editor) => {
      editor.add({
        name: ADVISOR_TOOL_NAME,
        description:
          "Resolve a permission request: allow approves, deny blocks (reason required), defer leaves it to the person.",
        input: {
          type: "object",
          properties: {
            requestID: { type: "string", description: "request ID" },
            decision: { type: "string", enum: ["allow", "deny", "defer"] },
            reason: { type: "string", description: "short; required for deny" },
            quote: { type: "string", description: "to allow a risky call: the whole [user] sentence that approves it, word for word" },
          },
          required: ["requestID", "decision"],
          additionalProperties: false,
        },
        output: {
          type: "object",
          properties: {
            accepted: { type: "boolean", description: "true if the request existed and was resolved" },
            decision: { type: "string", enum: ["allow", "deny", "defer"] },
            note: { type: "string", description: "what to do next" },
          },
          required: ["accepted", "decision"],
        },
        execute: (rawInput: unknown) =>
          Effect.promise(async () => {
            const input = rawInput as AdvisorDecisionInput
            // Validación estricta: un veredicto inválido se RECHAZA (nunca se
            // asume "allow" por defecto — eso sería fail-open).
            if (input.decision !== "allow" && input.decision !== "deny" && input.decision !== "defer") {
              throw new Error('decision must be "allow", "deny" or "defer"')
            }
            const decision = input.decision
            const reason = typeof input.reason === "string" && input.reason.length > 0 ? input.reason : undefined

            // Regla del contrato: deny exige motivo.
            if (decision === "deny" && !reason) {
              throw new Error("decision=deny requires 'reason'")
            }

            const accepted = resolvePendingDecision(input.requestID, decision, reason, typeof input.quote === "string" ? input.quote : undefined)
            const note = accepted
              ? "ok. Then reply exactly: ok."
              : "no pending request with that requestID (expired or resolved). Then reply exactly: ok."
            return { output: { accepted, decision, note } }
          }),
      })
    })
  })
}
