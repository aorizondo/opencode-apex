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
  while (node?._def && ["ZodDefault", "ZodOptional", "ZodNullable"].includes(node._def.typeName)) node = node._def.innerType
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
  check("modules.plan requires restart", settingEntry("modules.plan")?.requiresRestart === true)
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
  check("workbench is off, supervised", d.workbench.enabled === false && d.workbench.autonomy === "supervised" && d.workbench.unattendedDailyCap === 3)
  check("voice is off, no engine, system voice", d.voice.enabled === false && d.voice.stt.engine === "none" && d.voice.tts.engine === "system" && d.voice.maxSeconds === 60)
  check("read-aloud rate 0.85 by default, bounded 0.5 to 2", d.voice.tts.rate === 0.85 && apexConfigSchema.safeParse({ voice: { tts: { rate: 0.4 } } }).success === false && apexConfigSchema.safeParse({ voice: { tts: { rate: 2.5 } } }).success === false)
  check("stuck detection in shadow mode, thresholds set", d.maintenance.stuck.mode === "shadow" && d.maintenance.stuck.busyActMin === 20 && d.maintenance.stuck.maxActionsPerHour === 2)
  check("recall holdout 0 and embeddings off", d.advisor.learn.recall.holdoutPct === 0 && d.advisor.learn.recall.embeddings.mode === "off")
  check("embedding model and dimensions", d.advisor.learn.recall.embeddings.model === "multilingual-e5-small" && d.advisor.learn.recall.embeddings.dim === 384)
  check("quiet agents default", JSON.stringify(d.notifications.quietAgents) === JSON.stringify(["apex-advisor", "apex-librarian"]))
  check("usage store path auto, rollup 10 min", d.usage.dbPath === "auto" && d.usage.rollupMinutes === 10)
  check("unattended-capable keys are sensitive", ["maintenance.stuck.mode", "workbench.autonomy", "voice.stt.engine"].every((p) => settingEntry(p)?.sensitive === true))
  check("credential names are not secret", settingEntry("voice.stt.credential")?.secret === false)
  check("maintenance and voice need a restart", settingEntry("maintenance.stuck.mode")?.requiresRestart === true && settingEntry("voice.enabled")?.requiresRestart === true)
  check("holdoutPct is a number 0 to 100", settingEntry("advisor.learn.recall.holdoutPct")?.type === "number" && settingEntry("advisor.learn.recall.holdoutPct")?.max === 100)
  check("voice.stt.engine enum", JSON.stringify(settingEntry("voice.stt.engine")?.values) === JSON.stringify(["none", "local-whisper", "deepgram", "openai-realtime"]))
}

console.log("read-aloud keys (2.4): the speech model of OpenCode, system fallback")
{
  check("voice.tts.engine enum: system, none, model, openai, piper", JSON.stringify(settingEntry("voice.tts.engine")?.values) === JSON.stringify(["system", "none", "model", "openai", "piper"]))
  check("voice.tts.openai.url and credential are settings and global-only; the model is not sensitive", settingEntry("voice.tts.openai.url")?.sensitive === true && settingEntry("voice.tts.openai.credential")?.sensitive === true && settingEntry("voice.tts.openai.model")?.sensitive === false)
  check("voice.tts.voices is a record; openai.model defaults to tts-1", settingEntry("voice.tts.voices")?.type === "record" && apexConfigSchema.parse({}).voice.tts.openai.model === "tts-1")
  check("voice.tts.model, speed and instructions are settings; the retired credential is not", ["voice.tts.model", "voice.tts.speed", "voice.tts.instructions"].every((p) => settingEntry(p) !== undefined) && settingEntry("voice.tts.credential") === undefined)
  check("voice.tts.engine and voice.tts.model are global-only (the text leaves the machine)", settingEntry("voice.tts.engine")?.sensitive === true && settingEntry("voice.tts.model")?.sensitive === true)
  check("voice.tts.speed is a number above 0", settingEntry("voice.tts.speed")?.type === "number" && apexConfigSchema.safeParse({ voice: { tts: { speed: 0 } } }).success === false && apexConfigSchema.safeParse({ voice: { tts: { speed: 1.2 } } }).success === true)
  check("model, voice and instructions are accepted as strings", apexConfigSchema.safeParse({ voice: { tts: { engine: "model", model: "google/gemini-3.8-flash-lite-tts", voice: "Kore", instructions: "calm" } } }).success === true)
  check("retired deepgram engine and credential still validate, read as system", (() => {
    const old = apexConfigSchema.safeParse({ voice: { tts: { engine: "deepgram", credential: "dg-cred" } } })
    return old.success === true && old.data.voice.tts.engine === "system"
  })())
  check("an unknown engine is refused", !apexConfigSchema.safeParse({ voice: { tts: { engine: "xai" } } }).success)
}

console.log(`\n${passed} ✓ · ${failed} ✗`)
if (failed > 0) process.exit(1)
