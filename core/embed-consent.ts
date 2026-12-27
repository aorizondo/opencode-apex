/**
 * Explicit consent before apex downloads an embeddings model (2.4.16).
 *
 * Until 2.4.15 setting `advisor.learn.recall.embeddings.mode` was itself the consent, and the first recall downloaded ~135 MB
 * without asking. Now the first use asks, with the size in MB. A grant is remembered per model in `<memoryDir>/embed-consent.json`;
 * a model that is already installed (runtime installed and every file complete) is never asked about. A refusal, a missing UI
 * (headless) or a timeout means NO for this process; the recall keeps using lexical order.
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { CredUiPort } from "./cred-tools.js"
import { personSay } from "./speaking.js"
import { EN, ES } from "./text/cred-text.js"

const say = personSay(EN, ES)
const plain = <T>(_sessionID: string, body: () => T): T => body()

export interface ModelNeed {
  readonly model: string
  /** Bytes still to download: the runtime when it is not installed (an estimate) plus the missing model bytes. */
  readonly needBytes: number
  readonly installed: boolean
}

export const mb = (bytes: number): string => `${Math.max(1, Math.round(bytes / (1024 * 1024)))} MB`

/** `62 / 186 MB (33%)`; undefined total gives just the done part. */
export function progressText(done: number, total: number): string {
  const d = Math.round(done / (1024 * 1024))
  if (total <= 0) return `${d} MB`
  const t = Math.round(total / (1024 * 1024))
  return `${Math.min(d, t)} / ${t} MB (${Math.min(100, Math.floor((done / total) * 100))}%)`
}

/** From the daemon's `status` reply: what a model needs, or undefined when the reply has no usable shape. */
export function needOf(reply: Record<string, unknown>, model: string, runtimeEstimate: number): ModelNeed | undefined {
  const runtime = reply.runtime as { installed?: unknown; models?: { id?: unknown; complete?: unknown; bytes?: unknown; totalBytes?: unknown }[] } | undefined
  const entry = runtime?.models?.find((m) => m.id === model)
  if (!runtime || !entry || typeof entry.totalBytes !== "number") return undefined
  const installed = runtime.installed === true && entry.complete === true
  const have = typeof entry.bytes === "number" ? entry.bytes : 0
  const need = installed ? 0 : Math.max(0, entry.totalBytes - have) + (runtime.installed === true ? 0 : runtimeEstimate)
  return { model, needBytes: need, installed }
}

const file = (dir: string): string => join(dir, "embed-consent.json")

export function readGrants(dir: string): Record<string, number> {
  try {
    const parsed = JSON.parse(readFileSync(file(dir), "utf8")) as { models?: Record<string, number> }
    return parsed.models && typeof parsed.models === "object" ? parsed.models : {}
  } catch {
    return {}
  }
}

export function recordGrant(dir: string, model: string, now = Date.now()): void {
  const models = { ...readGrants(dir), [model]: now }
  mkdirSync(dir, { recursive: true })
  const tmp = `${file(dir)}.tmp`
  writeFileSync(tmp, `${JSON.stringify({ v: 1, models }, null, 2)}\n`)
  renameSync(tmp, file(dir))
}

let port: CredUiPort | undefined
/** The UI that can show a question to the person (the credential UI port). Without it every ask is a NO. */
export function setEmbedApproval(ui: CredUiPort | undefined): void {
  port = ui
}

export interface AskInput {
  readonly sessionID: string
  readonly directory: string
  readonly need: ModelNeed
}

/** One question, one answer: "yes" only when the person chose to download. No UI, a refusal or a timeout is "no". */
export async function askDownload(input: AskInput, ui: CredUiPort | undefined = port): Promise<"yes" | "no"> {
  if (!ui) return "no"
  try {
    const answer = await ui.askApproval((ui.speak ?? plain)(input.sessionID, () => ({
      sessionID: input.sessionID,
      directory: input.directory,
      title: say("embedTitle", { model: input.need.model }),
      description: say("embedHelp", { model: input.need.model, size: mb(input.need.needBytes) }),
      options: [
        { id: "no", label: say("embedNo") },
        { id: "yes", label: say("embedYes", { size: mb(input.need.needBytes) }) },
      ],
      timeoutMs: 120_000,
    })))
    return answer.status === "answered" && answer.option === "yes" ? "yes" : "no"
  } catch {
    return "no"
  }
}

export interface ConsentDeps {
  readonly dir: string
  readonly model: string
  readonly sessionID: string | undefined
  readonly directory: string
  /** The daemon's `status` call for the model. */
  readonly status: () => Promise<Record<string, unknown>>
  readonly runtimeEstimate: number
  readonly ask?: (input: AskInput) => Promise<"yes" | "no">
  readonly now?: number
}

/**
 * True when the download may go ahead: already installed, or granted before, or the person says yes now.
 * Without a session to show the question in (startup), nothing is asked and the answer is "not yet" (false).
 */
export async function ensureConsent(deps: ConsentDeps): Promise<"granted" | "denied" | "later"> {
  let need: ModelNeed | undefined
  try {
    need = needOf(await deps.status(), deps.model, deps.runtimeEstimate)
  } catch {
    return "later"
  }
  if (!need) return "later"
  if (need.installed) return "granted"
  if (readGrants(deps.dir)[deps.model] !== undefined) return "granted"
  if (!deps.sessionID) return "later"
  const answer = await (deps.ask ?? askDownload)({ sessionID: deps.sessionID, directory: deps.directory, need })
  if (answer === "yes") {
    recordGrant(deps.dir, deps.model, deps.now)
    return "granted"
  }
  return "denied"
}
