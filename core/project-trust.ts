/**
 * Repository trust (2.4.15, opt-in with `projectConfig.trust: "ask"`).
 *
 * The loader (core/config.ts loadApexConfig) decides whether a repository's apex settings count: with `ask`, only when the
 * personal file records the hash of exactly that content as accepted. This module is the other half: it asks the person,
 * through a native form, and records the answer in the personal file.
 *
 * Rules:
 *   - Never blocks. The form is created in the background once a session is seen; nothing waits for the answer. Until it is
 *     accepted the repository's settings do not count. Nobody to answer (a headless run) is "not accepted".
 *   - The form lists keys and cut values of untrusted text, escaped (core/project-config.ts trustSummary). Sensitive keys the
 *     repository sets are named, never listed with values: they never count.
 *   - An answer is bound to the hash the form was made for. A changed repository config has another hash, so it asks again.
 *   - One form per (personal file, hash) per process while it is open. A form the host cancelled (a reload does that) is
 *     asked again at the next session.
 *   - The decision is written with a comment-preserving edit, one `.apex.bak` backup, and a content hash check.
 *   - Accepted settings count from the NEXT apex load (the plugin reads its configuration once per load).
 */

import { Effect, Stream } from "effect"
import type { Scope } from "effect"
import type { Plugin } from "@opencode/plugin/effect"
import { commitEdit, readConfigText, sha256 } from "./settings-jsonc.js"
import { planFlatEdit, trustSummary } from "./project-config.js"
import type { ProjectTrust } from "./config.js"
import { apexConfigSchema } from "./config.js"
import type { FormDraft } from "./ui-forms.js"
import { createForm, getForm, serverJson } from "./ui-server.js"
import { isUnwatchedSession } from "./advisor-session.js"
import { resolveRootSessionID } from "./advisor-session.js"
import { sayHidden } from "./hidden-messages.js"
import { pluginLog } from "./plugin-log.js"
import { personSay } from "./speaking.js"
import { EN, ES } from "./text/config-text.js"
import { speaking } from "./language.js"

const say = personSay(EN, ES)

export const TRUST_FORM_KIND = "project-trust" as const
export const TRUST_CHOICE_KEY = "choice"

export type TrustAnswer = "accept" | "reject"

/** The form: one choice, the refusal first, no default. */
export function trustDraft(trust: ProjectTrust): FormDraft {
  return {
    title: say("trustTitle"),
    metadata: { kind: "question", source: "apex", apex: TRUST_FORM_KIND },
    fields: [
      {
        key: TRUST_CHOICE_KEY,
        type: "string",
        title: say("trustField"),
        description: trustSummary(trust.keys, trust.ignored),
        required: true,
        custom: false,
        options: [
          { value: "reject", label: say("trustIgnore"), description: say("trustIgnoreHelp") },
          { value: "accept", label: say("trustUse"), description: say("trustUseHelp") },
        ],
      },
    ],
  }
}

/** The answer of the form, or null when it is not the one expected. */
export function parseTrustAnswer(answer: unknown): TrustAnswer | null {
  if (typeof answer !== "object" || answer === null) return null
  const value = (answer as Record<string, unknown>)[TRUST_CHOICE_KEY]
  return value === "accept" || value === "reject" ? value : null
}

/** Writes the decision into the personal file: `projectConfig.accepted|rejected = hash`, the other one removed. */
export async function recordTrustDecision(file: string, hash: string, answer: TrustAnswer): Promise<void> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const before = await readConfigText(file)
    const after = planFlatEdit(
      before,
      [
        { path: ["projectConfig", answer === "accept" ? "accepted" : "rejected"], value: hash },
        { path: ["projectConfig", answer === "accept" ? "rejected" : "accepted"], value: undefined },
      ],
      (config) => {
        const result = apexConfigSchema.safeParse(config)
        if (!result.success) throw new Error(result.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; "))
      },
    )
    try {
      await commitEdit(file, sha256(before), after)
      return
    } catch (error) {
      if (attempt === 0 && (error as { code?: string }).code === "conflict") continue
      throw error
    }
  }
}

export interface TrustDeps {
  readonly trust: ProjectTrust
  readonly personalFile: string
  readonly createForm: (sessionID: string, draft: FormDraft) => Promise<string | null>
  /** `missing`: the host has no such form (cancelled by a reload); null: could not ask. */
  readonly formState: (sessionID: string, formID: string) => Promise<{ status: "pending" } | { status: "answered"; answer: unknown } | { status: "cancelled" } | "missing" | null>
  /** Whether a session is one apex may put the form on: a root session of the person, not a helper. */
  readonly eligible: (sessionID: string) => Promise<boolean>
  readonly say: (sessionID: string, text: string) => Promise<void>
  /** Runs `body` in the language of whoever looks at that session. Default English. */
  readonly speak?: <T>(sessionID: string, body: () => T) => T
  readonly log?: (line: string) => void
  readonly now?: () => number
  /** Minimum ms between two attempts (a form check or a creation) of one controller. Default 30 s. */
  readonly retryMs?: number
  /** Longest ms a call to the host may take before it counts as no answer. Default 15 s. */
  readonly callMs?: number
}

export interface ProjectTrustController {
  /** A session of this location was seen. Starts the question when none is open. Never throws, never waits for the answer. */
  seen(sessionID: string): Promise<void>
  /** `form.replied`. Returns true when the form was ours. */
  replied(formID: string, answer: unknown): Promise<boolean>
  /** `form.cancelled`. Returns true when the form was ours. */
  cancelled(formID: string): boolean
}

interface Open {
  formID: string
  sessionID: string
  hash: string
  file: string
}

const OPEN_KEY = Symbol.for("apex.projecttrust.open.v1")

/** Forms open in this process, by `<personal file>|<hash>`: instances of the plugin in one process share them. */
function openForms(): Map<string, Open> {
  const holder = globalThis as Record<symbol, Map<string, Open> | undefined>
  return (holder[OPEN_KEY] ??= new Map())
}

/** A call that never answers must not hold the question: it counts as no answer. */
async function within<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(fallback), ms)
    ;(timer as { unref?: () => void }).unref?.()
  })
  try {
    return await Promise.race([promise, timeout])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

export function createProjectTrust(deps: TrustDeps): ProjectTrustController {
  const log = deps.log ?? ((line: string) => pluginLog("info", line))
  const speak = deps.speak ?? (<T>(_sessionID: string, body: () => T): T => body())
  const hash = deps.trust.hash
  const key = `${deps.personalFile}|${hash}`
  let creating = false
  let lastTry = -Infinity
  const now = deps.now ?? (() => Date.now())
  const retryMs = deps.retryMs ?? 30_000
  const callMs = deps.callMs ?? 15_000
  const notEligible = new Set<string>()

  async function apply(open: Open, answer: TrustAnswer): Promise<void> {
    try {
      await recordTrustDecision(open.file, open.hash, answer)
      log(`[apex] repository trust: ${answer === "accept" ? "accepted" : "rejected"} (recorded in ${open.file}); counts from the next apex load`)
      await deps.say(
        open.sessionID,
        speak(open.sessionID, () => say(answer === "accept" ? "trustAccepted" : "trustRefused")),
      )
    } catch (error) {
      log(`[apex] repository trust: could not record the answer in ${open.file}: ${String(error)}`)
    }
  }

  return {
    async seen(sessionID) {
      if (!hash || deps.trust.state !== "pending" || creating || notEligible.has(sessionID)) return
      // Events come in bursts: one attempt per window, whatever the outcome.
      if (now() - lastTry < retryMs) return
      lastTry = now()
      try {
        const existing = openForms().get(key)
        if (existing) {
          const state = await within(deps.formState(existing.sessionID, existing.formID), callMs, null)
          // Still pending, or the host cannot be asked right now: leave it.
          if (state === null || (state !== "missing" && state.status === "pending")) return
          openForms().delete(key)
          if (state !== "missing" && state.status === "answered") {
            const parsed = parseTrustAnswer(state.answer)
            if (parsed) await apply(existing, parsed)
            return
          }
        }
        creating = true
        if (!(await within(deps.eligible(sessionID), callMs, false))) {
          if (notEligible.size < 500) notEligible.add(sessionID)
          lastTry = -Infinity
          return
        }
        const formID = await within(deps.createForm(sessionID, speak(sessionID, () => trustDraft(deps.trust))), callMs, null)
        if (!formID) {
          log("[apex] repository trust: no form could be shown (no reachable server); the repository's settings do not count")
          return
        }
        openForms().set(key, { formID, sessionID, hash, file: deps.personalFile })
        log(`[apex] repository trust: asked about ${deps.trust.keys.length} repository setting(s) (hash ${hash.slice(0, 8)}); they do not count until accepted`)
      } catch (error) {
        log(`[apex] repository trust: question failed, the repository's settings do not count: ${String(error)}`)
      } finally {
        creating = false
      }
    },
    async replied(formID, answer) {
      const found = [...openForms().entries()].find(([, open]) => open.formID === formID)
      if (!found) return false
      openForms().delete(found[0])
      const parsed = parseTrustAnswer(answer)
      if (parsed) await apply(found[1], parsed)
      else log("[apex] repository trust: unexpected form answer, ignored")
      return true
    },
    cancelled(formID) {
      const found = [...openForms().entries()].find(([, open]) => open.formID === formID)
      if (!found) return false
      openForms().delete(found[0])
      return true
    },
  }
}

/** Test helper: forgets the forms this process has open. */
export function resetProjectTrust(): void {
  openForms().clear()
}

/**
 * Wires the controller to the host: the first event with a session id starts the question (in the background), and the
 * form events settle it. Registered only when the state is `pending`, so with `projectConfig.trust: "always"` (default)
 * nothing here runs.
 */
export function registerProjectTrust(
  ctx: Plugin.Context,
  input: { trust: ProjectTrust; personalFile: string; directory: string },
): Effect.Effect<void, never, Scope.Scope> {
  return Effect.gen(function* () {
    const controller = createProjectTrust({
      trust: input.trust,
      personalFile: input.personalFile,
      createForm: (sessionID, draft) => createForm(serverJson(input.directory), sessionID, draft),
      formState: (sessionID, formID) => getForm(serverJson(input.directory), sessionID, formID),
      eligible: async (sessionID) => {
        if (await isUnwatchedSession(ctx, sessionID)) return false
        return (await resolveRootSessionID(ctx, sessionID)) === sessionID
      },
      say: (sessionID, text) => sayHidden(ctx, sessionID, text),
      speak: (sessionID, body) => speaking(ctx, sessionID, body),
    })
    // Events of this location: the first one that names a session. Forked: the plugin never waits for the person.
    yield* ctx.event.subscribe().pipe(
      Stream.runForEach((event) =>
        Effect.promise(async () => {
          const e = event as { type?: unknown; data?: { id?: unknown; sessionID?: unknown; answer?: unknown } }
          const type = typeof e.type === "string" ? e.type : ""
          if (type === "form.replied" && typeof e.data?.id === "string") {
            await controller.replied(e.data.id, e.data.answer)
            return
          }
          if (type === "form.cancelled" && typeof e.data?.id === "string") {
            controller.cancelled(e.data.id)
            return
          }
          const sessionID = typeof e.data?.sessionID === "string" ? e.data.sessionID : ""
          if (sessionID && (type.startsWith("session.") || type.startsWith("message."))) await controller.seen(sessionID)
        }).pipe(Effect.catch(() => Effect.void)),
      ),
      Effect.forkScoped,
    )
  })
}
