/**
 * Apex Advisor — la ÚNICA herramienta que expone el agente advisor.
 *
 * Contrato (el vocabulario es allow/deny, no "consejo"):
 *   - Aprobar la ejecución de una tool  → decision: "allow"
 *   - Denegarla                        → decision: "deny" + reason (obligatorio)
 *
 * El aspecto decisorio/aconsejador NO lo elige el modelo: lo determina el
 * llamante (config `advisor.decisive`) y se le comunica en la petición. La
 * herramienta solo resuelve la decisión y devuelve qué se hará con ella.
 */

import { Effect } from "effect"
import type { Scope } from "effect"
import type { Plugin } from "@opencode/plugin/effect"
import { ADVISOR_TOOL_NAME } from "./advisor-agent.js"
import { resolvePendingDecision } from "./advisor-session.js"

export interface AdvisorDecisionInput {
  readonly requestID: string
  readonly decision: "allow" | "deny"
  readonly reason?: string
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
          "Resolve a permission request: allow approves, deny blocks (reason required).",
        input: {
          type: "object",
          properties: {
            requestID: { type: "string", description: "request ID" },
            decision: { type: "string", enum: ["allow", "deny"] },
            reason: { type: "string", description: "short; required for deny" },
          },
          required: ["requestID", "decision"],
          additionalProperties: false,
        },
        output: {
          type: "object",
          properties: {
            accepted: { type: "boolean", description: "true if the request existed and was resolved" },
            decision: { type: "string", enum: ["allow", "deny"] },
            note: { type: "string", description: "what to do next" },
          },
          required: ["accepted", "decision"],
        },
        execute: (rawInput: unknown) =>
          Effect.promise(async () => {
            const input = rawInput as AdvisorDecisionInput
            // Validación estricta: un veredicto inválido se RECHAZA (nunca se
            // asume "allow" por defecto — eso sería fail-open).
            if (input.decision !== "allow" && input.decision !== "deny") {
              throw new Error('decision must be "allow" or "deny"')
            }
            const decision = input.decision
            const reason = typeof input.reason === "string" && input.reason.length > 0 ? input.reason : undefined

            // Regla del contrato: deny exige motivo.
            if (decision === "deny" && !reason) {
              throw new Error("decision=deny requires 'reason'")
            }

            const accepted = resolvePendingDecision(input.requestID, decision, reason)
            const note = accepted
              ? "ok. Then reply exactly: ok."
              : "no pending request with that requestID (expired or resolved). Then reply exactly: ok."
            return { output: { accepted, decision, note } }
          }),
      })
    })
  })
}
