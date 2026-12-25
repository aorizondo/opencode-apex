/**
 * Hex tuning module (docs/HEX.md): teaches the Hex dictation app the person's vocabulary from its own saved recordings.
 * Opt-in (`modules.hexTuning`), loaded only then (index.ts imports this file on demand). With no `hexTuning.transcriber`, or with Hex
 * not installed, it does nothing and says nothing.
 *
 * This file is the plugin side: the hidden agent, the `/apex-hex` command, the timers and the proposal adapter. The pass itself is
 * core/hex-pass.ts; the controller core/hex-control.ts. Timers are unref'd and cleared when the plugin scope closes.
 */
import type { Plugin } from "@opencode/plugin/effect"
import { Effect } from "effect"
import type { Scope } from "effect"
import { commandArgument } from "./core/command-args.js"
import type { ApexConfig } from "./core/config.js"
import { createAsker, ensureHexAgent } from "./core/hex-agent.js"
import { hexAdapter } from "./core/hex-adapter.js"
import { createController, type Controller } from "./core/hex-control.js"
import { knownTerms } from "./core/hex-known.js"
import { onBattery } from "./core/hex-power.js"
import { secondTranscriber } from "./core/hex-second.js"
import { readSamples } from "./core/hex-samples.js"
import { createHex, hexDirectory } from "./core/hex-source.js"
import { hexTuningDirectory } from "./core/hex-store.js"
import { helpersDirectory } from "./core/helper-dir.js"
import { sayHidden } from "./core/hidden-messages.js"
import { pluginLog } from "./core/plugin-log.js"
import { registerProposalAdapter } from "./core/proposal-apply.js"
import { workbenchDirectory } from "./core/proposals.js"
import { stateDirectory } from "./core/server-endpoint.js"
import { serverJson } from "./core/ui-server.js"
import { TRANSCRIPTION_TIMEOUT_MS } from "./core/voice/speech.js"

type HexTuningConfig = ApexConfig["hexTuning"]

const STARTUP_DELAY_MS = 90_000
const INTERVAL_MS = 30 * 60_000
const CELL_KEY = Symbol.for("apex.hex-tuning.v1")
const HELP = "usage: /apex-hex status | run | proposals | approve <n> | reject <n> | undo | stop"

interface Cell {
  owner?: symbol
}

const cell = (): Cell => {
  const holder = globalThis as Record<symbol, Cell | undefined>
  return (holder[CELL_KEY] ??= {})
}

/** The folders of the OpenCode projects (`canonical`), cached for ten minutes. */
function projectFolders(): () => Promise<string[]> {
  let at = 0
  let cached: string[] = []
  const call = serverJson(helpersDirectory())
  return async () => {
    if (Date.now() - at < 10 * 60_000) return cached
    const reply = await call("GET", "/api/project")
    const body = reply && reply.status < 300 ? (reply.body as { data?: unknown } | unknown[] | null) : null
    const list = Array.isArray(body) ? body : Array.isArray((body as { data?: unknown } | null)?.data) ? ((body as { data: unknown[] }).data) : []
    cached = list.map((p) => (p as { canonical?: unknown })?.canonical).filter((d): d is string => typeof d === "string" && d !== "")
    at = Date.now()
    return cached
  }
}

export function makeController(config: () => HexTuningConfig): Controller {
  const folders = projectFolders()
  const call = serverJson(helpersDirectory())
  const slow = serverJson(helpersDirectory(), TRANSCRIPTION_TIMEOUT_MS)
  const hex = createHex({ dir: hexDirectory() })
  return createController({
    dir: hexTuningDirectory(stateDirectory()),
    hex,
    now: Date.now,
    config,
    second: (wav) => secondTranscriber({ model: config().transcriber, call: slow })(wav),
    ask: (text) => createAsker({ model: () => config().model, call })(text),
    known: async () => knownTerms(await folders()),
    battery: () => onBattery(),
    samples: readSamples,
    proposals: workbenchDirectory(stateDirectory()),
  })
}

export function register(ctx: Plugin.Context, config: HexTuningConfig): Effect.Effect<void, never, Scope.Scope> {
  return Effect.gen(function* () {
    // Hex is not installed: nothing registered, nothing said.
    const present = yield* Effect.promise(() => createHex({ dir: hexDirectory() }).installed())
    if (!present) return
    const controller = makeController(() => config)
    yield* ensureHexAgent(ctx)
    registerProposalAdapter(
      "hex",
      hexAdapter(() => ({ dir: hexTuningDirectory(stateDirectory()), hex: createHex({ dir: hexDirectory() }), now: Date.now })),
    )
    yield* Effect.addFinalizer(() => Effect.sync(() => registerProposalAdapter("hex", undefined)))

    yield* ctx.command.transform((editor) => {
      editor.add({
        name: "apex-hex",
        description: "Hex vocabulary tuning: `status`, `run`, `proposals`, `approve <n>`, `reject <n>`, `undo`, `stop`",
        execute: (input) =>
          Effect.gen(function* () {
            const sessionID = String(input.sessionID)
            const argument = commandArgument(input.prompt, "apex-hex").trim()
            const [verb = "status", rest = ""] = [argument.split(/\s+/)[0]?.toLowerCase() || "status", argument.split(/\s+/).slice(1).join(" ")]
            const text = yield* Effect.promise(async () => {
              try {
                if (verb === "status") return await controller.status()
                if (verb === "run") {
                  controller.resume()
                  return `[apex · hex] ${await controller.run("command")}`
                }
                if (verb === "proposals") return controller.proposals()
                if (verb === "approve") return await controller.approve(rest)
                if (verb === "reject") return controller.reject(rest)
                if (verb === "undo") return await controller.undo()
                if (verb === "stop") return controller.stop()
                return `[apex · hex] ${HELP}`
              } catch (error) {
                return `[apex · hex] failed: ${String((error as Error).message).slice(0, 200)}`
              }
            })
            yield* Effect.promise(() => sayHidden(ctx, sessionID, text))
          }).pipe(Effect.catchCause((cause) => Effect.sync(() => pluginLog("error", `[apex.hex] /apex-hex failed: ${String(cause).slice(0, 200)}`)))),
      })
    })

    // One instance per process owns the timers; every process shares the lock in the state file.
    const shared = cell()
    if (shared.owner !== undefined) return
    const owner = Symbol("hex-tuning-owner")
    shared.owner = owner
    const tick = (): void => {
      void controller.run("timer").catch((error: unknown) => pluginLog("warn", `[apex.hex] pass failed: ${String((error as Error).message).slice(0, 120)}`))
    }
    const startup = setTimeout(tick, STARTUP_DELAY_MS)
    const interval = setInterval(tick, INTERVAL_MS)
    for (const timer of [startup, interval]) (timer as { unref?: () => void }).unref?.()
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        clearTimeout(startup)
        clearInterval(interval)
        if (shared.owner === owner) shared.owner = undefined
      }),
    )
    yield* Effect.logInfo(`[apex.hex] on (${config.mode})${config.transcriber === "" ? ": no transcription model chosen, nothing will run" : ""}`)
  })
}
