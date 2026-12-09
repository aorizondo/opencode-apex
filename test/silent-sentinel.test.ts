/**
 * Texto invisible en los turnos silenciosos del puente acp (core/silent-sentinel.ts, core/shadow.ts
 * forSentinel): filtro de flujo y de doGenerate, variantes de las notas, selección por sesión, celda de
 * proceso, siembra desde la configuración y filtro solo en turnos de notas de apex.
 * Ejecutar: bun test/silent-sentinel.test.ts
 */
import { Effect } from "effect"

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")

const S = await import(`${APEX}/core/silent-sentinel.ts`)
const SH = await import(`${APEX}/core/shadow.ts`)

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

const ZW = "​"

/** Un flujo de partes a partir de una lista. */
function streamOf(parts: any[]): ReadableStream<any> {
  return new ReadableStream({
    start(controller) {
      for (const part of parts) controller.enqueue(part)
      controller.close()
    },
  })
}

async function collect(stream: ReadableStream<any>): Promise<any[]> {
  const out: any[] = []
  const reader = stream.getReader()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    out.push(value)
  }
  return out
}

/** Prompt cuyo último mensaje del usuario es una nota de apex. */
const apexPrompt = [{ role: "user", content: [{ type: "text", text: `[apex · hint] algo\n${SH.SHADOW_SUFFIX}` }] }]
/** Prompt de un turno de la persona. */
const personPrompt = [{ role: "user", content: [{ type: "text", text: "hola" }] }]

/** Modelo de prueba con un bloque solo invisible en el flujo y en la respuesta completa. */
function blankModel() {
  return {
    specificationVersion: "v3",
    provider: "acp",
    modelId: "haiku",
    supportedUrls: { "image/*": [/x/] },
    doStream: async (_options: unknown) => ({
      stream: streamOf([{ type: "text-start", id: "A" }, { type: "text-delta", id: "A", delta: ZW }, { type: "text-end", id: "A" }, { type: "finish" }]),
    }),
    doGenerate: async (_options: unknown) => ({ content: [{ type: "text", text: ZW }, { type: "text", text: "fin" }], finishReason: "stop" }),
  }
}

console.log("\n## Texto invisible (isBlankText)")
check("vacío y espacios: invisible", S.isBlankText("") && S.isBlankText(" \n\t"))
check("solo ancho cero y BOM: invisible", S.isBlankText(ZW) && S.isBlankText(`${ZW}‌‍⁠﻿`))
check("texto con contenido: visible", !S.isBlankText("a") && !S.isBlankText(`${ZW}a`) && !S.isBlankText(`a${ZW}`))

console.log("\n## Filtro de flujo (dropBlankTextStream)")
{
  let dropped = 0
  const parts = [
    { type: "stream-start", warnings: [] },
    { type: "text-start", id: "A" },
    { type: "text-delta", id: "A", delta: ZW },
    { type: "text-end", id: "A" },
    { type: "text-start", id: "B" },
    { type: "text-delta", id: "B", delta: "hola" },
    { type: "text-end", id: "B" },
    { type: "text-start", id: "C" },
    { type: "text-delta", id: "C", delta: ZW },
    { type: "text-delta", id: "C", delta: ` hola${ZW}mundo` },
    { type: "text-end", id: "C" },
    { type: "reasoning-start", id: "R" },
    { type: "reasoning-delta", id: "R", delta: "pienso" },
    { type: "reasoning-end", id: "R" },
    { type: "tool-call", toolCallId: "t1", toolName: "shell", input: "{}" },
    { type: "text-start", id: "D" },
    { type: "text-end", id: "D" },
    { type: "finish", usage: {}, finishReason: { unified: "stop" } },
  ]
  const out = await collect(S.dropBlankTextStream(streamOf(parts), () => dropped++))
  const types = out.map((p) => (p.id ? `${p.type}:${p.id}` : p.type))
  check(
    "bloque solo invisible (A) y bloque vacío (D) se quitan enteros",
    !types.some((t) => t.endsWith(":A") || t.endsWith(":D")),
    types,
  )
  const b = out.filter((p) => p.id === "B")
  check("bloque con texto normal (B) sale intacto", b.map((p) => p.type).join() === "text-start,text-delta,text-end" && b[1].delta === "hola", types)
  const c = out.filter((p) => p.id === "C")
  check(
    "bloque con invisible al inicio y contenido después (C): sale entero, con su ZW en medio intacto",
    c.map((p) => p.type).join() === "text-start,text-delta,text-delta,text-end" && c.map((p) => p.delta ?? "").join("") === `${ZW} hola${ZW}mundo`,
    c,
  )
  check("razonamiento, herramienta y fin pasan sin cambios", types.includes("reasoning-delta:R") && types.includes("tool-call") && types.at(-1) === "finish")
  check("se cuentan los bloques quitados (A y D)", dropped === 2, dropped)
}

console.log("\n## Filtro de respuesta completa (dropBlankContent)")
{
  const { kept, dropped } = S.dropBlankContent([{ type: "text", text: ZW }, { type: "reasoning", text: "x" }, { type: "text", text: "hola" }, { type: "text", text: " " }])
  check("doGenerate: quita solo los textos invisibles", kept.length === 2 && kept[0].type === "reasoning" && kept[1].text === "hola" && dropped === 2, { kept, dropped })
}

console.log("\n## Turno de nota de apex o de la persona (isApexNotePrompt)")
{
  check("última nota de apex ([apex o «Silent note»): sí", S.isApexNotePrompt(apexPrompt))
  check("turno de la persona: no", !S.isApexNotePrompt(personPrompt))
  check("«Silent note» en un texto de usuario: sí", S.isApexNotePrompt([{ role: "user", content: "x\nSilent note: ok" }]))
  check("sin prompt: no", !S.isApexNotePrompt(undefined))
  check("manda el último mensaje del usuario (una nota antes no cuenta)", !S.isApexNotePrompt([...apexPrompt, personPrompt[0]]))
}

console.log("\n## Envoltorio del modelo (withBlankTextFilter): objeto plano, quita solo en notas de apex")
{
  const wrapped = S.withBlankTextFilter(blankModel(), () => undefined, () => undefined)
  check(
    "el envoltorio conserva specificationVersion, provider, modelId y supportedUrls",
    wrapped.specificationVersion === "v3" && wrapped.provider === "acp" && wrapped.modelId === "haiku" && wrapped.supportedUrls["image/*"] !== undefined,
    wrapped,
  )
  check("es un objeto plano (sin Object.create)", Object.getPrototypeOf(wrapped) === Object.prototype)

  let dropped = 0
  let kept = 0
  const filtered = S.withBlankTextFilter(blankModel(), (n: number) => (dropped += n), () => (kept += 1))
  const apexStream = await collect((await filtered.doStream({ prompt: apexPrompt })).stream)
  check("doStream en nota de apex: el bloque invisible no llega", apexStream.map((p: any) => p.type).join() === "finish" && dropped === 1, apexStream)
  const apexGen = await filtered.doGenerate({ prompt: apexPrompt })
  check("doGenerate en nota de apex: sin el texto invisible, con el resto", apexGen.content.length === 1 && apexGen.content[0].text === "fin", apexGen.content)

  const personStream = await collect((await filtered.doStream({ prompt: personPrompt })).stream)
  check(
    "doStream en turno de la persona: el bloque invisible sale y se avisa",
    personStream.map((p: any) => p.type).join() === "text-start,text-delta,text-end,finish" && kept === 1 && dropped === 2,
    { personStream, kept, dropped },
  )
  const personGen = await filtered.doGenerate({ prompt: personPrompt })
  check("doGenerate en turno de la persona: nada se quita", personGen.content.length === 2 && kept === 2 && dropped === 2, personGen.content)

  const withDefaultWarn = S.withBlankTextFilter(blankModel(), () => undefined)
  check("sin onKeep: el turno de la persona no lanza", (await withDefaultWarn.doGenerate({ prompt: personPrompt })).content.length === 2)
}

console.log("\n## Modelo de lenguaje del puente (filteredLanguageFor)")
{
  S.resetSilentSentinel()
  class BridgeLike {
    readonly modelId = "haiku"
    async doStream(_options: unknown) {
      return { stream: streamOf([{ type: "text-start", id: "A" }, { type: "text-delta", id: "A", delta: ZW }, { type: "text-end", id: "A" }, { type: "finish" }]) }
    }
    async doGenerate(_options: unknown) {
      return { content: [{ type: "text", text: ZW }], finishReason: "stop" }
    }
  }
  const sdk = { languageModel: (id: string) => (id === "haiku" ? new BridgeLike() : undefined) }
  let drops = 0
  S.markBridgeProvider("acp")
  const fromSdk = S.filteredLanguageFor({ model: { id: "haiku", providerID: "acp" }, sdk }, (n: number) => (drops += n))
  check("sin language del hook: se crea con sdk.languageModel y se envuelve", fromSdk !== undefined && fromSdk.modelId === "haiku")
  const streamed = await collect((await fromSdk.doStream({ prompt: apexPrompt })).stream)
  check("el modelo envuelto quita el bloque invisible en nota de apex", streamed.map((p: any) => p.type).join() === "finish" && drops === 1, streamed)
  const given = new BridgeLike()
  const fromHook = S.filteredLanguageFor({ model: { id: "haiku", providerID: "acp" }, sdk, language: given }, () => undefined)
  check("con language del hook: se envuelve ese", fromHook !== undefined && fromHook.modelId === "haiku" && fromHook !== given)
  check("proveedor que no es del puente: no se toca", S.filteredLanguageFor({ model: { id: "haiku", providerID: "anthropic" }, sdk }, () => undefined) === undefined)
  S.resetSilentSentinel()
}

{
  S.resetSilentSentinel()
  S.markBridgeProvider("acp")
  const asked: string[] = []
  class BridgeLikeForId {
    readonly modelId = "haiku"
    async doStream(_options: unknown) {
      return { stream: streamOf([{ type: "finish" }]) }
    }
  }
  const sdk = { languageModel: (id: string) => (asked.push(id), new BridgeLikeForId()) }
  S.filteredLanguageFor({ model: { id: "haiku-alias", modelID: "haiku", providerID: "acp" }, sdk }, () => undefined)
  check("fallback: pide el id de la API (modelID), no el alias", asked.join() === "haiku", asked)
  S.filteredLanguageFor({ model: { id: "haiku", providerID: "acp" }, sdk }, () => undefined)
  check("sin modelID: usa id", asked.at(-1) === "haiku", asked)
  S.resetSilentSentinel()
}

console.log("\n## Regla del sistema en el puente (SHADOW_RULE)")
{
  const rule = SH.SHADOW_RULE
  const inSentinel = SH.forSentinel(rule)
  check("la regla general cambia su «end turn, no text» por la variante con U+200B", inSentinel !== rule && inSentinel.includes(ZW) && !inSentinel.includes("no text"), inSentinel.slice(-160))
  check("la regla de centinela lleva la red de seguridad", inSentinel.includes(SH.SENTINEL_GUARD), inSentinel.slice(-200))
  check("la regla sin frase de silencio no cambia", SH.forSentinel("# Tone\nBe brief.") === "# Tone\nBe brief.")
}

console.log("\n## Variantes de las notas (forSentinel)")
{
  const plain = SH.shadow("[apex · hint] algo")
  const wake = SH.toWake("[apex · memoria] volcado")
  check("forSentinel: la nota general pide U+200B, no «no text»", SH.forSentinel(plain).endsWith(SH.SHADOW_SUFFIX_SENTINEL) && !SH.forSentinel(plain).includes("no text"))
  check("forSentinel: la nota de despertar pide U+200B", SH.forSentinel(wake).endsWith(SH.WAKE_SUFFIX_SENTINEL))
  check("las notas de centinela llevan la red de seguridad", SH.SHADOW_SUFFIX_SENTINEL.includes(SH.SENTINEL_GUARD) && SH.WAKE_SUFFIX_SENTINEL.includes(SH.SENTINEL_GUARD))
  check("forSentinel: la frase «end turn, no text» de un plan también cambia", !SH.forSentinel("x → end turn, no text; else say why").includes("no text") && SH.forSentinel("x → end turn, no text").includes(ZW))
  check("forSentinel: idempotente", SH.forSentinel(SH.forSentinel(plain)) === SH.forSentinel(plain))
  check("forSentinel: un texto sin nota no cambia", SH.forSentinel("hola") === "hola")
  check("las variantes llevan el carácter U+200B real", SH.SHADOW_SUFFIX_SENTINEL.includes(ZW) && SH.WAKE_SUFFIX_SENTINEL.includes(ZW))
  check("shadow() del texto de la variante no lo duplica", SH.shadow(SH.forSentinel(plain)) === SH.forSentinel(plain))
}

console.log("\n## Selección por sesión (noteFor)")
{
  S.resetSilentSentinel()
  const text = SH.shadow("[apex · hint] algo")
  S.noteSessionModel("ses_normal", "anthropic")
  check("sesión de otro proveedor: texto normal", (await S.noteFor(undefined, "ses_normal", text)) === text)
  S.markBridgeProvider("acp")
  S.noteSessionModel("ses_bridge", "acp")
  check("sesión del puente: variante con U+200B", (await S.noteFor(undefined, "ses_bridge", text)).endsWith(SH.SHADOW_SUFFIX_SENTINEL))
  S.noteSessionModel("ses_bridge", "anthropic")
  check("la sesión cambia de proveedor: vuelve a la normal", (await S.noteFor(undefined, "ses_bridge", text)) === text)
  check("paquete del puente: acpbridge sí; otros, no", S.isBridgePackage("aisdk:file:///tmp/x/acpbridge/dist/index.js") && !S.isBridgePackage("aisdk:@ai-sdk/openai") && !S.isBridgePackage(undefined))
  S.resetSilentSentinel()
}

console.log("\n## Sesión sin anotar: su modelo se consulta a OpenCode (noteFor con ctx)")
{
  S.resetSilentSentinel()
  S.markBridgeProvider("acp")
  const text = SH.shadow("[apex · hint] algo")
  const ctxFor = (providerID: string | undefined): any => ({
    session: { get: () => Effect.succeed(providerID === undefined ? {} : { model: { id: "haiku", providerID } }) },
  })
  check("sin anotar, modelo del puente: variante U+200B", (await S.noteFor(ctxFor("acp"), "ses_unknown_bridge", text)).endsWith(SH.SHADOW_SUFFIX_SENTINEL))
  check("sin anotar, otro proveedor: texto normal", (await S.noteFor(ctxFor("anthropic"), "ses_unknown_other", text)) === text)
  check("sin modelo en la sesión: texto normal", (await S.noteFor(ctxFor(undefined), "ses_nomodel", text)) === text)
  check("ctx que falla: texto normal, sin lanzar", (await S.noteFor({ session: { get: () => Effect.fail(new Error("x")) } } as any, "ses_fail", text)) === text)
  check("sin ctx: texto normal", (await S.noteFor(undefined, "ses_noctx", text)) === text)
  S.resetSilentSentinel()
}

console.log("\n## Celda de proceso (sobrevive a una segunda carga del módulo)")
{
  S.resetSilentSentinel()
  S.markBridgeProvider("acp")
  const reloaded = await import(`${APEX}/core/silent-sentinel.ts?reload=1`)
  check("segunda instancia del módulo (distinta del original)", reloaded !== S)
  check("la segunda carga ve los proveedores del puente", reloaded.bridgeProviderIDs().includes("acp"), reloaded.bridgeProviderIDs())
  reloaded.noteSessionModel("ses_reload", "acp")
  check("…y las sesiones anotadas", (await S.noteFor(undefined, "ses_reload", SH.shadow("[apex · hint] x"))).endsWith(SH.SHADOW_SUFFIX_SENTINEL))
  S.resetSilentSentinel()
}

console.log("\n## Siembra desde la configuración (bridgeProviderIDsIn)")
{
  S.resetSilentSentinel()
  const ids = S.bridgeProviderIDsIn([
    { provider: { id: "acp", package: "aisdk:file:///tmp/apex-f0/iso/acpbridge/dist/index.js" } },
    { provider: { id: "anthropic", package: "@ai-sdk/anthropic" } },
    { provider: { id: "other", package: undefined } },
  ])
  check("siembra solo los proveedores cuyo paquete es acpbridge", ids.join() === "acp", ids)
  for (const id of ids) S.markBridgeProvider(id)
  check("sembrado el proveedor, sus sesiones sin anotar reciben la variante", (await S.noteFor({ session: { get: () => Effect.succeed({ model: { providerID: "acp" } }) } } as any, "ses_seeded", SH.shadow("[apex · hint] x"))).endsWith(SH.SHADOW_SUFFIX_SENTINEL))
  S.resetSilentSentinel()
}

console.log(`\n${passed} ✓ · ${failed} ✗`)
if (failed > 0) process.exit(1)
