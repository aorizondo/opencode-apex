/** The language of the person on the server (core/language.ts, core/speaking.ts): who decides it, that it is remembered, and that a model's text stays English. */
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect } from "effect"

const dir = mkdtempSync(join(tmpdir(), "apex-language-"))
process.env.XDG_STATE_HOME = dir

const { commandText, languageFile, languageOf, parseLanguageReport, registerLanguage, reportLanguage, resetLanguage, speaking } = await import("../core/language")
const { phrase, speakIn, spoken } = await import("../core/speaking")
const { APEX_RPC_DEFINITION, registerCentralRpc } = await import("../core/rpc")
const { LANGUAGE_RPC_DEFINITION } = await import("../rpc-ui")
const { localeOf, formatNumber, pinLocale } = await import("../gui/i18n")
const { apexConfigSchema, isSensitiveConfigPath } = await import("../core/config")

let failed = 0
const check = (name: string, ok: boolean, detail?: unknown) => {
  if (ok) console.log(`  ✓ ${name}`)
  else {
    failed++
    console.log(`  ✗ ${name} ${detail === undefined ? "" : JSON.stringify(detail)}`)
  }
}
const report = (instance: string, locale: string, activeAt: number, sessionID?: string, now?: number) => reportLanguage({ client: "desktop", instance, locale, activeAt, ...(sessionID ? { sessionID } : {}) }, now)

console.log("## which language")
const ctx = {}
check("English when no window ever said anything", languageOf(ctx) === "en")
report("a", "es-ES", 100, "ses_a", 1000)
check("the window's language", languageOf(ctx) === "es" && languageOf(ctx, "ses_other") === "es")
check("every other language is English", (report("fr", "fr", 200, "ses_f", 1100), languageOf(ctx, "ses_f") === "en"))
check("each session keeps the language of the window that shows it", languageOf(ctx, "ses_a") === "es" && languageOf(ctx, "ses_f") === "en")
check("without a session, the window used last", languageOf(ctx) === "en")
report("a", "es-ES", 100, "ses_a", 1200)
check("a repeated report of a window nobody touched changes nothing", languageOf(ctx) === "en")
report("a", "es-ES", 150, "ses_a", 1300)
check("the person comes back to the Spanish window", languageOf(ctx) === "es")
report("fr", "fr", 5, "ses_a", 1400)
check("a client clock behind ours: only the same window's earlier time counts", languageOf(ctx) === "es")
report("fr", "fr", 9_999_999_999_999, "ses_a", 1500)
check("two windows on one session: the one used last", languageOf(ctx, "ses_a") === "en")

console.log("## remembered")
report("a", "es", 160, "ses_a", 1600)
check("written down", JSON.parse(readFileSync(languageFile(), "utf8")).locale === "es")
resetLanguage()
check("read again after a restart", languageOf(ctx) === "es")

console.log("## command descriptions follow")
{
  resetLanguage()
  report("a", "es", 1, undefined, 1)
  let reloads = 0
  const live = { command: { reload: () => Effect.sync(() => void reloads++) } }
  const closed = Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        yield* registerLanguage(live as never, undefined)
        check("Spanish", commandText(live, "apex-flags").startsWith("Muestra"), commandText(live, "apex-flags"))
        report("b", "en", 2, undefined, 2)
        yield* Effect.sleep(10)
        check("a change reloads the commands once, in the new language", reloads === 1 && commandText(live, "apex-flags").startsWith("Show"))
        report("b", "en-GB", 3, undefined, 3)
        yield* Effect.sleep(10)
        check("the same language does not reload", reloads === 1)
      }),
    ),
  )
  await closed
  report("a", "es", 4, undefined, 4)
  await new Promise((done) => setTimeout(done, 10))
  check("a closed plugin is not called", reloads === 1)
  await Effect.runPromise(Effect.scoped(registerLanguage({ command: {} } as never, undefined)))
  check("a host without command.reload loads all the same", true)
}

console.log("## fixed in the config")
{
  const fixed = { command: { reload: () => Effect.void } }
  await Effect.runPromise(Effect.scoped(registerLanguage(fixed as never, "en")))
  check("it wins over every window, for that instance only", languageOf(fixed) === "en" && languageOf(ctx) === "es")
  check("not set by default", apexConfigSchema.parse({}).language === undefined && !("language" in apexConfigSchema.parse({})))
  check("en and es only", apexConfigSchema.safeParse({ language: "es" }).success && !apexConfigSchema.safeParse({ language: "fr" }).success)
  check("a repository cannot set it", isSensitiveConfigPath("language"))
}

console.log("## the RPC")
{
  let handlers: Record<string, (input: unknown) => Effect.Effect<unknown>> = {}
  const host = { rpc: { register: (_d: unknown, h: typeof handlers) => Effect.sync(() => ((handlers = h), { events: { emit: () => Effect.void } })) } }
  await Effect.runPromise(Effect.scoped(registerCentralRpc(host as never, { version: "0", modules: {}, events: null })))
  const call = (input: unknown) => Effect.runPromise(handlers["ui.language"]!(input)) as Promise<Record<string, unknown>>
  check("it is in the namespace that is always there, with the schema the terminal uses", APEX_RPC_DEFINITION.methods["ui.language"].input === LANGUAGE_RPC_DEFINITION.methods["ui.language"].input && LANGUAGE_RPC_DEFINITION.id === "apex")
  check("a report is taken", (await call({ client: "tui", instance: "t1", locale: "es_ES.UTF-8", activeAt: 10, sessionID: "ses_t" })).status === "ok" && languageOf(ctx, "ses_t") === "es")
  check("a wrong one is refused without repeating it", (await call({ client: "tui", instance: "t1", locale: "<script>", activeAt: 10 })).error === "invalid locale")
  await Effect.runPromise(Effect.scoped(registerLanguage(host as never, "es")))
  check("the fixed language goes back to the window", (await call({ client: "tui", instance: "t1", locale: "C", activeAt: 11 })).language === "es")
  for (const bad of [null, [], {}, { client: "x", instance: "a", locale: "es", activeAt: 1 }, { client: "tui", instance: "a b", locale: "es", activeAt: 1 }, { client: "tui", instance: "a", locale: "es", activeAt: -1 }, { client: "tui", instance: "a", locale: "es", activeAt: 1, sessionID: "a b" }]) {
    check(`refused: ${JSON.stringify(bad)}`, "error" in parseLanguageReport(bad))
  }
}

console.log("## a window with a fixed language")
{
  pinLocale("es")
  check("its screens use it, numbers too", localeOf("en-US") === "es" && formatNumber("en-US", 1.5) === "1,5")
  pinLocale(undefined)
  check("and stop when it is removed", localeOf("en-US") === "en")
}

console.log("## what is written")
report("w", "es", 20, "ses_w", 20)
check("inside a command, the language of its session", speaking(ctx, "ses_w", spoken) === "es")
check("it follows awaits and timers", (await speaking(ctx, "ses_w", async () => (await new Promise((done) => setTimeout(done, 1)), spoken()))) === "es")
check("outside, English: tools, timers and logs", spoken() === "en")
{
  const { renderPlan, renderPlanForModel } = await import("../core/plan-text")
  const { settlementModelText, settlementText } = await import("../core/ui-forms")
  const { tourConfigNotice } = await import("../core/tour-config-form")
  const { clashNotice, breakerNotice } = await import("../core/advisor-forms")
  const plan = { goal: "G", version: 1, active: true, steps: [{ id: 1, title: "A", status: "pending" }, { id: 2, title: "B", status: "pending", dependsOn: [1] }] } as never
  const both = speakIn("es", () => ({
    plan: [renderPlan(plan), renderPlanForModel(plan)],
    form: [settlementText({ kind: "cancelled" }), settlementModelText({ kind: "cancelled" })],
    tour: tourConfigNotice({ modules: ["plan"], decisive: true }, ["plan", "guard"]),
    clash: clashNotice("wait", "a.ts"),
    breaker: breakerNotice("off", "10:00"),
  }))
  check("a plan: Spanish for the person, English for the model", both.plan[0]!.includes("Objetivo") && both.plan[1] === renderPlan(plan) && both.plan[1]!.includes("Goal"))
  check("a form result: the same", both.form[0]!.includes("sin contestar") && both.form[1]!.includes("not answered"))
  check("the notices of forms: the same", both.tour.person.includes("Elección") && both.tour.model.includes("Person chose") && both.clash.person.includes("No se escribe") && both.clash.model.includes("Person chose") && both.breaker.person.includes("apagado") && both.breaker.model.includes("turned the advisor off"))
}
{
  const table = { "a {x} b": "«{x}» listo", "done": "hecho", "failed: {e}": "falló: {e}", "x (max {n})": "x (máximo {n})" }
  const es = (text: string) => speakIn("es", () => phrase(table, text))
  check("a stored phrase is translated when read", es("done") === "hecho" && es("a 3 b") === "«3» listo" && es("x (max 4)") === "x (máximo 4)")
  check("also inside another and in a list", es("failed: done") === "falló: hecho" && es("done · a 1 b; done") === "hecho · «1» listo; hecho")
  check("an unknown one is shown as it is", es("something else") === "something else" && phrase(table, "done") === "done")
}

resetLanguage()
rmSync(dir, { recursive: true, force: true })
console.log(failed ? `\n${failed} failed` : "\nall ok")
if (failed) process.exit(1)
