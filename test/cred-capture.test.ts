/**
 * Captura sin interfaz (B2): `nombre=[secret:valor]` en el hook `prompt`. Escapes, origen de apex,
 * solo entradas nuevas, malformados que rechazan, metadatos escrubados, fallo del almacén.
 * Ejecutar: bun test/cred-capture.test.ts
 */

import { Effect } from "effect"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const { parseSecretCaptures, captureFromPrompt, isApexOriginPrompt, registerCredCapture, CaptureError, scrubStrings } = await import(`${APEX}/core/cred-capture.ts`)
const { CredFile } = await import(`${APEX}/core/cred-store.ts`)
const { createCredStore } = await import(`${APEX}/core/cred.ts`)
const { createRedactEngine } = await import(`${APEX}/core/redact.ts`)
const KEY = Buffer.alloc(32, 9)

let passed = 0
let failed = 0
const check = (name: string, ok: boolean, detail: unknown = "") => {
  if (ok) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.log(`  ✗ ${name}${detail === "" ? "" : ` — ${JSON.stringify(detail)}`}`)
  }
}

const throws = async (fn: () => unknown | Promise<unknown>): Promise<string | null> => {
  try {
    await fn()
    return null
  } catch (error) {
    return (error as Error).message
  }
}

const dir = mkdtempSync(join(tmpdir(), "apex-capture-"))
const PASS = "capture-pass"
const path = join(dir, "capture.kdbx")
const file = new CredFile({ path, password: PASS, createIfMissing: true, group: "credential-use", watch: false })
const store = createCredStore({ key: Buffer.alloc(32, 3), minLength: 6 })
const deps = { store, file, minLength: 6 }
const namesIn = async () => file.read((kdbx: any) => kdbx.entries().map((e: any) => e.name).sort()).catch(() => [] as string[])

try {
  console.log("\n1. Análisis: nombre, valor, escapes")
  {
    const [one] = parseSecretCaptures("github=[secret:ghp_abc123]")
    check("nombre y valor", one?.name === "github" && one?.value === "ghp_abc123", one)
    const [esc] = parseSecretCaptures("db=[secret:ab\\]cd\\\\ef]")
    check("escape \\] → ]", esc?.value.includes("ab]cd"), esc?.value)
    check("escape \\\\ → \\", esc?.value === "ab]cd\\ef", esc?.value)
    const text = "hola db=[secret:a\\]b] y luego"
    check("el trozo crudo abarca hasta el ] final", parseSecretCaptures(text)[0]?.raw === "db=[secret:a\\]b]")
  }

  console.log("\n2. Malformados rechazan el prompt (falla cerrada)")
  {
    check("[secret: sin nombre", /must follow name=/.test(String(await throws(() => parseSecretCaptures("[secret:abc123]")))))
    check("sin cerrar", /not closed/.test(String(await throws(() => parseSecretCaptures("k=[secret:abc123")))))
    check("valor vacío", /empty/.test(String(await throws(() => parseSecretCaptures("k=[secret:]")))))
    check("nombre repetido en un prompt", /given twice/.test(String(await throws(() => parseSecretCaptures("k=[secret:aaaaaa] k=[secret:bbbbbb]")))))
    check("'[secret:' suelto también", /malformed|must follow/.test(String(await throws(() => parseSecretCaptures("texto [secret:")))))
  }

  console.log("\n3. Origen de apex: nunca se captura de ellos")
  {
    const body = "nuevo=[secret:origen-apex-1]"
    check("apexDelivered", isApexOriginPrompt({ metadata: { apexDelivered: "event" } }))
    check("apexHidden", isApexOriginPrompt({ metadata: { apexHidden: true } }))
    check("metadata.automation", isApexOriginPrompt({ metadata: { automation: { id: "a1" } } }))
    check("id msg_aut_", isApexOriginPrompt({ messageID: "msg_aut_x_1" }))
    check("persona: no es origen apex", !isApexOriginPrompt({ messageID: "msg_1", metadata: {} }))
    for (const input of [{ metadata: { apexDelivered: "event" } }, { messageID: "msg_aut_x_1" }, { metadata: { automation: { id: "a" } } }]) {
      const result = await captureFromPrompt({ text: body, mentions: 0, root: true, ...input }, deps)
      check("un prompt de apex no se toca ni se guarda", result === null && !(await namesIn()).includes("nuevo"))
    }
  }

  console.log("\n4. Solo entradas nuevas")
  {
    await file.write((kdbx: any) => kdbx.set({ name: "existente", username: "", password: "ya-existe-000", url: "", notes: "", fields: {}, protectedFields: [], kind: "generic" }))
    const before = await namesIn()
    const refused = await throws(() => captureFromPrompt({ text: "nuevo=[secret:valor-nuevo-1] existente=[secret:otro-valor-2]", mentions: 0, root: true }, deps))
    check("un nombre que existe rechaza el prompt", /already exists/.test(String(refused)), refused)
    check("y no se guarda ninguno de los dos", JSON.stringify(await namesIn()) === JSON.stringify(before))
  }

  console.log("\n5. Menciones de agente, fichero o skill: se rechaza")
  {
    const refused = await throws(() => captureFromPrompt({ text: "@build k=[secret:mention-value-1]", mentions: 1, root: true }, deps))
    check("con mención: rechazado", /mentions/.test(String(refused)), refused)
  }

  console.log("\n6. Secreto demasiado corto")
  {
    const refused = await throws(() => captureFromPrompt({ text: "pin=[secret:123]", mentions: 0, root: true }, deps))
    check("menos de minLength: rechazado", /shorter than 6/.test(String(refused)), refused)
  }

  console.log("\n7. Éxito: se guarda, el texto y TODA cadena de metadatos quedan escrubados")
  {
    const secret = "tok-live-987654"
    const result = await captureFromPrompt(
      {
        text: `usa github=[secret:${secret}] por favor`,
        mentions: 0, root: true,
        metadata: { displayText: `usa github=[secret:${secret}] por favor`, nested: { a: [`valor ${secret}`] }, other: 5 },
      },
      deps,
    )
    check("se guardó la entrada", (await namesIn()).includes("github"))
    check("texto reescrito", result?.text === "usa github=[secret:github] por favor", result?.text)
    check("displayText escrubado", result?.metadata?.displayText === "usa github=[secret:github] por favor", result?.metadata)
    check("cadenas anidadas escrubadas", JSON.stringify(result?.metadata?.nested) === JSON.stringify({ a: ["valor [secret:github]"] }), result?.metadata)
    check("no-cadenas intactas", result?.metadata?.other === 5)
    check("el fichero no contiene el valor en claro", !readFileSync(path).includes(secret))
    const meta = JSON.stringify(result)
    check("el resultado no contiene el valor", !meta.includes(secret))
  }

  console.log("\n8. Fallo del almacén: el prompt se rechaza, nunca queda el texto en claro")
  {
    const broken = new CredFile({ path: join(dir, "nope.kdbx"), password: "", createIfMissing: true, group: "credential-use", watch: false })
    const refused = await throws(() => captureFromPrompt({ text: "k=[secret:broken-value-1]", mentions: 0, root: true }, { store, file: broken, minLength: 6 }))
    check("sin contraseña: el prompt se rechaza", refused !== null && refused !== "", refused)
    check("el mensaje no repite el valor", !String(refused).includes("broken-value-1"), refused)
    check("no se creó el fichero", !existsSync(join(dir, "nope.kdbx")))
  }

  console.log("\n9. Hook prompt: reescribe el evento o falla")
  {
    const hooks: Array<(e: any) => unknown> = []
    // Sesión raíz: ses_1; sub-sesión: ses_child (con padre). Sin get, ninguna se considera raíz.
    const ctx: any = {
      session: {
        hook: (name: string, fn: (e: any) => unknown) => Effect.sync(() => void (name === "prompt" && hooks.push(fn))),
        get: (input: { sessionID: string }) => Effect.succeed(input.sessionID === "ses_child" ? { parentID: "ses_1" } : { parentID: null }),
      },
    }
    await Effect.runPromise(registerCredCapture(ctx, { store, file, minLength: 6 }) as Effect.Effect<void, never, never>)
    const event: any = { sessionID: "ses_1", messageID: "msg_u1", prompt: { text: "api=[secret:hook-value-123]", files: [], agents: [], skills: [] }, metadata: { displayText: "api=[secret:hook-value-123]" } }
    await Effect.runPromise(hooks[0]!(event) as Effect.Effect<void, never, never>)
    check("el hook reescribe prompt.text", event.prompt.text === "api=[secret:api]", event.prompt.text)
    check("el hook reescribe metadata.displayText", event.metadata.displayText === "api=[secret:api]", event.metadata)
    const again: any = { sessionID: "ses_1", messageID: "msg_u2", prompt: { text: "api=[secret:hook-value-456]", files: [], agents: [], skills: [] }, metadata: {} }
    const exit = await Effect.runPromiseExit(hooks[0]!(again) as Effect.Effect<void, never, never>)
    check("con el nombre ya usado, el hook falla (bloquea la admisión)", exit._tag === "Failure", exit._tag)
    check("…y el texto del evento no se toca", again.prompt.text === "api=[secret:hook-value-456]")
    const plain: any = { messageID: "msg_u3", prompt: { text: "hola", files: [], agents: [], skills: [] }, metadata: undefined }
    await Effect.runPromise(hooks[0]!(plain) as Effect.Effect<void, never, never>)
    check("un prompt sin marcador no cambia", plain.prompt.text === "hola")
  }

  console.log("\n11. Solo la sesión raíz captura; referencias y prompts de apex no se reprocesan")
  {
    const hooks: Array<(e: any) => unknown> = []
    const ctx: any = {
      session: {
        hook: (name: string, fn: (e: any) => unknown) => Effect.sync(() => void (name === "prompt" && hooks.push(fn))),
        get: (input: { sessionID: string }) => Effect.succeed(input.sessionID === "ses_child" ? { parentID: "ses_1" } : { parentID: null }),
      },
    }
    await Effect.runPromise(registerCredCapture(ctx, { store, file, minLength: 6 }) as Effect.Effect<void, never, never>)
    const child: any = { sessionID: "ses_child", messageID: "msg_c1", prompt: { text: "child=[secret:child-value-111]", files: [], agents: [], skills: [] }, metadata: {} }
    const childExit = await Effect.runPromiseExit(hooks[0]!(child) as Effect.Effect<void, never, never>)
    check("sub-sesión con [secret: → el prompt se rechaza", childExit._tag === "Failure", childExit._tag)
    check("sub-sesión: no se guarda nada", !(await namesIn()).includes("child"))
    check("sub-sesión: el texto no se toca", child.prompt.text === "child=[secret:child-value-111]")

    const advisor: any = {
      sessionID: "ses_advisor",
      messageID: "msg_adv1",
      prompt: { text: "conversation: third=[secret:third-party-999] said so", files: [], agents: [], skills: [] },
      metadata: { apexDelivered: "advisor" },
    }
    const advisorExit = await Effect.runPromiseExit(hooks[0]!(advisor) as Effect.Effect<void, never, never>)
    check("prompt de apex al advisor con un x=[secret:…] de tercero: no se rechaza", advisorExit._tag === "Success", advisorExit._tag)
    check("…ni se captura", !(await namesIn()).includes("third"))
    check("…ni se reescribe", advisor.prompt.text === "conversation: third=[secret:third-party-999] said so", advisor.prompt.text)

    const reference = await captureFromPrompt({ text: "github=[secret:github] again", mentions: 0, root: true }, deps)
    check("la referencia reescrita no se reprocesa (no rechaza por nombre existente)", reference === null, reference)
    check("una referencia sola no reescribe nada", (await captureFromPrompt({ text: "x=[secret:x]", mentions: 0, root: true }, deps)) === null)
  }

  console.log("\n12. Redacción inmediata y escrubado de TODO el texto y de los metadatos")
  {
    const value = "scrub-me-value-1"
    const hex = Buffer.from(value).toString("hex")
    const result = await captureFromPrompt(
      {
        text: `use scrub=[secret:${value}] and again ${value}`,
        mentions: 0,
        root: true,
        metadata: { note: `hex form ${hex} here`, displayText: `scrub=[secret:${value}]` },
      },
      deps,
    )
    check("el valor sale del texto (también sin marcador)", result?.text === "use scrub=[secret:scrub] and again [secret:scrub]", result?.text)
    check("la forma hexadecimal sale de los metadatos", result?.metadata?.note === "hex form [secret:scrub] here", result?.metadata)
    check("el almacén lo redacta en el acto (sin esperar al fichero)", (() => {
      const engine = createRedactEngine({ patterns: () => store.patterns(), allowlist: [], prefix: "[SECRET:", suffix: "]", key: KEY, mode: "strict" })
      return !engine.redactText(`leak ${value}`, "test").includes(value)
    })())
  }

  console.log("\n10. scrubStrings: recursivo y sin tocar lo que no es cadena")
  {
    const out: any = scrubStrings({ a: "x=[secret:v1234567]", b: [1, null, { c: "v1234567" }] }, [{ name: "x", value: "v1234567", raw: "x=[secret:v1234567]", start: 0, end: 0 }])
    check("claves de array y objeto recorridas", out.b[2].c === "[secret:x]" && out.b[0] === 1 && out.b[1] === null, out)
    void CaptureError
  }
} finally {
  rmSync(dir, { recursive: true, force: true })
}

console.log(`\n${passed} pasan, ${failed} fallan`)
if (failed > 0) process.exit(1)
