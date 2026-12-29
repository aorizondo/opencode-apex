/**
 * Pure helpers of the credential card (gui/cred.ts): how a claim reply reads, and when a claim or the card is
 * stale. No host API here, so the tests run under plain Bun (test/cred-model.test.ts). Texts come from gui/cred-text.ts.
 */
import { say } from "./cred-text"

/** A claim that gets no answer in this time is given up: the card asks again on the next pump. */
export const CLAIM_TIMEOUT_SECONDS = 10
/** How often the card checks its own state (a stuck claim, a card whose session is no longer shown). */
export const SWEEP_SECONDS = 5

/** The status of a `cred.claim` reply, or `error` when the call failed or the reply has no status. */
export function claimStatusOf(output: unknown, failed = false): string {
  if (failed || output === null || typeof output !== "object" || Array.isArray(output)) return "error"
  const status = (output as { status?: unknown }).status
  return typeof status === "string" && status !== "" ? status : "error"
}

/** A claim still unanswered after its timeout (plus a margin for the sweep). */
export function isClaimStale(claimingSince: number, now: number, timeoutSeconds = CLAIM_TIMEOUT_SECONDS): boolean {
  return claimingSince > 0 && now - claimingSince > timeoutSeconds * 1000 + SWEEP_SECONDS * 1000
}

/** The card must give its claim back when its session is no longer shown and nobody answered it. */
export function isCardLeft(card: { settled: boolean; answered: boolean }, showing: boolean): boolean {
  return !card.settled && !card.answered && !showing
}

/** A path without trailing slashes ("/" stays "/"), so two spellings of one directory compare equal. */
function normDir(dir: string): string {
  const trimmed = dir.replace(/\/+$/, "")
  return trimmed === "" ? "/" : trimmed
}

/**
 * The window's route shows this session. By session ID, plus the directory when both sides know it. Never by server
 * ID: OpenCode names one server differently in events (`local`) and in routes (`sidecar`).
 */
export function routeShowsSession(
  route: { kind: string; sessionId?: string; directory?: string },
  sessionID: string,
  directory: string | undefined,
): boolean {
  if (route.kind !== "session" || !sessionID || route.sessionId !== sessionID) return false
  if (!route.directory || !directory) return true
  return normDir(route.directory) === normDir(directory)
}

/**
 * A request the window already holds (shown, claiming or queued) or knows is settled is not queued again. Used by the
 * `cred.request` event and by `cred.pending` (a window that opened or reloaded), so both paths dedupe the same way.
 */
export function isHeldRequest(requestID: string, held: readonly string[], settled: ReadonlySet<string>): boolean {
  return requestID === "" || held.includes(requestID) || settled.has(requestID)
}

/** A reply that says the request is no longer open: the card closes (answered elsewhere, or timed out). */
export function isGoneReply(reply: { status?: string } | undefined): boolean {
  return reply?.status === "gone"
}

/**
 * A reply that says this window no longer holds the request (`refused`: its claim or token is gone). Retrying here
 * cannot help, so the card closes with a notice; the request itself may still be open in another UI.
 */
export function isRefusedReply(reply: { status?: string } | undefined): boolean {
  return reply?.status === "refused"
}

/** The notice when a settle reply is `refused`. Never carries values. */
export const refusedNotice = (locale = ""): string => say(locale, "refused")

/**
 * Whether a settle reply (`cred.submit` or `cred.cancel`) closes the card: `accepted` (answered), `cancelled` (the
 * cancel went through) or `gone` (already settled elsewhere). A failed call, a refusal or an invalid answer does not:
 * the card stays open with the error, so the person can try again.
 */
export function replyClosesCard(reply: { status?: string } | undefined): boolean {
  return reply?.status === "accepted" || reply?.status === "cancelled" || reply?.status === "gone"
}

/** The line under the title when a phone page or form is also open for the request (`cred.claim` `phoneOpen`). */
export const phoneOpenNote = (locale = ""): string => say(locale, "phoneOpen")

/** True only when the claim reply says so (`phoneOpen: true`). Absent or any other value: no line. */
export function phoneOpenOf(granted: { phoneOpen?: unknown } | undefined): boolean {
  return granted?.phoneOpen === true
}

/** Where the request is drawn: the dialog when the host has one and it opened, else the card above the composer. */
export function surfaceOf(dialogAvailable: boolean, dialogOpened: boolean): "dialog" | "card" {
  return dialogAvailable && dialogOpened ? "dialog" : "card"
}

/** Field indices in drawing order: the required ones first, then the optional ones. Each group keeps the server's order. */
export function fieldGroups(fields: readonly { required?: boolean }[]): { required: number[]; optional: number[] } {
  const required: number[] = []
  const optional: number[] = []
  fields.forEach((field, i) => {
    if (field.required === true) required.push(i)
    else optional.push(i)
  })
  return { required, optional }
}

/**
 * What a dismiss of the dialog does. Esc, the dialog's X and a press outside («dismiss») only hide it: the claim
 * stays and the strip brings it back. Only the dialog's own Cancel («cancel») cancels the request.
 */
export function dismissOutcome(source: "dismiss" | "cancel"): "hide" | "cancel" {
  return source === "dismiss" ? "hide" : "cancel"
}

/**
 * The strip's line above the composer while the request's dialog is hidden or open. A question that is not about a credential (destroying a
 * machine, downloading a model) comes with no name: its own title is shown.
 */
export function stripLabelOf(name: string, locale = "", title = ""): string {
  return name === "" && title !== "" ? say(locale, "askStrip", { title }) : say(locale, "strip", { name })
}

/** The notice that a request was opened by itself, in a dialog or as a card above the message box. */
export function openedLineOf(surface: "dialog" | "card", name: string, locale = "", title = ""): string {
  if (name === "" && title !== "") return say(locale, surface === "dialog" ? "askDialog" : "askCard", { title })
  return say(locale, surface === "dialog" ? "openedDialog" : "openedCard", { name })
}

/** What a settle reply that did not close the card says to the person (the server's own wording is not shown). */
export function replyErrorOf(reply: { status?: string } | undefined, locale = ""): string {
  if (reply?.status === "invalid") return say(locale, "errInvalid")
  if (reply?.status === "error" || reply === undefined) return say(locale, "errSend")
  return say(locale, "errRejected")
}

/** The field that takes focus first: the first required text field still empty, else the first field (index 0). */
export function focusIndexOf(fields: readonly { required?: boolean; oneOf?: unknown; value?: string }[]): number {
  const at = fields.findIndex((field) => !field.oneOf && field.required === true && (field.value ?? "") === "")
  return Math.max(0, at)
}
