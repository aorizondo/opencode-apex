/**
 * Settings schema (core/settings-schema.ts): every zod key has a row, sensitivity comes from
 * SENSITIVE_CONFIG_PATHS, defaults and enums come from the zod schema, secrets are flagged.
 * Run: bun test/settings-schema.test.ts
 */
import { apexConfigSchema } from "../core/config.js"
import { settingEntry, settingsSchemaEntries, staleDescriptions, undescribedSettings } from "../core/settings-schema.js"

let passed = 0
let failed = 0
const check = (name: string, ok: boolean, detail: unknown = "") => {
  if (ok) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.log(`  ✗ ${name} ${detail === "" ? "" : JSON.stringify(detail)}`)
  }
}

/** Independent walk of the zod shape: an object with keys is walked, anything else is a leaf. */
function zodLeaves(schema: any, prefix: string[] = [], out: string[] = []): string[] {
  let node = schema
  while (node?._def && ["ZodDefault", "ZodOptional", "ZodNullable", "ZodEffects"].includes(node._def.typeName)) node = node._def.typeName === "ZodEffects" ? node._def.schema : node._def.innerType
  if (node?._def?.typeName === "ZodObject" && Object.keys(node.shape).length > 0) {
    for (const key of Object.keys(node.shape)) zodLeaves(node.shape[key], [...prefix, key], out)
  } else {
    out.push(prefix.join("."))
  }
  return out
}

console.log("schema coverage")
{
  const expected = zodLeaves(apexConfigSchema).sort()
  const actual = settingsSchemaEntries().map((entry) => entry.path).sort()
  check("every zod key has a settings row", JSON.stringify(expected) === JSON.stringify(actual), { missing: expected.filter((p) => !actual.includes(p)) })
  check("no row without a zod key", actual.every((p) => expected.includes(p)))
  check("every row has a description", undescribedSettings().length === 0, undescribedSettings())
  check("no description without a key", staleDescriptions().length === 0, staleDescriptions())
  check("paths are unique", new Set(actual).size === actual.length)
}

console.log("types, enums and defaults come from the zod schema")
{
  const defaults = apexConfigSchema.parse({})
  check("guard.mode is an enum", settingEntry("guard.mode")?.type === "enum")
  check("guard.mode enum values", JSON.stringify(settingEntry("guard.mode")?.values) === JSON.stringify(["enforce", "report"]))
  check("guard.mode default matches the schema", settingEntry("guard.mode")?.default === defaults.guard.mode)
  check("plan.minSteps default matches the schema", settingEntry("plan.minSteps")?.default === defaults.plan.minSteps)
  check("boolean rows are booleans", settingEntry("plan.closeCheck")?.type === "boolean")
  check("number rows carry their zod bounds when set", settingEntry("advisor.related.similarity")?.type === "number")
}

console.log("sensitivity is derived from SENSITIVE_CONFIG_PATHS")
{
  check("guard.mode sensitive (guard block)", settingEntry("guard.mode")?.sensitive === true)
  check("advisor.learn.autoApply sensitive (advisor block)", settingEntry("advisor.learn.autoApply")?.sensitive === true)
  check("grants.allow sensitive (grants block)", settingEntry("grants.allow")?.sensitive === true)
  check("redact.mode sensitive (redact block)", settingEntry("redact.mode")?.sensitive === true)
  check("modules.guard sensitive (module switch)", settingEntry("modules.guard")?.sensitive === true)
  check("swarm.autoAllow sensitive (part of a block)", settingEntry("swarm.autoAllow")?.sensitive === true)
  check("swarm.tiers.fast not sensitive", settingEntry("swarm.tiers.fast")?.sensitive === false)
  check("plan.minSteps not sensitive", settingEntry("plan.minSteps")?.sensitive === false)
  check("agents.* (record) not sensitive", settingEntry("agents")?.sensitive === false)
}

console.log("secrets and restart flags")
{
  check("redact.key is secret", settingEntry("redact.key")?.secret === true)
  check("cred.kdbx.password is secret", settingEntry("cred.kdbx.password")?.secret === true)
  check("browser.headers is secret", settingEntry("browser.headers")?.secret === true)
  check("guard.mode is not secret", settingEntry("guard.mode")?.secret === false)
  check("secretInput is not secret (name only matches the last segment)", settingEntry("extras.credentialUse.secretInput")?.secret === false)
  check("minContextTokens is not secret", settingEntry("idleCompact.minContextTokens")?.secret === false)
  const secrets = settingsSchemaEntries().filter((entry) => entry.secret).map((entry) => entry.path).sort()
  check("exactly the secret-valued keys", JSON.stringify(secrets) === JSON.stringify(["browser.headers", "cred.kdbx.password", "extras.astGrep.environment", "extras.credentialUse.environment", "extras.mcp", "redact.key"]), secrets)
  check("every secret key is sensitive", settingsSchemaEntries().filter((entry) => entry.secret).every((entry) => entry.sensitive), settingsSchemaEntries().filter((entry) => entry.secret && !entry.sensitive).map((e) => e.path))
  check("modules.plan applies on reload", settingEntry("modules.plan")?.requiresRestart === false && settingEntry("modules.redact")?.requiresRestart === true)
  check("plan.minSteps does not require restart", settingEntry("plan.minSteps")?.requiresRestart === false)
}

console.log("advisor.learn.autoApply: a preprocessed enum shows as an enum control")
{
  const entry = settingEntry("advisor.learn.autoApply")
  check("autoApply is an enum (ZodEffects is unwrapped)", entry?.type === "enum", entry?.type)
  check("autoApply values: off, quoted, wiki", JSON.stringify(entry?.values) === JSON.stringify(["off", "quoted", "wiki"]), entry?.values)
  check("autoApply default is quoted", entry?.default === "quoted", entry?.default)
  check("autoApply stays sensitive (global config only)", entry?.sensitive === true)
  check("autoApply has a description", (entry?.description ?? "") !== "")
  const parse = (value: unknown) => apexConfigSchema.parse({ advisor: { learn: { autoApply: value } } }).advisor.learn.autoApply
  check("old true keeps working: quoted", parse(true) === "quoted", parse(true))
  check("old false keeps working: off", parse(false) === "off", parse(false))
  check("wiki is accepted", parse("wiki") === "wiki")
  check("unset: quoted", apexConfigSchema.parse({}).advisor.learn.autoApply === "quoted")
  check("an unknown level is refused", !apexConfigSchema.safeParse({ advisor: { learn: { autoApply: "all" } } }).success)
}

console.log("workbench keys: inert defaults (WORKBENCH.md §3 Phase 0)")
{
  const d = apexConfigSchema.parse({})
  check("workbench is on (2.5.0-beta.1), supervised", d.workbench.enabled === true && d.workbench.autonomy === "supervised" && d.workbench.unattendedDailyCap === 3)
  check("voice is off, no models, no set audio format, streaming auto", d.voice.enabled === false && d.voice.stt.model === undefined && d.voice.tts.model === undefined && d.voice.tts.format === undefined && d.voice.tts.stream === "auto" && d.voice.maxSeconds === 60)
  check("stuck watcher unattended, gate open, standalone (2.5.0-beta.1), thresholds set", d.maintenance.stuck.mode === "unattended" && d.maintenance.stuck.gate === "open" && d.maintenance.stuck.standalone === true && d.maintenance.stuck.busyActMin === 20 && d.maintenance.stuck.maxActionsPerHour === 2)
  check("recall holdout 0 and embeddings off", d.advisor.learn.recall.holdoutPct === 0 && d.advisor.learn.recall.embeddings.mode === "off")
  check("embedding model and dimensions", d.advisor.learn.recall.embeddings.model === "multilingual-e5-small" && d.advisor.learn.recall.embeddings.dim === 384)
  check("quiet agents default", JSON.stringify(d.notifications.quietAgents) === "[]")
  check("usage store path auto, rollup 10 min", d.usage.dbPath === "auto" && d.usage.rollupMinutes === 10)
  check("unattended-capable keys are sensitive", ["maintenance.stuck.mode", "workbench.autonomy", "voice.stt.model"].every((p) => settingEntry(p)?.sensitive === true))
  check("maintenance and voice apply on reload", settingEntry("maintenance.stuck.mode")?.requiresRestart === false && settingEntry("voice.enabled")?.requiresRestart === false)
  check("holdoutPct is a number 0 to 100", settingEntry("advisor.learn.recall.holdoutPct")?.type === "number" && settingEntry("advisor.learn.recall.holdoutPct")?.max === 100)
  check("dictation model and prompt are settings and global-only (the audio leaves the machine)", settingEntry("voice.stt.model")?.sensitive === true && settingEntry("voice.stt.prompt")?.sensitive === true && settingEntry("voice.stt.lang")?.sensitive === false)
}

console.log("voice keys (2.4.27): a model OpenCode lists, no engine of apex's own")
{
  check("voice.tts.format enum: wav, mp3, opus, pcm", JSON.stringify(settingEntry("voice.tts.format")?.values) === JSON.stringify(["wav", "mp3", "opus", "pcm"]))
  check("voice.tts.stream enum: auto, on, off", JSON.stringify(settingEntry("voice.tts.stream")?.values) === JSON.stringify(["auto", "on", "off"]))
  check("voice.tts.voices is a record", settingEntry("voice.tts.voices")?.type === "record")
  check("voice.tts.model, speed and instructions are settings", ["voice.tts.model", "voice.tts.speed", "voice.tts.instructions", "voice.tts.linked"].every((p) => settingEntry(p) !== undefined))
  check("the retired keys are not settings", ["voice.stt.engine", "voice.stt.credential", "voice.tts.engine", "voice.tts.credential", "voice.tts.fallback", "voice.tts.rate", "voice.tts.spanglish", "voice.tts.respell", "voice.tts.openai.url", "voice.tts.piper.command"].every((p) => settingEntry(p) === undefined))
  check("voice.tts.model is global-only (the text leaves the machine)", settingEntry("voice.tts.model")?.sensitive === true)
  check("voice.tts.speed is a number above 0", settingEntry("voice.tts.speed")?.type === "number" && apexConfigSchema.safeParse({ voice: { tts: { speed: 0 } } }).success === false && apexConfigSchema.safeParse({ voice: { tts: { speed: 1.2 } } }).success === true)
  check("model, voice and instructions are accepted as strings", apexConfigSchema.safeParse({ voice: { stt: { model: "groq/whisper-large-v3-turbo", prompt: "apex" }, tts: { model: "openai/gpt-4o-mini-tts", voice: "alloy", instructions: "calm" } } }).success === true)
  check("an old config with every retired key still validates", apexConfigSchema.safeParse({ voice: { stt: { engine: "deepgram", credential: "dg" }, tts: { engine: "piper", fallback: ["system"], openai: { url: "http://x" }, piper: {}, rate: 1, spanglish: "respell", respell: { a: "b" }, credential: "dg" } } }).success === true)
}

console.log(`\n${passed} ✓ · ${failed} ✗`)
if (failed > 0) process.exit(1)
