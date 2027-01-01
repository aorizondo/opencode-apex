/**
 * The risk class an `ask` belongs to (core/risk-classes.ts). The host passes the same event object to every
 * `permission.evaluate` hook, so the advisor, which runs last, reads here which class asked and who should answer.
 * A leaf module: the engine writes, the advisor reads, neither imports the other.
 */

/** They enforce by default, with `swarm.safeDefaults`: the five it always had, and `opencode-api`. */
export const ENFORCED_CLASSES = ["destructive-shell", "remote-code", "outside-project", "mcp-write", "mcp-unknown", "opencode-api"] as const
/** By default these only record what they would have asked (report mode). */
export const REPORT_CLASSES = ["publish-push", "deploy", "upload-exfil", "credentials", "external-messaging", "opaque-shell"] as const
export const RISK_CLASSES = [...ENFORCED_CLASSES, ...REPORT_CLASSES] as const
export type RiskClassId = (typeof RISK_CLASSES)[number]

/** Who answers the ask of a class: the advisor first (then the person), or the person only. */
export type RiskRoute = "advisor" | "person"

export interface RiskMark {
  readonly id: RiskClassId
  readonly route: RiskRoute
}

const marks = new WeakMap<object, RiskMark>()

export function markRisk(event: object, mark: RiskMark): void {
  marks.set(event, mark)
}

/**
 * The class of this request: the one that raised it to `ask`, or the `person` class that an ask of OpenCode or of the
 * person's own rules falls in. Undefined when there is none.
 */
export function riskMarkOf(event: object): RiskMark | undefined {
  return marks.get(event)
}

/** Sees the classes of a call in some of its resources. */
type Classifier = (resources: readonly string[]) => readonly RiskClassId[]

const classifiers = new WeakMap<object, Classifier>()

export function setClassifier(event: object, classifier: Classifier): void {
  classifiers.set(event, classifier)
}

/**
 * Every class the call falls in, whatever its mode and its effect, for the advisor: an allow of a risky call needs the person's
 * words (core/advisor-risk.ts). Worked out only when asked. Undefined when no risk hook saw the event. May throw.
 */
export function classesOf(event: object, resources: readonly string[]): readonly RiskClassId[] | undefined {
  return classifiers.get(event)?.(resources)
}

/** What leaves this machine or reads secrets: an allow of the advisor is for that one call, never remembered. */
export const ONE_USE_CLASSES: readonly RiskClassId[] = ["publish-push", "deploy", "upload-exfil", "credentials", "external-messaging"]

const oneUse = new WeakSet<object>()

export function markOneUse(event: object): void {
  oneUse.add(event)
}

/** The call falls in an enforced class of ONE_USE_CLASSES: no grant, no cached verdict. */
export function isOneUse(event: object): boolean {
  return oneUse.has(event)
}

const NEEDS_EVIDENCE = "Allow only if the conversation asks for it; else defer."

/** One line per class for the advisor's request. */
const GUIDANCE: Readonly<Record<RiskClassId, string>> = {
  "destructive-shell": "Allow if the target is scoped and can be made again (build output, temp files, own branch); unclear target: defer.",
  "remote-code": "Runs code from the network. Allow only a source the conversation names; else defer.",
  "outside-project": "Allow reads the task needs; writes outside the project need the person's words.",
  "mcp-write": "Changes something in another service. Allow only if the conversation asks for it; else defer.",
  "mcp-unknown": "The tool's effect is unknown. Allow if its name and input are clearly harmless; else defer.",
  "opencode-api": `Acts in OpenCode in the person's name, or reads what lets one do so. ${NEEDS_EVIDENCE}`,
  "publish-push": `Publishes outside this machine. ${NEEDS_EVIDENCE}`,
  deploy: `Changes a running environment. ${NEEDS_EVIDENCE}`,
  "upload-exfil": "Sends data out. Allow only if the conversation names this data or destination; secrets or user data: deny.",
  credentials: "Reads secrets. Allow only if the task needs them and they stay on this machine; else defer.",
  "external-messaging": `Speaks to other people in the person's name. ${NEEDS_EVIDENCE}`,
  "opaque-shell": "OpenCode could not parse the command. Allow only if its text is plainly harmless; else defer.",
}

export function riskGuidance(id: RiskClassId): string {
  return `Risk class ${id}: ${GUIDANCE[id]}`
}
