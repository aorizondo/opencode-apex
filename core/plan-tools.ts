/**
 * The plan's tools (`apex_plan_set`, `apex_plan_update`, `apex_plan_get`, ...).
 * Split out of plan.ts register() in 2.4.12 with no change in behaviour.
 */
import { Effect } from "effect"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { sharedTracker } from "./metrics-attempts.js"
import { PlanStepInput, PlanUpdate, applyUpdate, checkTree, createPlan, freshDrift, planSetBlocked, planUpdatedDrift, readySteps, stepWaitingOn } from "./plan-tree.js"
import { childStatesOf, commitPlan, listPlans, liveProcesses, matchPlan, processState, readPlan, readableSource, writePlanDetail } from "./plan-store.js"
import { planView, stepOwner } from "./plan-live.js"
import { renderPlanForModel, renderPlanMarkdown } from "./plan-text.js"
import type { PlanEnv } from "./plan-env.js"
import type { Scope } from "effect"
import { pluginLog } from "./plugin-log.js"
import { applyTodos, parseTodos, summarizeTodos, todosOf } from "./plan-todo.js"

export function registerPlanTools(env: PlanEnv): Effect.Effect<void, never, Scope.Scope> {
  const { ctx, config, panel, deps, root, pendingPlanFile, drifts, driftOf } = env
  // plan.checks (opt-in): the schemas below grow a `check` field only when it is on, so with it off the tool
  // definitions (part of the prompt) are byte for byte those of 2.4.11.
  const checks = config.checks === true
  const checkField = checks
    ? { check: { type: "string", description: "Shell command that exits 0 when this step is done; apex runs it at the end of the turn under your shell permissions" } }
    : {}
  const filesField = { files: { type: "array", items: { type: "string" }, description: "Paths or globs this step edits" } }
  /** The session and agent that wrote a check: their permission rules decide whether it may run. */
  const authorOf = (context: { sessionID: unknown; agent: unknown }) => ({ sessionID: String(context.sessionID), agent: String(context.agent) })
  /**
   * Records who wrote each check, and drops `check` when the feature is off (a model may send it anyway: the schema
   * is not enforced by every provider). `checkBy` from the model's input is never trusted: it is always overwritten.
   */
  const withAuthor = <T extends { check?: string; checkBy?: { sessionID: string; agent: string } }>(
    items: T[] | undefined,
    context: { sessionID: unknown; agent: unknown },
  ): T[] | undefined =>
    items?.map((item) => {
      const { check, checkBy: _ignored, ...rest } = item
      if (!checks || typeof check !== "string") return rest as T
      return { ...rest, check, checkBy: authorOf(context) } as T
    })
  return Effect.gen(function* () {
    // --- Herramientas -------------------------------------------------------
    yield* ctx.tool.transform((editor) => {
      editor.add({
        name: "apex_plan_set",
        description:
          "Register the plan ONCE (a finished plan is replaced). apex updates statuses from `[step N]` delegations. Changes: apex_plan_update. " +
          "parent/dependsOn: positions 1..n in steps.",
        input: {
          type: "object",
          properties: {
            goal: { type: "string", description: "Imperative goal; what must not change" },
            steps: {
              type: "array",
              minItems: 1,
              items: {
                type: "object",
                properties: {
                  title: { type: "string" },
                  specialist: { type: "string", description: "explore|researcher|fixer|oracle|git-ops|observer|build" },
                  files: { type: "array", items: { type: "string" } },
                  ...checkField,
                  group: { type: "string", description: "Same group runs in parallel" },
                  parent: { type: "integer", description: "Parent position; done when children done" },
                  dependsOn: { type: "array", items: { type: "integer" }, description: "Positions that must finish first" },
                },
                required: ["title"],
                additionalProperties: false,
              },
            },
            source: { type: "string", description: "Plan file or approved-message ref" },
            detail: { type: "string", description: "Markdown: design and notes; saved beside the plan" },
          },
          required: ["goal", "steps"],
          additionalProperties: false,
        },
        output: {
          type: "object",
          properties: {
            registered: { type: "boolean" },
            steps: { type: "integer" },
            version: { type: "integer" },
            reason: { type: "string" },
          },
          required: ["registered"],
        },
        execute: (rawInput: unknown, context) =>
          Effect.promise(async () => {
            const input = rawInput as { goal: string; steps: PlanStepInput[]; source?: string; detail?: string }
            if (!input.goal?.trim()) throw new Error("goal is required")
            input.steps = withAuthor(input.steps, context) ?? input.steps
            if (!Array.isArray(input.steps) || input.steps.length === 0) throw new Error("steps must not be empty")
            const rootID = await root(String(context.sessionID))
            const existing = readPlan(rootID)
            // Un plan activo con pasos abiertos no se pisa. Uno con todo terminado sí: solo se cierra al
            // quedar ociosa la sesión, y un orquestador que encadena trabajo no llega a ese momento
            // (visto en vivo: los pasos nuevos acababan añadidos al plan viejo).
            if (planSetBlocked(existing)) {
              return { output: { registered: false, reason: "an active plan has open steps; use apex_plan_update", version: existing?.version } }
            }
            // Un árbol inválido no se guarda: la tool explica el motivo y deja el plan como estaba.
            const problem = checkTree(createPlan(input).steps)
            if (problem) return { output: { registered: false, reason: problem } }
            // Detalle: el Markdown escrito (si hay `detail`), o `source` si es un fichero legible.
            const directory = ctx.location?.directory ?? process.cwd()
            let detailPath: string | undefined
            try {
              // Sin `detail` ni `source`, el fichero que Plan escribió antes de existir el plan (plan-path.ts).
              detailPath = input.detail?.trim()
                ? writePlanDetail(directory, rootID, input.detail)
                : readableSource(directory, input.source) ?? pendingPlanFile.get(rootID)
              pendingPlanFile.delete(rootID)
            } catch (error) {
              return { output: { registered: false, reason: String((error as Error)?.message ?? error) } }
            }
            const plan = commitPlan(rootID, () => ({ ...createPlan(input), ...(detailPath ? { detailPath } : {}) }))
            drifts.set(rootID, freshDrift())
            return { output: { registered: true, steps: plan?.steps.length ?? 0, version: plan?.version ?? 1 } }
          }),
      })

      editor.add({
        name: "apex_plan_update",
        description:
          "Change plan: add/remove/retitle/skip steps, fix status, rewrite goal. Only for CHANGES or exceptions; apex sets " +
          "normal statuses. parent/dependsOn: existing IDs or new steps of this add (IDs from lastID+1). Output: added IDs.",
        input: {
          type: "object",
          properties: {
            goal: { type: "string" },
            set: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  id: { type: "integer" },
                  status: { type: "string", enum: ["pending", "in-progress", "delivered", "blocked", "failed", "skipped"] },
                  title: { type: "string" },
                  note: { type: "string" },
                  specialist: { type: "string" },
                  parent: { type: "integer", minimum: 0, description: "New parent ID; 0 removes" },
                  dependsOn: { type: "array", items: { type: "integer" }, description: "New deps; [] clears" },
                  verified: { type: "boolean", description: "Delivered step: done-when passed on first delivery" },
                  verifiedNote: { type: "string", description: "Done-when command and its result" },
                  closeNote: { type: "string", description: "Approach and traps, <=300 chars" },
                  ...(checks ? { ...filesField, check: { type: "string", description: "Check command; \"\" removes it" } } : {}),
                },
                required: ["id"],
                additionalProperties: false,
              },
            },
            detail: { type: "string", description: "Markdown; replaces the detail file" },
            add: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  title: { type: "string" },
                  specialist: { type: "string" },
                  after: { type: "integer", description: "Insert after ID; omit = append" },
                  parent: { type: "integer" },
                  dependsOn: { type: "array", items: { type: "integer" } },
                  ...(checks ? { ...filesField, ...checkField } : {}),
                },
                required: ["title"],
                additionalProperties: false,
              },
            },
            remove: { type: "array", items: { type: "integer" }, description: "Removing parent frees kids; removing step drops its deps" },
          },
          additionalProperties: false,
        },
        output: {
          type: "object",
          properties: {
            updated: { type: "boolean" },
            version: { type: "integer" },
            added: { type: "array", items: { type: "integer" } },
            reason: { type: "string" },
          },
          required: ["updated"],
        },
        execute: (rawInput: unknown, context) =>
          Effect.promise(async () => {
            const update = rawInput as PlanUpdate
            update.set = withAuthor(update.set, context)
            update.add = withAuthor(update.add, context)
            const rootID = await root(String(context.sessionID))
            const plan = readPlan(rootID)
            if (!plan) return { output: { updated: false, reason: "no plan registered; use apex_plan_set" } }
            const next = applyUpdate(plan, update)
            // Un árbol inválido no se guarda: el plan queda como estaba y la respuesta dice por qué.
            const problem = checkTree(next.steps)
            if (problem) return { output: { updated: false, reason: problem } }
            // `detail` escribe el fichero de detalle de apex (nunca el `source` del usuario) y sustituye su contenido.
            let detailPath: string | undefined
            if (update.detail?.trim()) {
              try {
                detailPath = writePlanDetail(ctx.location?.directory ?? process.cwd(), rootID, update.detail)
              } catch (error) {
                return { output: { updated: false, reason: String((error as Error)?.message ?? error) } }
              }
            }
            const saved = commitPlan(rootID, () => ({ ...next, ...(detailPath ? { detailPath } : {}) }))
            planUpdatedDrift(driftOf(rootID))
            // Verification and approach of each step: they go to the attempt ledger (METRICS.md §3), not to the plan.
            for (const patch of update.set ?? []) {
              if (patch.verified === undefined && !patch.verifiedNote && !patch.closeNote) continue
              const attemptID = saved?.steps.find((step) => step.id === patch.id)?.attemptID
              if (attemptID) {
                sharedTracker().note(attemptID, { verified: patch.verified, verifiedNote: patch.verifiedNote, closeNote: patch.closeNote })
                sharedTracker().card(attemptID)
              }
            }
            const before = new Set(plan.steps.map((step) => step.id))
            const added = (saved?.steps ?? []).filter((step) => !before.has(step.id)).map((step) => step.id)
            return { output: { updated: true, version: saved?.version ?? plan.version + 1, added } }
          }),
      })

      editor.add({
        name: "apex_plan_get",
        description:
          "This task's plan. `ready`: steps startable now. Each step's `waitingOn`: unfinished steps blocking it.",
        input: { type: "object", properties: {}, additionalProperties: false },
        output: {
          type: "object",
          properties: {
            active: { type: "boolean" },
            version: { type: "integer" },
            lastID: { type: "integer" },
            goal: { type: "string" },
            steps: { type: "array", items: { type: "object" } },
            ready: { type: "array", items: { type: "integer" } },
            header: { type: "string", description: "What the plan waits on, e.g. waiting: you (1) · fixer (step 3)" },
            processes: { type: "array", items: { type: "object" }, description: "Background processes of this task still alive" },
            rendered: { type: "string" },
          },
          required: ["active"],
        },
        execute: (_rawInput: unknown, context) =>
          Effect.promise(async () => {
            const rootID = await root(String(context.sessionID))
            const plan = readPlan(rootID)
            if (!plan) return { output: { active: false } }
            const children = childStatesOf()
            const steps = plan.steps.map((step) => ({ ...step, waitingOn: stepWaitingOn(plan, step.id), ...stepOwner(step, children) }))
            const view = planView(plan, Date.now(), undefined, { children, processes: liveProcesses(rootID) })
            return {
              output: {
                active: plan.active,
                version: plan.version,
                lastID: plan.lastID,
                goal: plan.goal,
                steps,
                ready: readySteps(plan),
                header: view?.header ?? "",
                processes: view?.processes ?? [],
                rendered: renderPlanForModel(plan),
              },
            }
          }),
      })

      editor.add({
        name: "apex_plan_show",
        description:
          "Write plan to .opencode/apex/plans/*.md; return path. Then SHOW that file to the person in the panel; quoting the path is not enough.",
        input: {
          type: "object",
          properties: {
            rootID: {
              type: "string",
              description: "Plan ID (last 8 chars or full); omit = this session",
            },
          },
          additionalProperties: false,
        },
        output: {
          type: "object",
          properties: {
            shown: { type: "boolean" },
            path: { type: "string" },
            relative: { type: "string" },
            steps: { type: "integer" },
            version: { type: "integer" },
            reason: { type: "string" },
          },
          required: ["shown"],
        },
        execute: (rawInput: unknown, context) =>
          Effect.promise(async () => {
            const requested = String((rawInput as { rootID?: unknown } | undefined)?.rootID ?? "").trim()
            let rootID = await root(String(context.sessionID))
            if (requested) {
              const found = matchPlan(listPlans(), requested)
              if (found === "ambiguous") return { output: { shown: false, reason: `"${requested}" matches several plans; use more characters` } }
              if (!found) return { output: { shown: false, reason: `no plan with ID "${requested}"` } }
              rootID = found.rootID
            }
            const plan = readPlan(rootID)
            if (!plan) return { output: { shown: false, reason: "no active plan" } }
            // Mismo criterio que el resto de módulos: el directorio del proyecto de la sesión.
            const directory = ctx.location?.directory ?? process.cwd()
            const plansDir = join(directory, ".opencode", "apex", "plans")
            const file = `plan-${rootID.slice(-8)}.md`
            mkdirSync(plansDir, { recursive: true })
            writeFileSync(join(plansDir, file), renderPlanMarkdown(plan), "utf8")
            return {
              output: {
                shown: true,
                path: join(plansDir, file),
                relative: join(".opencode", "apex", "plans", file),
                steps: plan.steps.length,
                version: plan.version,
              },
            }
          }),
      })

      // plan.todoAlias (opt-in): `todowrite` with the native input shape, kept as the session's plan (core/plan-todo.ts).
      // OpenCode's own tool (experimental.todo) wins: two tools with one name would collide.
      if (config.todoAlias === true) {
        if (editor.get("todowrite")) {
          // The transform runs again on every tool reload: say it once per process.
          const state = processState()
          if (!state.todoAliasLogged) {
            state.todoAliasLogged = true
            pluginLog("info", "[apex.plan] plan.todoAlias is on but OpenCode's own todowrite is registered (experimental.todo): not registering apex's")
          }
        } else {
          editor.add({
            name: "todowrite",
            // Like the native tool: called directly, never from inside Code Mode (`execute`), because the sidebar only
            // reads calls named `todowrite` in the history.
            options: { codemode: false },
            description:
              "Keep this session's task list. Send the FULL list every call: `content` and `status` (pending, in_progress, completed, cancelled). " +
              "One item in_progress at a time. Cancel an item instead of dropping it when it carries work or links.",
            input: {
              type: "object",
              properties: {
                todos: {
                  type: "array",
                  description: "The updated todo list",
                  items: {
                    type: "object",
                    properties: {
                      content: { type: "string", description: "Brief description of the task" },
                      status: { type: "string", enum: ["pending", "in_progress", "completed", "cancelled"], description: "Current status of the task" },
                    },
                    required: ["content", "status"],
                    additionalProperties: false,
                  },
                },
              },
              required: ["todos"],
              additionalProperties: false,
            },
            output: {
              type: "object",
              properties: { todos: { type: "array", items: { type: "object" } } },
              required: ["todos"],
            },
            execute: (rawInput: unknown, context) =>
              Effect.promise(async () => {
                const todos = parseTodos((rawInput as { todos?: unknown } | undefined)?.todos)
                const rootID = await root(String(context.sessionID))
                // A subagent's list is its own: over the root's plan it would drop the steps it does not know. It gets the
                // native behaviour (the list lives in its history, which is where the sidebar reads it).
                if (rootID !== String(context.sessionID)) return { output: { todos }, content: summarizeTodos(todos), metadata: { todos } }
                const existing = readPlan(rootID)
                const next = applyTodos(existing, todos)
                const fresh = !existing || next?.createdAt !== existing.createdAt
                const saved = commitPlan(rootID, () => next)
                if (fresh) drifts.set(rootID, freshDrift())
                else planUpdatedDrift(driftOf(rootID))
                // The list as the plan now stands (steps the list could not drop are in it): the model's next call starts from it.
                const list = saved ? todosOf(saved) : []
                return { output: { todos: list }, content: summarizeTodos(list), metadata: { todos: list } }
              }),
          })
        }
      }
    })

  })
}
