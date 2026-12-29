/**
 * apex memory — el agente administra su propia memoria sobre la wiki (core/wiki.ts) y las órdenes
 * permanentes (core/memory-orders.ts). No necesita permisos de ficheros: todo pasa por estas tools,
 * así cualquier modelo puede usarlas.
 *
 * Tools: apex_memory_save (log o entidad), apex_memory_search (la wiki) y apex_memory_order
 * (órdenes permanentes: añadir, listar, quitar). Todo texto que se guarda pasa por el motor de
 * redacción; si no hay motor, se guarda tal cual.
 *
 * Las herramientas se llaman `*memory*` para que casen con `advisor.learn.memoryTools` por defecto,
 * y `apex_memory_save` contiene «save» para clasificarla como escritura.
 */

import { Effect } from "effect"
import type { Scope } from "effect"
import type { Plugin } from "@opencode/plugin/effect"
import { resolveRootSessionID } from "./core/advisor-session.js"
import { commitRecord, notePlace, readRecord } from "./core/registry.js"
import { defaultWikiDir, wikiBootstrap } from "./core/learn-librarian.js"
import { ENTITY_SECTIONS, PAGE_LINE_CAP, appendLog, searchWiki, upsertEntity, type EntitySection } from "./core/wiki.js"
import { addOrder, ORDER_SCOPES, ordersFor, ordersText, removeOrder, type OrderScope } from "./core/memory-orders.js"
import { liveStore } from "./core/memory-home.js"
import { outboundRedact, redactHandler } from "./redact.js"
import type { RecallConfig } from "./core/config.js"
import { createHostFlag } from "./core/host-flag.js"
import { registerRecall, type RecallEmbeddings } from "./core/wiki-recall-hook.js"
import { setCallMemory } from "./core/voice-call-hooks.js"
import { callMemoryText } from "./core/voice-call-memory.js"
import { isSupersededLine, loadRecallIndex, renderEntryLine, searchRecall, type RecallExtra } from "./core/wiki-recall.js"

/** Motor de redacción: devuelve el texto limpio y los hallazgos (como `redactHandler`). */
export type Redactor = (text: string) => { redacted: string; findings: unknown[] } | undefined

export interface MemoryOptions {
  /** Directorio de la wiki (y de orders.json). */
  wikiDir: string
  /** Indexed `memory.sources` (2.4.16): what recall and search read in place. */
  extra?: () => RecallExtra | undefined
  /** Motor de redacción; por defecto el del módulo redact. */
  redact?: Redactor
  /** Wiki recall (`advisor.learn.recall`, core/wiki-recall-hook.ts): registered with the memory tools. Absent: no recall. */
  recall?: RecallConfig
  /** Embeddings of the recall (WORKBENCH D9): the mode, model, daemon client and workbench switch. Absent: lexical only. */
  recallEmbeddings?: RecallEmbeddings
  /** This process started with the memory in OpenCode's folder; after a move the pointer decides (2.4.42). There, while OpenCode's `home_memory` is on too, recall injects nothing (OpenCode does). */
  yieldToHomeMemory?: boolean
}

/** Is the memory in OpenCode's folder now, with its home_memory on? Asked per call: the memory can move while this process runs. */
function yieldToHomeMemory(ctx: Plugin.Context, started: "apex" | "opencode"): () => Promise<boolean> {
  const flag = createHostFlag(ctx, "home_memory")
  return async () => liveStore(started) === "opencode" && (await flag()) === "on"
}

/** Wiki activa tras `register`; la usa `memoryOrdersFor` (el codazo no recibe opciones). */
let activeWikiDir: string = defaultWikiDir()

/** Líneas de las órdenes que aplican a una raíz de sesión, para meterlas en el codazo. */
export function memoryOrdersFor(rootID: string): string[] {
  const projects = readRecord(rootID).projects ?? []
  const project = projects[projects.length - 1]?.directory
  const text = ordersText(ordersFor(activeWikiDir, { rootID, project }))
  return text ? text.split("\n") : []
}

/** Pasa el texto por el motor de redacción; cuenta los secretos que encontró. */
/** Quita la carga cifrada de los marcadores de redact: `[SECRET:tipo:xxx]` → `[secret:tipo]`. */
export function dropSecretPayload(text: string): string {
  return text.replace(/\[SECRET:([A-Za-z0-9_.-]+):[^\]\s]*\]/g, "[secret:$1]")
}

function scrub(text: string, redact?: Redactor): { text: string; found: number } {
  const run: Redactor = redact ?? ((value) => redactHandler?.({ text: value, mode: "strict" }))
  const result = run(text)
  if (!result) return { text, found: 0 }
  // El marcador de redact ([SECRET:tipo:<cifrado>]) es reversible: el host puede devolver el valor.
  // En memoria no debe quedar nada recuperable, así que se deja solo el tipo.
  return { text: dropSecretPayload(result.redacted), found: result.findings.length }
}

/**
 * Proyecto de una raíz: el último directorio de su ficha. Si la ficha no tiene ninguno, se apunta
 * el del contexto de la llamada (así la orden y `memoryOrdersFor` ven el mismo proyecto).
 */
function projectOf(ctx: Plugin.Context, rootID: string): string {
  const projects = readRecord(rootID).projects ?? []
  const known = projects[projects.length - 1]?.directory
  if (known) return known
  const directory = ctx.location?.directory ?? process.cwd()
  commitRecord(rootID, (record) => notePlace(record, { directory }))
  return directory
}

const SECTION_LIST = ENTITY_SECTIONS.join(" | ")

export function register(
  ctx: Plugin.Context,
  options: MemoryOptions,
): Effect.Effect<void, never, Scope.Scope> {
  return Effect.gen(function* () {
    activeWikiDir = options.wikiDir
    // The call's butler reads the same memory (core/voice-call-memory.ts). Off with the memory module: the hook stays empty.
    setCallMemory((input) => {
      const projects = readRecord(input.sessionID).projects ?? []
      return callMemoryText(options.wikiDir, { ...input, project: projects[projects.length - 1]?.directory ?? input.directory }, (text) => outboundRedact?.(text), options.extra?.())
    })
    try {
      wikiBootstrap(options.wikiDir)
    } catch (error) {
      console.error(`[apex.memory] could not prepare wiki ${options.wikiDir}: ${String(error)}`)
    }
    const redact = options.redact
    const dir = options.wikiDir
    // Recall: the `prompt` hook plus the state the error trigger and the hints share (core/wiki-recall-hook.ts).
    if (options.recall) {
      yield* registerRecall(ctx, {
        wikiDir: dir,
        config: options.recall,
        // Not tied to modules.redact: without the module the lazily compiled engine answers (redact.ts outboundRedact).
        redact: (text) => (redact ? redact(text)?.redacted : outboundRedact?.(text)),
        ...(options.extra ? { extra: options.extra } : {}),
        ...(options.recallEmbeddings ? { embeddings: options.recallEmbeddings } : {}),
        yieldTo: yieldToHomeMemory(ctx, options.yieldToHomeMemory ? "opencode" : "apex"),
      })
    }

    // --- Herramientas -------------------------------------------------------
    yield* ctx.tool.transform((editor) => {
      editor.add({
        name: "apex_memory_save",
        description:
          "Save to memory. store=log: dated lesson, working procedure, correction, trap. " +
          "store=entity: person, project, service; user profile and preferences go to entity User. One fact per call. " +
          "Search first (apex_memory_search). Never secrets.",
        input: {
          type: "object",
          properties: {
            store: { type: "string", enum: ["log", "entity"] },
            text: { type: "string", description: "One line. Log: first line = title, rest = detail." },
            entity: { type: "string", description: "Entity name, store=entity only" },
            section: { type: "string", enum: [...ENTITY_SECTIONS], description: `store=entity only. Default facts. One of ${SECTION_LIST}` },
          },
          required: ["store", "text"],
          additionalProperties: false,
        },
        output: {
          type: "object",
          properties: {
            saved: { type: "boolean" },
            path: { type: "string" },
            note: { type: "string" },
          },
          required: ["saved"],
        },
        execute: (rawInput: unknown) =>
          Effect.promise(async () => {
            const input = (rawInput ?? {}) as { store?: string; text?: string; entity?: string; section?: string }
            try {
              const now = new Date()
              const body = scrub(String(input.text ?? ""), redact)
              if (!body.text.trim()) throw new Error("text is required")
              const notes: string[] = []
              if (body.found > 0) notes.push(`${body.found} secret(s) redacted before save`)

              if (input.store !== "entity") {
                const path = appendLog(dir, body.text, now, "agent · apex_memory_save")
                return { output: { saved: true, path, note: notes.join("; ") } }
              }

              if (!input.entity?.trim()) throw new Error("entity is required with store=entity")
              const name = scrub(input.entity, redact)
              if (name.found > 0) notes.push(`${name.found} secret(s) redacted in entity name`)
              const section = (input.section ?? "facts") as EntitySection
              if (!(ENTITY_SECTIONS as readonly string[]).includes(section)) throw new Error(`section must be ${SECTION_LIST}`)
              const result = upsertEntity(dir, name.text, section, body.text, now, "agent")
              if (result.duplicate) notes.push("already in page, nothing written")
              if (result.created) notes.push("new page")
              if (result.overCap) notes.push(`page has ${result.lines} lines, cap ${PAGE_LINE_CAP}: condense it`)
              return { output: { saved: !result.duplicate, path: result.path, note: notes.join("; ") } }
            } catch (error) {
              return { output: { saved: false, path: "", note: String(error instanceof Error ? error.message : error) } }
            }
          }),
      })

      editor.add({
        name: "apex_memory_search",
        description:
          "Search the memory wiki (entities and log): ranked entries that share the words, best first. " +
          "Use at task start and before apex_memory_save, to update instead of duplicating.",
        input: {
          type: "object",
          properties: {
            query: { type: "string", description: "Words, space separated" },
          },
          required: ["query"],
          additionalProperties: false,
        },
        output: {
          type: "object",
          properties: {
            results: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  path: { type: "string" },
                  line: { type: "integer" },
                  snippet: { type: "string" },
                },
              },
            },
            count: { type: "integer" },
          },
          required: ["results", "count"],
        },
        execute: (rawInput: unknown) =>
          Effect.promise(async () => {
            const query = String((rawInput as { query?: unknown } | undefined)?.query ?? "")
            // One result per ranked entry (core/wiki-recall.ts); `line` is its first line in the page.
            const extra = options.extra?.()
            const ranked = searchRecall(dir, query, extra ? { extra } : {})
            if (ranked.length > 0) {
              const results = ranked.map(({ entry }) => ({ path: entry.path, line: entry.line, snippet: renderEntryLine(entry, 300) }))
              return { output: { results, count: results.length } }
            }
            // Below the recall threshold (a single word of the body, say): the plain line search still answers,
            // without the lines of superseded entries (W10).
            const index = loadRecallIndex(dir)
            const results = searchWiki(dir, query, Number.MAX_SAFE_INTEGER)
              .filter((hit) => !isSupersededLine(index, hit.path, hit.line))
              .slice(0, 8)
            return { output: { results, count: results.length } }
          }),
      })

      editor.add({
        name: "apex_memory_order",
        description:
          "Standing memory order, kept across sessions. Use when the user says e.g. \"when you find X, save it\". " +
          "action: add | list | remove. scope: session (this session tree), project (default), global. remove: id from list.",
        input: {
          type: "object",
          properties: {
            action: { type: "string", enum: ["add", "list", "remove"] },
            topic: { type: "string", description: "What to watch, short. add only" },
            instruction: { type: "string", description: "What to do when it shows up. add only" },
            scope: { type: "string", enum: [...ORDER_SCOPES], description: "Default project" },
            id: { type: "string", description: "remove only" },
          },
          required: ["action"],
          additionalProperties: false,
        },
        output: {
          type: "object",
          properties: {
            ok: { type: "boolean" },
            id: { type: "string" },
            removed: { type: "boolean" },
            orders: { type: "array", items: { type: "object" } },
            note: { type: "string" },
          },
          required: ["ok"],
        },
        execute: (rawInput: unknown, context) =>
          Effect.promise(async () => {
            const input = (rawInput ?? {}) as { action?: string; topic?: string; instruction?: string; scope?: string; id?: string }
            try {
              const rootID = await resolveRootSessionID(ctx, String(context.sessionID))

              if (input.action === "list") {
                const orders = ordersFor(dir, { rootID, project: projectOf(ctx, rootID) })
                return { output: { ok: true, orders: orders.map(({ id, topic, instruction, scope }) => ({ id, topic, instruction, scope })) } }
              }

              if (input.action === "remove") {
                if (!input.id?.trim()) throw new Error("id is required for remove")
                return { output: { ok: true, removed: removeOrder(dir, input.id.trim()) } }
              }

              if (input.action !== "add") throw new Error("action must be add, list or remove")
              const topic = scrub(String(input.topic ?? ""), redact).text
              const instruction = scrub(String(input.instruction ?? ""), redact).text
              if (!topic.trim()) throw new Error("topic is required for add")
              if (!instruction.trim()) throw new Error("instruction is required for add")
              const scope = (input.scope ?? "project") as OrderScope
              if (!ORDER_SCOPES.includes(scope)) throw new Error(`scope must be ${ORDER_SCOPES.join(" | ")}`)
              const order = addOrder(dir, {
                topic,
                instruction,
                scope,
                ...(scope === "session" ? { rootID } : {}),
                ...(scope === "project" ? { project: projectOf(ctx, rootID) } : {}),
              })
              return { output: { ok: true, id: order.id, note: `${scope} order saved` } }
            } catch (error) {
              return { output: { ok: false, note: String(error instanceof Error ? error.message : error) } }
            }
          }),
      })
    })
  })
}
