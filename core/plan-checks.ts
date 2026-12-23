/**
 * Step checks (plan.checks, 2.4.12): a step's `check` is a shell command that proves it is done. At the end of a turn
 * apex runs the checks that are due, WITHOUT the model, and records pass, fail or "not run" on the step.
 *
 * Why this is safe to run (docs/design/PLAN.md, «Checks»):
 *   - The command goes through OpenCode's own `shell` tool (`ctx.tool.list()`), called with the session and agent that
 *     WROTE the check (`step.checkBy`). The tool asks OpenCode's permission service for every command it starts, with
 *     that agent's rules plus the session's, and the `permission.evaluate` hooks run (guard.ts, the advisor, grants).
 *     So a command the agent could not run by itself does not run here. There is no other way to start it: apex
 *     never spawns a process for a check.
 *   - A rule that says `ask` is not answered: nobody is present. The request is dropped and the step says so.
 *   - The call carries `automation`, which makes the shell tool stop the command at the timeout, kill it (the process
 *     group, with its children) when the call is interrupted, and never hand it to the background (a background job
 *     would wake the session when it ended).
 *   - One check at a time per session, and never while the session runs again: the caller aborts when it does.
 *   - A check comes only from `apex_plan_set` / `apex_plan_update` (the plan the agent wrote), never from a file.
 */
import { Effect } from "effect"
import { Tool, type Plugin } from "@opencode/plugin/effect"
import type { PlanState, PlanStep, StepCheck } from "./plan-tree.js"

/** Last lines kept from a failed check's output. */
export const CHECK_TAIL_LINES = 12
export const CHECK_TAIL_CHARS = 1200

export const CHECK_AUTOMATION_ID = "apex-plan-check"

/** The last lines of `text`, trimmed to a size that fits a note. */
export function tailOf(text: string, lines = CHECK_TAIL_LINES, chars = CHECK_TAIL_CHARS): string {
  const kept = text
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line, index, all) => line.length > 0 || (index > 0 && index < all.length - 1))
    .slice(-lines)
    .join("\n")
    .trim()
  return kept.length > chars ? `…${kept.slice(kept.length - chars + 1)}` : kept
}

/**
 * Whether a step's check is due: it has a command and an author, and either its files changed since the last run or it
 * was marked done after the last run. A failed or unrunnable check is not due again until one of those happens, so a
 * failing check never loops.
 */
export function checkDue(step: PlanStep, dirty: ReadonlySet<number>): boolean {
  if (!step.check || !step.checkBy) return false
  if (dirty.has(step.id)) return true
  if (step.status !== "delivered") return false
  return step.checked === undefined || step.checked.at < (step.finishedAt ?? 0)
}

export const dueSteps = (plan: PlanState, dirty: ReadonlySet<number>): number[] =>
  plan.steps.filter((step) => checkDue(step, dirty)).map((step) => step.id)

/** What the plan does with a result: the new `checked`, and whether a delivered step goes back to open. */
export function applyCheckResult(step: PlanStep, result: StepCheck): { checked: StepCheck; reopen: boolean } {
  const failed = result.state === "fail" || result.state === "timeout"
  const before = step.checked?.fails ?? 0
  // A check that did not run says nothing about the work: the count stays as it was.
  const fails = failed ? before + 1 : result.state === "pass" ? 0 : before
  return { checked: { ...result, ...(fails > 0 ? { fails } : {}) }, reopen: failed && step.status === "delivered" }
}

/**
 * Whether a failure wakes the model: only for a step it had called done (work in progress is allowed to fail, and the
 * turn may have ended to ask the person something), and not after MAX_WAKES failures in a row, or a check it cannot
 * satisfy would keep the session working, and spending, with nobody there.
 */
export const MAX_WAKES = 3
export const wakesModel = (result: { checked: StepCheck; reopen: boolean }): boolean => result.reopen && (result.checked.fails ?? 1) <= MAX_WAKES

/** One line for a note or the recitation: what happened and the end of the output. */
export function checkLine(id: number, check: StepCheck): string {
  const what =
    check.state === "pass"
      ? "check passed"
      : check.state === "fail"
        ? `check failed${check.exit !== undefined ? ` (exit ${check.exit})` : ""}`
        : check.state === "timeout"
          ? "check timed out"
          : "check not run"
  return `step ${id}: ${what}${check.tail ? `:\n${check.tail}` : ""}`
}

export interface CheckRunInput {
  ctx: Plugin.Context
  command: string
  by: { sessionID: string; agent: string }
  timeoutMs: number
  /** Aborted when the session runs again or the plugin unloads. */
  signal: AbortSignal
  redact: (text: string) => string
  /** Extra time over `timeoutMs` before apex stops the call itself (the shell tool stops it first). Tests shorten it. */
  graceMs?: number
}

const text = (value: unknown): string => (typeof value === "string" ? value : "")

/**
 * The reason a tool call failed. The shell tool wraps the real cause ("Permission denied by rule ...") in a generic
 * "Unable to execute command: ..." failure; the cause is what the step must say.
 */
export const errorText = (error: unknown): string => {
  const parts: string[] = []
  let current: unknown = error
  for (let depth = 0; depth < 5 && current; depth++) {
    const message = current instanceof Error ? current.message : typeof (current as { message?: unknown })?.message === "string" ? (current as { message: string }).message : undefined
    if (message && !parts.includes(message)) parts.push(message)
    current = (current as { error?: unknown; cause?: unknown }).error ?? (current as { cause?: unknown }).cause
  }
  const specific = parts.filter((part) => !part.startsWith("Unable to execute command"))
  return (specific.length ? specific : parts).join(": ") || String(error)
}

let seq = 0

/**
 * Runs one check command through the shell tool as `by`. Never throws. `not-run` means the command did not start
 * (denied, would need an answer, no shell tool, aborted before it began); the reason is in `tail`.
 */
export async function runCheck(input: CheckRunInput): Promise<StepCheck> {
  const { ctx, command, by, timeoutMs, signal, redact, graceMs = 10_000 } = input
  const at = Date.now()
  const notRun = (reason: string): StepCheck => ({ state: "not-run", at: Date.now(), tail: redact(reason).slice(0, 400) })
  let started = false
  const stop = new AbortController()
  const onAbort = () => stop.abort()
  try {
    if (signal.aborted) return notRun("the session started working again")
    signal.addEventListener("abort", onAbort, { once: true })
    const tools = await Effect.runPromise(ctx.tool.list())
    const shell = tools.find((tool) => tool.id === "shell")
    if (!shell) return notRun("the shell tool is not available in this project")

    const callID = `apex_check_${Date.now().toString(36)}_${++seq}`
    const context = {
      sessionID: by.sessionID as never,
      agent: by.agent as never,
      messageID: `msg_apexcheck${Date.now().toString(36)}` as never,
      id: callID as never,
      // The shell tool reports progress once the permission is granted and the command exists: that is "started".
      progress: () =>
        Effect.sync(() => {
          started = true
        }),
      automation: { id: CHECK_AUTOMATION_ID as never },
      // A check is one command: it cannot call other tools.
      tool: { call: () => Effect.fail(new Tool.Error({ message: "a plan check can only run its command" })) },
    } as Parameters<(typeof shell)["execute"]>[1]

    // A request that needs an answer is dropped, not shown: nobody is present to give it.
    let asked = false
    const watcher = setInterval(() => {
      if (started || asked) return
      void Effect.runPromise(ctx.permission.list({ sessionID: by.sessionID } as never) as never)
        .then((body) => {
          const list = Array.isArray(body) ? body : Array.isArray((body as { data?: unknown })?.data) ? (body as { data: unknown[] }).data : []
          if (started || asked) return
          if (list.some((item) => (item as { source?: { id?: unknown } })?.source?.id === callID)) {
            asked = true
            stop.abort()
          }
        })
        .catch(() => undefined)
    }, 250)
    // Backstop over the shell tool's own timeout (which stops the command and fails the call).
    const backstop = setTimeout(() => stop.abort(), timeoutMs + graceMs)
    try {
      const result = await Effect.runPromise(shell.execute({ command, timeout: timeoutMs }, context), { signal: stop.signal })
      const out = (result.output ?? {}) as { exitCode?: number | null; output?: unknown }
      const body = text(out.output) || (Array.isArray(result.content) ? result.content.map((part) => text((part as { text?: unknown }).text)).join("\n") : text(result.content))
      const exit = typeof out.exitCode === "number" ? out.exitCode : undefined
      if (exit === 0) return { state: "pass", at: Date.now() }
      return { state: "fail", at: Date.now(), ...(exit !== undefined ? { exit } : {}), tail: redact(tailOf(body)) }
    } catch (error) {
      if (asked) return notRun("the shell rules ask for approval before this command, and a check never waits for an answer")
      if (signal.aborted) return notRun("the session started working again; stopped")
      const message = errorText(error)
      if (!started) return notRun(message)
      const timedOut = Date.now() - at >= timeoutMs - 500
      // The shell tool's own timeout text suggests a larger `timeout`, which a check cannot pass: say what happened.
      return { state: timedOut ? "timeout" : "fail", at: Date.now(), tail: timedOut ? `stopped after ${Math.round(timeoutMs / 1000)}s (plan.checkTimeoutSec)` : redact(tailOf(message)) }
    } finally {
      clearInterval(watcher)
      clearTimeout(backstop)
    }
  } catch (error) {
    return notRun(errorText(error))
  } finally {
    signal.removeEventListener("abort", onAbort)
  }
}
