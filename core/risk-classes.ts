/**
 * Risk classes: which tool calls ask although OpenCode would allow them, and who answers.
 *
 * WHAT IT DOES. Each class is code (core/risk-shell.ts, core/risk-mcp.ts) with an id (core/risk-mark.ts). A call that
 * hits an enforced class goes from `allow` to `ask`, and the event is marked with the class, so the advisor judges it
 * whatever `advisor.actions` says. It only ever raises an `allow`: a `deny` and an `ask` keep their effect, and nothing here
 * lowers anything. An `ask` that falls in a class of the person is marked too, so nothing later answers it for them.
 *
 * MODES, per class:
 *   - `advisor`: asks; the advisor answers first, then the person. Default of the classes in ENFORCED_CLASSES.
 *   - `person`: asks; the advisor never answers.
 *   - `report`: changes nothing, records what it would have asked (core/risk-report.ts). Default of the others.
 *   - `off`.
 * `risk.classes.<id>` sets `advisor`, `person` or `off`, from the person's global config only. `swarm.safeDefaults: false`
 * turns off the ones that ask by default and that `risk.classes` does not name.
 *
 * WHO. Every agent, a repository's own included, except the advisor and the librarian: apex denies them everything outside their
 * job, and only the person's own `guard.agents.<id>` allow opens more (LOCKED_AGENT_IDS, core/helper-lock.ts). Apex's other
 * helpers, apex-runner and apex-call, are judged like any agent.
 *
 * WHERE. Its own `permission.evaluate` hook, registered whatever `modules.swarm` says: after the role policy and before
 * the guard, the temp-dir rule, the grants and the advisor. So the guard still has the last word, temp access still lifts
 * its folder, and the advisor still judges before the person.
 *
 * "THE PERSON RULED ON IT". An explicit `allow` of the person wins (core/person-rules.ts reads their global config). Only an
 * `allow`: when they wrote `ask` or `deny` and the call still arrives allowed, something after their rule lifted it (a
 * repository's config is read later), so the class asks. "Explicit" means aimed at the thing: `"rm -rf node_modules": "allow"` or `beeper_*: "allow"`; a blanket `shell: allow`
 * or `"*": allow` is what the classes exist to temper, so it does not count. For a command that OpenCode could not parse (one
 * resource for the whole line), only a rule with that very text counts: `git *` would cover what comes after the git. A repository's config never counts.
 * Approvals saved with "Allow always" are in OpenCode's database and cannot be seen here: those ask again.
 *
 * FAIL-SAFE. A detector that throws makes the call ask when an enforced class covers that kind of call (FAMILY). A failure of the report part never changes the effect.
 *
 * The permission path runs on every tool call: no I/O here, patterns are compiled once.
 */

import { Effect } from "effect"
import type { Scope } from "effect"
import type { Plugin } from "@opencode/plugin/effect"
import { hostHas } from "./compat.js"
import { insideDir } from "./temp-access.js"
import { LOCKED_AGENT_IDS } from "./helper-lock.js"
import { personVerdict, type PersonRules } from "./person-rules.js"
import { notePermissionReason } from "./permission-record.js"
import { ENFORCED_CLASSES, markOneUse, markRisk, ONE_USE_CLASSES, RISK_CLASSES, setClassifier, type RiskClassId, type RiskMark } from "./risk-mark.js"
import { classifyMcpTool, mcpNamespace, messagingVerb } from "./risk-mcp.js"
import { BROWSER_TOOL, onOpenCodePage } from "./opencode-page.js"
import { noteOutside, noteTouched } from "./own-answers.js"
import { opencodeRisk } from "./risk-opencode.js"
import { recordRisk } from "./risk-report.js"
import { credentialCommand, credentialPath, deployCommand, destructivePattern, isLoopbackUrl, messagingCommand, pipedDownload, publishCommand, uploadCommand } from "./risk-shell.js"
import { speaking } from "./language.js"
import { personSay } from "./speaking.js"
import { EN, ES } from "./text/risk-text.js"
import { recordDecision } from "../guard.js"

const say = personSay(EN, ES)

export type RiskMode = "advisor" | "person" | "off" | "report"
export type RiskModes = Readonly<Record<RiskClassId, RiskMode>>

type Effect3 = "allow" | "deny" | "ask"

interface RiskConfig {
  readonly risk?: { readonly classes?: Readonly<Record<string, "advisor" | "person" | "off">> }
  readonly swarm?: { readonly safeDefaults?: boolean }
}

/** The ids in `risk.classes` that are no class: they do nothing, and index.ts says so in the log. */
export function unknownRiskClasses(config: RiskConfig): string[] {
  return Object.keys(config.risk?.classes ?? {}).filter((id) => !(RISK_CLASSES as readonly string[]).includes(id))
}

/** The mode of every class, from the config in force. */
export function riskModes(config: RiskConfig): RiskModes {
  const asking = config.swarm?.safeDefaults === false ? "off" : "advisor"
  return Object.fromEntries(
    RISK_CLASSES.map((id) => [id, config.risk?.classes?.[id] ?? ((ENFORCED_CLASSES as readonly string[]).includes(id) ? asking : "report")]),
  ) as Record<RiskClassId, RiskMode>
}

// ---------------------------------------------------------------------------
// The engine
// ---------------------------------------------------------------------------

export interface RiskQuery {
  readonly agent?: string
  readonly action: string
  readonly resources: readonly string[]
  readonly incoming: Effect3
  readonly metadata?: Readonly<Record<string, unknown>>
  /** The browser of this session is on OpenCode's own page (core/opencode-page.ts). */
  readonly onPage?: boolean
}

/** What a class saw in a call. `rule` is a static label: never a piece of the command, a path or an input. */
export interface RiskFinding {
  readonly id: RiskClassId
  readonly rule: string
}

export interface RiskVerdict extends RiskFinding, RiskMark {
  readonly effect: "ask"
  /** The check threw and the call asks to be safe. */
  readonly failed?: boolean
}

export interface RiskEngineOptions {
  readonly modes: RiskModes
  readonly person: PersonRules
  /** MCP servers now configured, read when asked: servers come and go. */
  readonly servers: () => readonly string[]
  /** MCP servers that are apex's own (their tools are left to the person). */
  readonly ownServers: readonly string[]
  /** OpenCode's temp dir: `external_directory` there is not asked (the temp-access hook would lift it anyway). */
  readonly tempDir: string
  /** The addresses OpenCode answers at (core/opencode-page.ts), read when asked. */
  readonly origins?: () => readonly string[]
  /** Is the server's password in the environment that commands inherit? Read when asked. Default: this process, which is the server. */
  readonly passwordInEnv?: () => boolean
}

export interface RiskEngine {
  /** True when at least one class asks. */
  readonly enforcing: boolean
  /** The ask of an enforced class, or null when nothing changes. May throw: see `failSafe`. */
  readonly decide: (query: RiskQuery) => RiskVerdict | null
  /** What the classes in report mode would have asked. */
  readonly report: (query: RiskQuery) => RiskFinding[]
  /** The class of the person that the call falls in, whatever its effect. May throw. */
  readonly personClass: (query: RiskQuery) => RiskClassId | undefined
  /** The call falls in an enforced class whose allows are never remembered (ONE_USE_CLASSES). May throw. */
  readonly oneUse: (query: RiskQuery) => boolean
  /** Every class the call falls in, whatever its mode and its effect. May throw. */
  readonly classes: (query: RiskQuery) => readonly RiskClassId[]
  /** The call acts on OpenCode itself, also when the person's own rule allows it. May throw. */
  readonly touches: (query: RiskQuery) => boolean
  /** The ask for a call whose `decide` threw, or null when no enforced class covers that kind of call. */
  readonly failSafe: (query: RiskQuery) => RiskVerdict | null
  /** The MCP server of an action, or undefined when it is not an MCP tool of a server apex judges. */
  readonly mcpOf: (action: string) => { server: string; tool: string } | undefined
}

type Family = "shell" | "external_directory" | "read" | "edit" | "webfetch" | "opencode_api" | "artifact_publish" | "mcp"

/** Most specific first: a call that hits several classes carries the first one. */
const ORDER: readonly RiskClassId[] = [
  "destructive-shell", "remote-code", "opencode-api", "opaque-shell", "credentials", "upload-exfil", "publish-push", "deploy",
  "external-messaging", "outside-project", "mcp-write", "mcp-unknown",
]

/** The classes that judge each kind of call, for the fail-safe. */
const FAMILY: Readonly<Record<Family, readonly RiskClassId[]>> = {
  shell: ["destructive-shell", "remote-code", "opencode-api", "opaque-shell", "credentials", "upload-exfil", "publish-push", "deploy", "external-messaging"],
  external_directory: ["outside-project", "credentials"],
  read: ["opencode-api", "credentials"],
  edit: ["opencode-api", "credentials"],
  webfetch: ["opencode-api", "upload-exfil"],
  opencode_api: ["opencode-api"],
  artifact_publish: ["publish-push"],
  mcp: ["mcp-write", "mcp-unknown", "external-messaging"],
}

/** OpenCode's own actions, never an MCP tool. `artifact_publish` could be one: server `artifact`, tool `publish`. */
const NATIVE: ReadonlySet<string> = new Set(["shell", "external_directory", "read", "edit", "webfetch", "opencode_api"])

const WRITE_METHODS = /^(?:POST|PUT|PATCH|DELETE)$/i

const passwordInEnv = (): boolean => Boolean(process.env.OPENCODE_PASSWORD || process.env.OPENCODE_SERVER_PASSWORD)

export function createRiskEngine(options: RiskEngineOptions): RiskEngine {
  const own = new Set(options.ownServers.map(mcpNamespace))
  const enforced = (id: RiskClassId): boolean => options.modes[id] === "advisor" || options.modes[id] === "person"
  const enforcedIds = ORDER.filter(enforced)
  const reportIds = ORDER.filter((id) => options.modes[id] === "report")
  // Longest namespace first: server `beeper` must not claim the tools of server `beeper_work`.
  const ordered = (): string[] => [...options.servers()].map(mcpNamespace).sort((a, b) => b.length - a.length)

  const mcpOf: RiskEngine["mcpOf"] = (action) => {
    for (const server of ordered()) {
      if (action.startsWith(`${server}_`) && action.length > server.length + 1) {
        return own.has(server) ? undefined : { server, tool: action.slice(server.length + 1) }
      }
    }
    return undefined
  }

  /** The person allowed it explicitly for this agent, action and resource. */
  const ruled = (query: RiskQuery, resource: string): boolean => {
    const verdict = personVerdict(options.person, query.agent, query.action, resource)
    if (verdict?.specific !== true || verdict.rule.effect !== "allow") return false
    return !(query.action === "shell" && query.metadata?.reason) || verdict.rule.resource === resource
  }

  /** The first resource the person did not allow and `test` labels. */
  const resourceRule = (query: RiskQuery, test: (resource: string) => string | undefined): string | undefined => {
    for (const resource of query.resources) {
      const label = test(resource)
      if (label && !ruled(query, resource)) return label
    }
    return undefined
  }

  const onOpenCode = (query: RiskQuery, resources: readonly string[]): string | undefined =>
    opencodeRisk(query.action, resources, query.metadata, query.resources.length === 1, {
      onPage: query.onPage === true,
      passwordInEnv: (options.passwordInEnv ?? passwordInEnv)(),
      // Only a browser tool is asked where it goes.
      ...(BROWSER_TOOL.test(query.action) ? { origins: options.origins?.() ?? [] } : {}),
    })

  /** What one class sees in the call, whatever its mode. */
  const find = (id: RiskClassId, query: RiskQuery): Omit<RiskFinding, "id"> | null => {
    const { action, resources } = query
    const shell = (test: (command: string) => string | undefined) => {
      const label = action === "shell" ? resourceRule(query, test) : undefined
      return label ? { rule: `ask shell ${label}` } : null
    }
    const mcp = () => {
      const tool = NATIVE.has(action) ? undefined : mcpOf(action)
      return tool && !ruled(query, "*") ? tool : undefined
    }
    switch (id) {
      case "destructive-shell":
        return shell((command) => destructivePattern(command, resources))
      case "remote-code":
        // The pipe is invisible to the patterns; the call's resources together show it. A person's explicit rule on
        // the interpreter (`"sh": allow`) or the downloader covers the call.
        return action === "shell" && pipedDownload(resources) && !resources.some((resource) => ruled(query, resource))
          ? { rule: "ask shell <download> | <interpreter>" }
          : null
      case "opencode-api": {
        const left = resources.filter((resource) => !ruled(query, resource))
        const label = left.length > 0 ? onOpenCode(query, left) : undefined
        return label ? { rule: `ask ${action} ${label}` } : null
      }
      case "opaque-shell":
        // OpenCode sends `metadata.reason` only for a command its scanner could not parse.
        return shell(() => (query.metadata?.reason ? "<not parsed>" : undefined))
      case "credentials": {
        if (action === "shell") return shell(credentialCommand)
        if (action !== "read" && action !== "edit" && action !== "external_directory") return null
        const label = resourceRule(query, credentialPath)
        return label ? { rule: `ask ${action} ${label}` } : null
      }
      case "upload-exfil": {
        if (action !== "webfetch") return shell(uploadCommand)
        const method = query.metadata?.method
        if (typeof method !== "string" || !WRITE_METHODS.test(method.trim())) return null
        const away = resourceRule(query, (url) => (isLoopbackUrl(url) ? undefined : "write method"))
        return away ? { rule: `ask webfetch ${away}` } : null
      }
      case "publish-push":
        if (action === "artifact_publish") return ruled(query, resources[0] ?? "*") ? null : { rule: "ask artifact_publish" }
        return shell(publishCommand)
      case "deploy":
        return shell(deployCommand)
      case "external-messaging": {
        if (action === "shell") return shell(messagingCommand)
        const tool = mcp()
        const verb = tool && messagingVerb(tool.tool)
        return tool && verb ? { rule: `ask mcp ${tool.server}_* (${verb})` } : null
      }
      case "outside-project": {
        if (action !== "external_directory") return null
        const outside = resources.some((resource) => !insideDir(resource, options.tempDir) && !ruled(query, resource))
        return outside ? { rule: "ask external_directory" } : null
      }
      case "mcp-write":
      case "mcp-unknown": {
        const tool = mcp()
        const kind = tool && classifyMcpTool(tool.tool)
        if (!tool || kind !== (id === "mcp-write" ? "write" : "unknown")) return null
        return id === "mcp-write"
          ? { rule: `ask mcp ${tool.server}_* (writes)` }
          : { rule: `ask mcp ${tool.server}_* (unknown verb)` }
      }
    }
  }

  const routeOf = (id: RiskClassId) => (options.modes[id] === "person" ? ("person" as const) : ("advisor" as const))
  const exempt = (query: RiskQuery): boolean => query.agent !== undefined && LOCKED_AGENT_IDS.includes(query.agent)
  const applies = (query: RiskQuery): boolean => query.incoming === "allow" && !exempt(query)
  const oneUseIds = ONE_USE_CLASSES.filter(enforced)
  const personIds = enforcedIds.filter((id) => options.modes[id] === "person")

  const personClass: RiskEngine["personClass"] = (query) => (exempt(query) ? undefined : personIds.find((id) => find(id, query)))
  const oneUse: RiskEngine["oneUse"] = (query) => !exempt(query) && oneUseIds.some((id) => find(id, query))

  const classes: RiskEngine["classes"] = (query) => ORDER.filter((id) => find(id, query))
  const touches: RiskEngine["touches"] = (query) => onOpenCode(query, query.resources) !== undefined

  const decide: RiskEngine["decide"] = (query) => {
    if (!applies(query)) return null
    let first: RiskVerdict | null = null
    for (const id of enforcedIds) {
      const route = routeOf(id)
      // Only a class of the person can still change the verdict once another one asked.
      if (first && route !== "person") continue
      const seen = find(id, query)
      if (!seen) continue
      const verdict: RiskVerdict = { effect: "ask", id, route, ...seen }
      if (route === "person") return verdict
      first = verdict
    }
    return first
  }

  const report: RiskEngine["report"] = (query) => {
    if (!applies(query)) return []
    return reportIds.flatMap((id) => {
      const seen = find(id, query)
      return seen ? [{ id, ...seen }] : []
    })
  }

  const isMcp = (query: RiskQuery): boolean => {
    if (NATIVE.has(query.action)) return false
    try {
      return mcpOf(query.action) !== undefined
    } catch {
      // The server list is what failed: OpenCode asks for an MCP tool with `*` and its input in the metadata.
      return query.resources.every((resource) => resource === "*") && query.metadata !== undefined && "input" in query.metadata
    }
  }

  const failSafe: RiskEngine["failSafe"] = (query) => {
    if (query.incoming === "deny" || exempt(query)) return null
    const own = Object.hasOwn(FAMILY, query.action) ? FAMILY[query.action as Family] : []
    const ids = [...own, ...(isMcp(query) ? FAMILY.mcp : [])].filter(enforced)
    const id = ids.find((candidate) => options.modes[candidate] === "person") ?? ids[0]
    return id ? { effect: "ask", id, route: routeOf(id), rule: `ask ${own.length > 0 ? query.action : "mcp"} (check failed)`, failed: true } : null
  }

  return { enforcing: enforcedIds.length > 0, decide, report, personClass, oneUse, classes, touches, failSafe, mcpOf }
}

// ---------------------------------------------------------------------------
// The hook
// ---------------------------------------------------------------------------

/** The `permission.evaluate` event, as the hook sees it. */
export interface RiskEvent {
  readonly sessionID: string
  readonly agent?: string
  /** The tool call it belongs to. */
  readonly source?: unknown
  readonly action: string
  readonly resources?: readonly string[]
  readonly metadata?: Readonly<Record<string, unknown>>
  effect: Effect3
  message?: string
}

/**
 * Raises an `allow` to `ask` for an enforced class and records what the others would have asked. An `ask` keeps its effect and
 * is only marked. Returns the effect it replaced, or null. The effect and the marks come first: what may still throw after
 * them (texts, notes, records) leaves the call asking.
 */
export function applyRiskClasses(
  event: RiskEvent,
  engine: RiskEngine,
  record: typeof recordRisk = recordRisk,
  speak: (body: () => string) => string = (body) => body(),
): Effect3 | null {
  const before = event.effect
  if (before === "deny") return null
  const resources = event.resources ?? []
  if (event.action === "external_directory") noteOutside(event)
  const query: RiskQuery = { agent: event.agent, action: event.action, resources, incoming: before, metadata: event.metadata, onPage: onOpenCodePage(event.sessionID) }
  markTouched(engine, query)
  setClassifier(event, (some) => engine.classes({ ...query, resources: some }))
  if (before === "ask") {
    markAsk(event, engine, query)
    return null
  }
  let verdict: RiskVerdict | null
  try {
    verdict = engine.decide(query)
  } catch (error) {
    verdict = engine.failSafe(query)
    console.error(`[apex.risk] check of '${event.action}' failed${verdict ? ", so it asks" : ""}: ${String(error)}`)
  }
  if (verdict) {
    event.effect = "ask"
    markRisk(event, { id: verdict.id, route: verdict.route })
    markOnce(event, engine, query)
  }
  try {
    for (const seen of engine.report(query)) record({ id: seen.id, agent: event.agent, action: event.action, rule: seen.rule, asked: verdict !== null })
  } catch (error) {
    console.error(`[apex.risk] report of '${event.action}' failed: ${String(error)}`)
  }
  if (!verdict) return null
  const { id, failed } = verdict
  const why = (): string => say(failed ? "why.failed" : `why.${id}`)
  event.message = [event.message, speak(() => say("prompt", { id, why: why() }))].filter((part) => part).join("\n")
  notePermissionReason(event, "safe-default")
  recordDecision({
    at: Date.now(),
    agent: event.agent ?? "(no agent)",
    action: event.action,
    resources,
    incoming: before,
    effect: "ask",
    applied: "ask",
    reason: `risk class ${id}: ${why()}`,
    rule: `risk ${verdict.id}: ${verdict.rule}`,
  })
  return before
}

/** A call that acts on OpenCode itself could answer prompts for the person: his own answers stop counting (core/own-answers.ts). */
function markTouched(engine: RiskEngine, query: RiskQuery): void {
  let touched = true
  try {
    touched = engine.touches(query)
  } catch {
    // Not checked: as if it did. The check that decides logs the error.
  }
  if (touched) noteTouched()
}

/** Marks a call whose allow must not be remembered. When the check fails it is marked too. */
function markOnce(event: RiskEvent, engine: RiskEngine, query: RiskQuery): void {
  let once = true
  try {
    once = engine.oneUse(query)
  } catch {
    // Already logged by the check that decides.
  }
  if (once) markOneUse(event)
}

/** An `ask` that was there before: a class of the person claims it, so no grant, profile or advisor answers for them. */
function markAsk(event: RiskEvent, engine: RiskEngine, query: RiskQuery): void {
  let id: RiskClassId | undefined
  try {
    id = engine.personClass(query)
  } catch (error) {
    const verdict = engine.failSafe(query)
    if (verdict?.route === "person") id = verdict.id
    console.error(`[apex.risk] check of '${event.action}' failed${id ? ", so only the person answers" : ""}: ${String(error)}`)
  }
  if (id) markRisk(event, { id, route: "person" })
  markOnce(event, engine, query)
}

/** The engine with what its hook and `/apex-swarm permissions` need. */
export interface RiskRuntime {
  readonly engine: RiskEngine
  readonly person: PersonRules
  readonly servers: () => readonly string[]
}

/**
 * Builds the engine. The MCP servers are read from the transform each time OpenCode rebuilds its MCP config (the same
 * place extras.ts sees the person's own servers), so a server added later is covered.
 */
export function createRiskRuntime(ctx: Plugin.Context, options: Omit<RiskEngineOptions, "servers">): Effect.Effect<RiskRuntime, never, Scope.Scope> {
  return Effect.gen(function* () {
    let listed: readonly string[] = []
    if (hostHas(ctx, "mcp.transform")) {
      yield* ctx.mcp.transform((editor) => {
        listed = editor.list().map(([name]) => mcpNamespace(name))
      })
    }
    const servers = () => listed
    return { engine: createRiskEngine({ ...options, servers }), person: options.person, servers }
  })
}

/**
 * Registers the hook. Call it after the role policy and before the guard. OpenCode runs the hooks one after another and a
 * throw ends the chain (see guard.ts): a guard `deny` would be skipped. So nothing escapes from here.
 */
export function registerRiskHook(ctx: Plugin.Context, runtime: RiskRuntime): Effect.Effect<void, never, Scope.Scope> {
  return ctx.permission.hook("evaluate", (event) =>
    Effect.sync(() => {
      const e = event as unknown as RiskEvent
      try {
        applyRiskClasses(e, runtime.engine, recordRisk, (body) => speaking(ctx, e.sessionID, body))
      } catch (error) {
        if (e.effect === "allow" && runtime.engine.enforcing) e.effect = "ask"
        console.error(`[apex.risk] evaluation failed, left as ${e.effect}: ${String(error)}`)
      }
    }),
  ) as Effect.Effect<void, never, Scope.Scope>
}
