/**
 * Layout of the apex settings: which group a key lives in, which keys are shown first, and how each kind of key is
 * edited. Pure data and tiny functions, shared by the Desktop page (gui/settings.ts) and the TUI list through
 * gui/settings-model.ts. Desktop loads gui/ raw, so this file imports nothing.
 *
 * Groups follow what the person wants to do, not the code's modules. A key's group comes from the first matching rule
 * of PLACE (an exact path, or a prefix ending with a dot); a key with no rule is a mistake that
 * test/settings-layout.test.ts catches, so the "advanced" group below holds only keys with a reason (listed in PLACE).
 * Keys in COMMON show first; every other key is behind the group's collapsed "Advanced" part.
 */

export const GROUPS = [
  { id: "overview", title: "Overview" },
  { id: "agents", title: "Agents and models" },
  { id: "swarm", title: "Swarm" },
  { id: "machines", title: "Machines" },
  { id: "permissions", title: "Permissions and safety" },
  { id: "advisor", title: "Permission advisor" },
  { id: "secrets", title: "Secrets" },
  { id: "memory", title: "Memory and learning" },
  { id: "compaction", title: "Compaction" },
  { id: "plan", title: "Plan" },
  { id: "voice", title: "Voice and calls" },
  { id: "automations", title: "Automations and tools" },
  { id: "live", title: "Live output" },
  { id: "watchdog", title: "Stuck sessions" },
  { id: "interface", title: "Interface and workbench" },
  { id: "advanced", title: "Retired and rarely used" },
] as const

export type GroupId = (typeof GROUPS)[number]["id"]

/** First match wins. A string ending in "." is a prefix; any other string is one exact path. */
const PLACE: readonly (readonly [string, GroupId])[] = [
  // Retired or deprecated keys and the internals nobody tunes: their own group, with the reason in their help.
  ["cred.mobile.allowTyped", "advanced"],
  ["advisor.hints.manyCallsThreshold", "advanced"],
  ["tour.model", "advanced"],
  ["tour.demos.cred", "advanced"],
  ["extras.credentialUse.", "advanced"],
  // OpenCode has its own place for MCP servers (`mcp.servers`): this one is for configs shared as one apex block.
  ["extras.mcp", "advanced"],
  ["advisor.learn.nudge.hidden", "advanced"],
  ["advisor.learn.recall.embeddings.dim", "advanced"],
  ["modules.browser", "advanced"],
  // The keys of the machines module (docs/MACHINES.md). Its switch is an overview module like the others; the retired key stays out.
  ["machines.configFile", "advanced"],
  ["machines.", "machines"],
  ["modules.hexTuning", "advanced"],
  ["browser.", "advanced"],
  ["usage.", "advanced"],
  // Not a module chip: the page draws it in its own card, above the groups.
  ["autonomy", "overview"],
  ["language", "overview"],
  ["modules.", "overview"],
  // Model keys of the helper agents and their prompts.
  ["advisor.model", "agents"],
  ["advisor.librarian.model", "agents"],
  ["advisor.system", "agents"],
  ["advisor.promptTemplate", "agents"],
  ["advisor.promptTemplateFile", "agents"],
  ["advisor.location", "agents"],
  ["agents", "agents"],
  ["swarm.compactionAgent", "compaction"],
  ["swarm.autoAllow", "permissions"],
  ["swarm.strictLanes", "permissions"],
  ["swarm.safeDefaults", "permissions"],
  ["risk.", "permissions"],
  ["swarm.", "swarm"],
  ["guard.", "permissions"],
  ["grants.", "permissions"],
  ["projectConfig.", "permissions"],
  ["advisor.learn.", "memory"],
  ["advisor.librarian.", "memory"],
  ["advisor.", "advisor"],
  ["redact.", "secrets"],
  ["cred.", "secrets"],
  ["memory.", "memory"],
  ["memorySync.", "memory"],
  ["idleCompact.", "compaction"],
  ["plan.", "plan"],
  ["ui.panel.", "plan"],
  ["voice.", "voice"],
  ["hexTuning", "advanced"],
  ["hostFlags.", "permissions"],
  ["events.", "automations"],
  ["extras.", "automations"],
  ["shell.", "live"],
  ["maintenance.", "watchdog"],
  ["ui.", "interface"],
  ["tour.", "interface"],
  ["notifications.", "interface"],
  ["notes.", "interface"],
  ["workbench.", "interface"],
]

/** The group of a key, or undefined when no rule names it (a test asserts every schema key has one). */
export function placeOf(path: string): GroupId | undefined {
  return PLACE.find(([match]) => (match.endsWith(".") ? path.startsWith(match) : path === match))?.[1]
}

/** Keys shown before the group's "Advanced" part: the ones people really change. */
export const COMMON: ReadonlySet<string> = new Set([
  "advisor.model", "advisor.librarian.model", "agents",
  "swarm.tiers.orchestrator", "swarm.tiers.fast", "swarm.tiers.specialist", "swarm.tiers.deep", "swarm.tiers.vision",
  "swarm.fanout.enabled", "swarm.fanout.maxConcurrent", "swarm.explore.enabled", "swarm.resumeOnQuota", "swarm.house",
  "guard.mode", "guard.fallback", "grants.enabled", "grants.ttlDays", "grants.profile",
  "swarm.safeDefaults", "swarm.strictLanes", "swarm.autoAllow", "projectConfig.trust",
  "advisor.evaluate", "advisor.decisive", "advisor.hints.enabled", "advisor.timeoutMs",
  "redact.mode", "redact.source.enabled", "cred.kdbx.enabled", "cred.kdbx.path", "cred.kdbx.password",
  "cred.env.inject", "cred.env.machines", "cred.mobile.enabled",
  "advisor.learn.enabled", "advisor.learn.autoApply", "advisor.learn.recall.enabled", "advisor.learn.nudge.enabled",
  "advisor.learn.daily.enabled", "memory.store", "memory.sources", "memory.import.claude.enabled",
  "memorySync.repo", "memorySync.intervalMinutes",
  "idleCompact.mode", "idleCompact.afterMinutes", "swarm.compactionAgent",
  "plan.dependencies", "plan.recite", "plan.bar", "plan.closeCheck", "plan.checks",
  "voice.enabled", "voice.tts.model", "voice.tts.voice", "voice.tts.speed",
  "voice.call.enabled", "voice.call.model", "voice.call.mode", "voice.call.agent", "voice.call.butler.agent",
  "hostFlags.mode",
  "events.tools.enabled", "events.sources", "extras.astGrep.enabled",
  "shell.unbuffer", "shell.liveOutput.autoOpen", "shell.liveOutput.follow",
  "maintenance.stuck.mode", "maintenance.stuck.busyWarnMin", "maintenance.stuck.busyActMin", "maintenance.stuck.standalone",
  "workbench.enabled", "workbench.autonomy", "ui.forms", "notifications.quietAgents",
  "machines.confirmDestroy", "machines.door.enabled", "machines.server.url", "machines.providers", "machines.environments",
])

/** Retired or deprecated keys: still accepted so old files validate, but they do nothing (core/config.ts warns about them). */
export const RETIRED: ReadonlySet<string> = new Set([
  "cred.mobile.allowTyped", "advisor.hints.manyCallsThreshold", "modules.browser", "tour.model", "tour.demos.cred",
  "advisor.learn.nudge.hidden", "advisor.learn.recall.embeddings.dim", "plan.minSteps",
  "modules.hexTuning", "hexTuning",
  "cred.env.mirror", "machines.configFile",
])

/** Old names that repeat another key and still work (core/config.ts OLD_CONFIG_KEYS; test/retired-keys.test.ts keeps both equal): old key → the key to use. */
export const OLD_KEYS: Readonly<Record<string, string>> = {
  "voice.call.brain.enabled": "voice.call.mode",
  "voice.call.brain.model": "voice.call.butler.model",
  "extras.credentialUse.environment": "cred.kdbx",
}

/** Keys of the deprecated browser module and of the retired credential-use server: deprecated as a whole. */
export const isRetired = (path: string): boolean => RETIRED.has(path) || path.startsWith("browser.") || (path.startsWith("extras.credentialUse.") && !(path in OLD_KEYS))

/** What a module does when its key is not set (index.ts: `modules.x ?? default`). */
export const MODULE_DEFAULT_ON: ReadonlySet<string> = new Set(["redact", "cred", "extras", "swarm", "plan", "events", "advisor", "guard", "tempAccess", "endpoints", "agentRequest", "idleCompact", "ui", "machines"])

/** Model keys of the helper agents: pick from the models OpenCode lists, or type `providerID/modelID`, `tier:fast` or a comma-separated fallback list. */
export const CHAT_MODEL_KEYS: ReadonlySet<string> = new Set([
  "advisor.model", "advisor.librarian.model", "swarm.tiers.orchestrator", "swarm.tiers.fast", "swarm.tiers.specialist",
  "swarm.tiers.deep", "swarm.tiers.vision", "tour.model", "voice.call.butler.model",
])

/** Speech model keys: the picker lists what the `voice.models` RPC returns. */
export const VOICE_MODEL_KEYS: ReadonlySet<string> = new Set(["voice.tts.model"])

/** Text keys that hold a prompt or a paragraph: edited in a multi-line field. */
export const LONG_TEXT_KEYS: ReadonlySet<string> = new Set([
  "voice.call.prompt", "voice.call.instructions", "voice.tts.instructions", "advisor.system", "advisor.promptTemplate", "swarm.house",
])

/** Keys whose value is structured JSON (objects, or lists of objects): edited in a multi-line code field that checks the JSON. */
export const JSON_KEYS: ReadonlySet<string> = new Set([
  "agents", "swarm.agents", "guard.agents", "risk.classes", "grants.allow", "memory.sources", "voice.call.tools.custom", "voice.call.session",
  "advisor.related.groups", "advisor.related.extractors", "voice.tts.voices", "voice.tts.speeds",
])

/** Keys that are really a short list of choices: `extras.credentialUse.enabled` is true, false or "auto"; `voice.call.crossServer` means something else unset. */
export const UNION_CHOICES: Readonly<Record<string, readonly (boolean | string)[]>> = {
  "extras.credentialUse.enabled": ["auto", true, false],
  "voice.call.crossServer": [true, false],
}

/** The unit of a number key, from its name. Empty when the number is a plain count or a ratio. */
export function unitOf(path: string): string {
  const name = path.split(".").pop() ?? ""
  if (/(Minutes|Min)$/.test(name)) return "min"
  if (/(Seconds|Sec)$/.test(name)) return "s"
  if (/Ms$/.test(name)) return "ms"
  if (/Hours$/.test(name)) return "h"
  if (/Days$/.test(name)) return "days"
  if (/Chars$/.test(name)) return "chars"
  if (/Tokens$/.test(name)) return "tokens"
  if (/Pct$/.test(name)) return "%"
  return ""
}
