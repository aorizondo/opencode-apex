/**
 * The voice model as an agent (2.4.42), plugin side. From the OpenCode agent named in `voice.call.agent` come the prompt and, through
 * `voice.call.tools.opencode`, the OpenCode tools the voice may run itself. A tool is offered only when it is in the person's list AND the
 * agent allows it outright (core/voice/persona.ts). It runs with THAT agent through the same path as `tools.run` (core/tools-run.ts), so
 * OpenCode's permissions of the agent apply: what resolves to "ask" goes the normal way, and nothing here ever answers a permission. The
 * result is redacted and cut, and the run has a time limit; the call's audio never waits for it.
 */

import { Effect, Schema } from "effect"
import type { Plugin } from "@opencode/plugin/effect"
import { makeToolsRunner } from "./tools-run.js"
import type { ToolDef } from "./voice/call.js"
import { toolEffect, voiceTools, type ListedTool, type Rule } from "./voice/persona.js"

/** The most a tool may take, and the most of its output the voice hears. */
export const VOICE_TOOL_MS = 20_000
export const VOICE_RESULT_MAX = 2000
/** Tools running for the voice at the same time. */
export const VOICE_TOOLS_AT_ONCE = 3

export interface AgentView {
  readonly prompt: string
  readonly rules: readonly Rule[]
}

export interface PersonaPort {
  /** The agent's prompt and permissions. Null: there is no such agent. */
  agent(name: string): Promise<AgentView | null>
  tools(): Promise<readonly ListedTool[]>
  run(agent: string, tool: string, input: Record<string, unknown>, timeoutMs: number): Promise<{ ok: boolean; content?: string; error?: string }>
}

export interface Persona {
  readonly agent: string
  readonly prompt: string
  readonly defs: readonly ToolDef[]
  /** Function name → OpenCode tool id, for this call only. */
  readonly ids: ReadonlyMap<string, string>
  /** For the log: what was left out and why. */
  readonly notes: readonly string[]
}

/** The persona of a call, from the settings. Undefined: no agent named (apex's own prompt, no tools of OpenCode). */
export async function loadPersona(port: PersonaPort, agent: string | undefined, wanted: readonly string[]): Promise<Persona | undefined> {
  if (!agent) return wanted.length > 0 ? { agent: "", prompt: "", defs: [], ids: new Map(), notes: ["voice.call.tools.opencode needs voice.call.agent: no OpenCode tool is given to the voice"] } : undefined
  const view = await port.agent(agent).catch(() => null)
  if (!view) return { agent, prompt: "", defs: [], ids: new Map(), notes: [`voice.call.agent: no agent named ${agent}: apex's own prompt is used`] }
  const picked = wanted.length === 0 ? { defs: [], ids: new Map<string, string>(), skipped: [] as string[] } : voiceTools(view.rules, await port.tools().catch(() => []), wanted)
  return { agent, prompt: view.prompt, defs: picked.defs, ids: picked.ids, notes: picked.skipped.map((s) => `voice.call.tools.opencode: ${s}`) }
}

/** What a voice tool call got: the words the voice hears. */
export async function runVoiceTool(
  port: PersonaPort,
  persona: Persona,
  call: { readonly name: string; readonly arguments: unknown },
  redact: (text: string) => string | undefined,
  timeoutMs = VOICE_TOOL_MS,
): Promise<string> {
  const id = persona.ids.get(call.name)
  if (id === undefined) return "That function is not available."
  // The agent may have changed since the call began: the rule is read again, and only an outright allow runs.
  const view = await port.agent(persona.agent).catch(() => null)
  const listed = (await port.tools().catch(() => [])).find((t) => t.id === id)
  if (!view || !listed || toolEffect(view.rules, listed.permission ?? listed.id) !== "allow") return "That function is not allowed."
  const input = typeof call.arguments === "object" && call.arguments !== null && !Array.isArray(call.arguments) ? (call.arguments as Record<string, unknown>) : {}
  const out = await port.run(persona.agent, id, input, timeoutMs).catch((error: unknown) => ({ ok: false as const, error: String(error) }))
  const text = out.ok ? (out.content ?? "(no output)") : `It failed: ${out.error ?? "unknown error"}`
  // No redaction engine, nothing leaves for a model.
  const clean = redact(text.slice(0, VOICE_RESULT_MAX * 2))
  if (clean === undefined) return "The result cannot be shown."
  return clean.length > VOICE_RESULT_MAX ? `${clean.slice(0, VOICE_RESULT_MAX)}…` : clean
}

// ---------------------------------------------------------------------------
// The live port
// ---------------------------------------------------------------------------

function jsonSchemaOf(input: unknown): Record<string, unknown> {
  const loose = { type: "object", properties: {}, additionalProperties: true }
  try {
    if (typeof input === "object" && input !== null && Schema.isSchema(input)) {
      const doc = Schema.toJsonSchemaDocument(input as never) as { schema?: Record<string, unknown> }
      return doc.schema && doc.schema.type === "object" ? doc.schema : loose
    }
  } catch {
    return loose
  }
  return typeof input === "object" && input !== null && (input as Record<string, unknown>).type === "object" ? (input as Record<string, unknown>) : loose
}

export function livePersonaPort(ctx: Plugin.Context): PersonaPort {
  return {
    async agent(name) {
      const got = await Effect.runPromise(ctx.agent.get({ agentID: name as never }).pipe(Effect.catch(() => Effect.succeed(null))))
      if (!got) return null
      const data = got.data as { system?: string; permissions?: readonly Rule[] }
      return { prompt: typeof data.system === "string" ? data.system : "", rules: Array.isArray(data.permissions) ? data.permissions : [] }
    },
    async tools() {
      const list = await Effect.runPromise(ctx.tool.list())
      return list.map((t) => ({ id: t.id, ...(typeof t.options?.permission === "string" ? { permission: t.options.permission } : {}), description: t.description, parameters: jsonSchemaOf(t.input) }))
    },
    async run(agent, tool, input, timeoutMs) {
      const runner = makeToolsRunner(ctx, { enabled: true, allow: [tool], deny: [], agent, timeoutMs })
      const out = await runner({ tool, input, agent, timeoutMs })
      return { ok: out.ok, ...(out.content !== undefined ? { content: out.content } : out.output !== undefined ? { content: JSON.stringify(out.output) } : {}), ...(out.error ? { error: out.error } : {}) }
    },
  }
}
