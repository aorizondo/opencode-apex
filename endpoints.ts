/**
 * Apex Endpoints — el agente publica endpoints que reaccionan a llamadas externas, a
 * través del daemon de apex (daemon/main.ts):
 *
 * - apex_tunnel:  un puerto local en una ruta del túnel OpenTunnel (open/list/close, TTL)
 * - apex_webhook: OBSOLETO (2.1): un webhook con firma verificada; usar apex_callback_create
 * - apex_daemon:  estado y parada del daemon
 * - servidor MCP `apex` (automations): UNO para todos los proyectos, en el daemon (daemon/bridge.ts), como
 *   servidor MCP remoto en loopback con un secreto por proyecto (core/bridge-link.ts). Sirve los eventos del
 *   bus de OpenCode, los events.ingest y los callbacks como triggers `{ type: "event", server: "apex", event: ... }`,
 *   y las vistas del plan y del workbench. Respaldo: la entrada `local` por stdio de antes (mcp/apex-events.ts).
 *
 * El trabajo lo hace el daemon (un proceso por usuario, fuera del plugin, que OpenCode
 * descarga tras 60 min). Aquí solo se habla con él.
 */

import { fileURLToPath } from "node:url"
import { Effect } from "effect"
import type { Scope } from "effect"
import type { Plugin } from "@opencode/plugin/effect"
import { daemonPaths } from "./daemon/shared.js"
import { ensureDaemon, hasRegistryEntries, serverTarget, type DaemonClient } from "./core/daemon-client.js"
import { featureOff, hostHas } from "./core/compat.js"
import { singleFlight } from "./core/single-flight.js"
import type { ServerEndpoint } from "./core/server-endpoint.js"
import { callbackToolDefinitions } from "./core/callback-tools.js"
import { DEPRECATED_TOOL, deprecated, EVENTS_DEPRECATION, EVENTS_DEPRECATION_KEY } from "./core/deprecation.js"
import { createBridgeLink } from "./core/bridge-link.js"
import { sayHidden } from "./core/hidden-messages.js"
import { speaking } from "./core/language.js"
import { personSay } from "./core/speaking.js"
import { EN as NOTICE_EN, ES as NOTICE_ES } from "./core/text/notices-text.js"

const notice = personSay(NOTICE_EN, NOTICE_ES)

interface EndpointsInput {
  readonly version: string
  /** Del módulo events (null si está apagado: sin events, un webhook no despierta a nadie). */
  readonly endpoint: (() => ServerEndpoint) | null
  /** Registrar el servidor MCP `apex` para las automations (modules.automations, requiere events). */
  readonly automations: boolean
  /** `events.sources`: what the bridge passes on (default opencode and external). */
  readonly sources?: readonly string[]
  /** `events.bridge`: "process" forces the stdio process per project. */
  readonly bridge?: "daemon" | "process"
}

/** Default of `events.sources` (mcp/events-core.ts DEFAULT_EVENT_SOURCES; a test keeps both equal). */
export const DEFAULT_SOURCES = ["opencode", "external"] as const

/** Nombre del servidor MCP en OpenCode (el `server` de los triggers de automations). */
export const MCP_SERVER = "apex"
const NOT_RUNNING = "apex daemon is not running"
/** Script del servidor MCP `apex` (stdio): OpenCode lo lanza con el binario que ejecuta el plugin. */
export const EVENTS_SCRIPT = fileURLToPath(new URL("./mcp/apex-events.ts", import.meta.url))

/**
 * Entrada `local` de OpenCode para el servidor `apex`. El entorno lleva la REFERENCIA al password
 * (nombre de variable o fichero+campo, como core/server-endpoint.ts), nunca su valor.
 */
export function mcpEntry(input: {
  readonly directory: string
  readonly home: string
  readonly endpoint: ServerEndpoint
  readonly execPath?: string
  readonly script?: string
  readonly sources?: readonly string[]
}) {
  const environment: Record<string, string> = {
    BUN_BE_BUN: "1",
    APEX_DIRECTORY: input.directory,
    APEX_HOME: input.home,
  }
  if (input.sources) environment.APEX_EVENT_SOURCES = input.sources.join(",")
  if (input.endpoint.baseUrl) environment.APEX_SERVER_URL = input.endpoint.baseUrl
  const password = input.endpoint.auth.password
  if (password?.kind === "env" && password.env) environment.APEX_SERVER_PASSWORD_ENV = password.env
  if (password?.kind === "file" && password.file) {
    environment.APEX_SERVER_PASSWORD_FILE = password.file
    environment.APEX_SERVER_PASSWORD_FIELD = password.field ?? "password"
  }
  return {
    type: "local" as const,
    command: [input.execPath ?? process.execPath, input.script ?? EVENTS_SCRIPT],
    environment,
  }
}

/** Output schema of every tool of this module: `execute` always answers `{ output: <object> }`. */
export const TOOL_OUTPUT_SCHEMA = { type: "object", additionalProperties: true } as const

type Args = Record<string, unknown>
type ToolContext = { sessionID?: string }

const PROVISIONING_HINT = "Device tunnel being created (first time, ~1 min). Call list shortly for the URL."

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined
}

function withHint<T extends { url?: string | null; tunnel?: { state?: string; lastError?: string | null } }>(result: T) {
  if (result.url) return result
  const state = result.tunnel?.state
  return {
    ...result,
    hint:
      state === "error"
        ? `Tunnel error: ${result.tunnel?.lastError ?? "unknown"}. Retries itself; see apex_daemon status.`
        : PROVISIONING_HINT,
  }
}

/**
 * URL del panel del plan de una sesión: la misma petición que `apex_plan_panel`, sin la
 * herramienta (la usa /apex-plan para dar el enlace). Pública si el túnel está arriba; si no,
 * la local. Lanza si el daemon no responde.
 */
export async function planPanelUrl(args: {
  version: string
  endpoint: () => ServerEndpoint
  directory: string
  sessionID: string
  ttlMinutes?: number
}): Promise<{ id: string; url: string; public: boolean }> {
  const client = await ensureDaemon({ version: args.version, spawn: true, paths: daemonPaths() })
  if (!client) throw new Error("apex daemon is not running")
  const target = serverTarget(args.endpoint())
  if (target) await client.request("POST", "/v1/server", { directory: args.directory, target }).catch(() => undefined)
  const panel = await client.request<{ id: string; url: string | null; localUrl: string }>("POST", "/v1/panels", {
    directory: args.directory,
    sessionID: args.sessionID,
    ttlMinutes: args.ttlMinutes,
  })
  return panel.url ? { id: panel.id, url: panel.url, public: true } : { id: panel.id, url: panel.localUrl, public: false }
}

export function register(ctx: Plugin.Context, input: EndpointsInput): Effect.Effect<void, never, Scope.Scope> {
  return Effect.gen(function* () {
    const directory = ctx.location.directory
    const paths = daemonPaths()

    /** Daemon vivo + el servidor de este proyecto al día (su URL cambia al reiniciar). La comprobación (o el
     *  arranque) es una sola por proceso aunque la pidan a la vez varios proyectos o herramientas: sin esto,
     *  dos arranques simultáneos lanzaban dos daemons. */
    const daemon = async (spawn = true): Promise<DaemonClient> => {
      const client = await singleFlight(`endpoints.ensure-daemon:${paths.home}:${spawn}`, () =>
        ensureDaemon({ version: input.version, spawn, paths }),
      )
      if (!client) throw new Error(NOT_RUNNING)
      const target = input.endpoint ? serverTarget(input.endpoint()) : null
      if (target) await client.request("POST", "/v1/server", { directory, target }).catch(() => undefined)
      return client
    }

    // Al cargar: si hay túneles, webhooks o paneles en el registro (p. ej. tras reiniciar el
    // equipo), que el daemon esté vivo. Sin registro no se lanza nada, ni por las automations.
    // En segundo plano: esperarlo retrasaba cada proyecto ~0,2 s (más si hay que arrancarlo), y OpenCode
    // no muestra los modelos de un proyecto hasta que todos sus plugins terminan de cargar. Las
    // herramientas que lo necesitan lo levantan igualmente al usarse (daemon()).
    if (hasRegistryEntries(paths)) {
      yield* Effect.promise(() =>
        daemon().catch((error) => console.warn(`[apex.endpoints] daemon: ${String((error as Error).message ?? error)}`)),
      ).pipe(Effect.forkScoped)
    }

    const notice = yield* personNotice(ctx)
    if (input.automations) {
      yield* registerAutomationsBridge(ctx, () => endpointOf(input), {
        version: input.version,
        sources: input.sources ?? DEFAULT_SOURCES,
        forced: input.bridge ?? "daemon",
        notify: notice,
        ensure: () =>
          singleFlight(`endpoints.ensure-daemon:${paths.home}:true`, () => ensureDaemon({ version: input.version, spawn: true, paths })),
        register: async (client) => {
          const target = input.endpoint ? serverTarget(input.endpoint()) : null
          if (target) await client.request("POST", "/v1/server", { directory, target }).catch(() => undefined)
        },
      })
    } else {
      // Module off (modules.automations: false): nothing is registered, no daemon is started for it. In 2.5 it is off by
      // default, so a person who already has automations on the `apex` server hears about it once, and how to turn it on.
      yield* Effect.promise(() => warnAutomationsOff(ctx, notice)).pipe(Effect.forkScoped)
    }

    const tool = (definition: {
      name: string
      description: string
      properties: Record<string, unknown>
      required?: string[]
      run: (args: Args, toolCtx: ToolContext) => Promise<unknown>
    }) =>
      ctx.tool.transform((editor) => {
        editor.add({
          name: definition.name,
          description: definition.description,
          input: {
            type: "object",
            properties: definition.properties,
            ...(definition.required ? { required: definition.required } : {}),
            additionalProperties: false,
          },
          // OpenCode rejects a result with `output` when the tool declares no output schema (opencode core/src/tool/runtime.ts:51-52).
          // The replies differ per tool and per action, so the schema is an open object.
          output: TOOL_OUTPUT_SCHEMA,
          execute: (raw: unknown, toolCtx: ToolContext) =>
            Effect.promise(async () => {
              try {
                return { output: (await definition.run((raw ?? {}) as Args, toolCtx ?? {})) as Record<string, unknown> }
              } catch (error) {
                return { output: { ok: false, error: String((error as Error).message ?? error) } }
              }
            }),
        } as never)
      })

    const ttl = { type: "number", description: "Minutes until auto-removal; omit or 0 = permanent" }
    const owner = (args: Args, toolCtx: ToolContext) => ({
      directory,
      sessionID: toolCtx.sessionID ?? null,
      ttlMinutes: args.ttlMinutes,
    })

    yield* tool({
      name: "apex_tunnel",
      description:
        "Publish a local port on a public HTTPS URL via OpenTunnel. Anyone with the URL reaches it: the app must " +
        "authenticate requests. Never the OpenCode server port. open → {id, url}; list; close {id}.",
      properties: {
        action: { type: "string", enum: ["open", "list", "close"] },
        port: { type: "number", description: "open: local port" },
        host: { type: "string", description: "open: local host (default 127.0.0.1)" },
        name: { type: "string", description: "open: readable route name (default random)" },
        proxyProtocol: { type: "string", enum: ["v1", "v2"], description: "open: PROXY header, only if the app expects it" },
        ttlMinutes: ttl,
        id: { type: "string", description: "close: tunnel id or route" },
      },
      required: ["action"],
      run: async (args, toolCtx) => {
        const client = await daemon()
        if (args.action === "list") {
          const state = await client.request<{ tunnel: unknown; tunnels: unknown[] }>("GET", "/v1/state")
          return { tunnel: state.tunnel, tunnels: state.tunnels }
        }
        if (args.action === "close") return client.request("DELETE", `/v1/tunnels/${encodeURIComponent(String(args.id ?? ""))}`)
        const server = input.endpoint?.().baseUrl
        if (server && Number(new URL(server).port) === Number(args.port))
          throw new Error("that is the OpenCode server port: use OpenCode remote access (opencode service set remote true) instead")
        const opened = await client.request<{ url?: string | null; tunnel?: { state?: string } }>("POST", "/v1/tunnels", {
          ...owner(args, toolCtx),
          port: args.port,
          host: str(args.host),
          name: str(args.name),
          proxyProtocol: args.proxyProtocol,
        })
        return withHint(opened)
      },
    })

    yield* tool({
      name: "apex_webhook",
      description:
        "Public webhook URL that verifies each call, then publishes it through events.ingest as an `apex.event` " +
        "(server password stays local). Pair with an OpenCode automation on `apex.event` filtering on source. create → {url, secretFile}; list; delete {id}. " +
        DEPRECATED_TOOL,
      properties: {
        action: { type: "string", enum: ["create", "list", "delete"] },
        name: { type: "string", description: "create: unique name (prefixes event IDs)" },
        provider: {
          type: "string",
          enum: ["github", "stripe", "slack", "hmac", "token"],
          description:
            "create: github (X-Hub-Signature-256), stripe, slack (signing secret), hmac (HMAC-SHA256 body), " +
            "token (Bearer, X-Apex-Token, ?token=)",
        },
        secret: { type: "string", description: "create: sender's secret (stripe whsec_, slack). Omit = generated, never returned" },
        header: { type: "string", description: "create, hmac: signature header (default X-Signature)" },
        encoding: { type: "string", enum: ["hex", "base64"], description: "create, hmac: default hex" },
        source: { type: "string", description: "create: events.ingest source (default provider)" },
        ttlMinutes: ttl,
        id: { type: "string", description: "delete: id or name" },
      },
      required: ["action"],
      run: async (args, toolCtx) => {
        deprecated(EVENTS_DEPRECATION_KEY, EVENTS_DEPRECATION)
        const client = await daemon()
        if (args.action === "list") return { webhooks: (await client.request<{ webhooks: unknown[] }>("GET", "/v1/state")).webhooks }
        if (args.action === "delete") return client.request("DELETE", `/v1/webhooks/${encodeURIComponent(String(args.id ?? ""))}`)
        if (!input.endpoint) throw new Error("the events module is off (modules.events): a webhook would wake nobody")
        if (!input.endpoint().baseUrl) throw new Error("OpenCode server URL unknown: set events.server.url in the apex config")
        const hook = await client.request<{ url?: string | null; secretFile: string; source: string; provider: string }>(
          "POST",
          "/v1/webhooks",
          {
            ...owner(args, toolCtx),
            name: args.name,
            provider: args.provider,
            secret: str(args.secret),
            header: str(args.header),
            encoding: args.encoding,
            source: str(args.source),
          },
        )
        return withHint({
          ...hook,
          secretShell: `cat '${hook.secretFile}'`,
          next:
            `Give the sender this url and the secret from secretFile, read at run time (never paste it in chat). ` +
            `Then create an OpenCode automation on the apex event apex.event with args {source: "${hook.source}"}.`,
        })
      },
    })

    yield* tool({
      name: "apex_plan_panel",
      description:
        "This session's plan as a web panel (steps, status, refresh, ping), served by the daemon, no login. Returns " +
        "{url}: public via device tunnel if up, else local-only. Anyone with the URL reads the plan: use ttlMinutes " +
        "for temporary links. Needs the events module.",
      properties: { ttlMinutes: ttl },
      run: async (args, toolCtx) => {
        if (!input.endpoint) throw new Error("the events module is off (modules.events): the panel cannot reach the OpenCode server")
        if (!toolCtx.sessionID) throw new Error("no session in this call: the panel shows the plan of the session that opens it")
        const client = await daemon()
        const panel = await client.request<{
          id: string
          url: string | null
          localUrl: string
          tunnel?: { state?: string; lastError?: string | null }
        }>("POST", "/v1/panels", owner(args, toolCtx))
        if (panel.url) return { id: panel.id, url: panel.url, public: true }
        const state = panel.tunnel?.state
        return {
          id: panel.id,
          url: panel.localUrl,
          public: false,
          hint:
            state === "error"
              ? `Tunnel error: ${panel.tunnel?.lastError ?? "unknown"}. Retries itself; local URL works meanwhile.`
              : "Device tunnel being created (first time, ~1 min). Call apex_plan_panel again for the public URL; " +
                "local URL works meanwhile.",
        }
      },
    })

    yield* tool({
      name: "apex_daemon",
      description:
        "apex daemon (keeps tunnels and webhooks alive). status → tunnel state, kept entries, log path. " +
        "stop → restarts by itself in about 10 s while an open project uses the automations bridge; else on the next apex tool call or plugin load.",
      properties: {
        action: { type: "string", enum: ["status", "stop"] },
      },
      required: ["action"],
      run: async (args) => {
        const client = await daemon(args.action !== "stop")
        if (args.action === "stop") {
          await client.request("POST", "/v1/shutdown", {}).catch(() => undefined)
          return { stopped: true }
        }
        const state = await client.request("GET", "/v1/state")
        return { ...state, log: paths.log, home: paths.home }
      },
    })

    // apex_callback_create/list/delete/read: callbacks de este proyecto (core/callback-tools.ts).
    for (const def of callbackToolDefinitions({ version: input.version, directory })) yield* tool(def)
  })
}

/** Dirección del servidor de OpenCode para el servidor MCP `apex` (null si el módulo events está apagado). */
function endpointOf(input: EndpointsInput): ServerEndpoint {
  if (!input.endpoint) throw new Error("the events module is off (modules.events): no OpenCode server for the apex MCP")
  return input.endpoint()
}

/** Text the person reads once when the module is off but automations on the `apex` server exist (skills/apex-automation/SKILL.md says the same). */
export const AUTOMATIONS_OFF_NOTICE = NOTICE_EN.automationsOff

/**
 * Notices a person gets in their own language: the English text (the key) → what to say in that session. One process-wide
 * table, filled at load by the modules that have a notice (machines.ts); the automations notice is the first entry.
 */
const LOCALIZED_NOTICES = new Map<string, (ctx: Plugin.Context, sessionID: string) => string>()
export function localizeNotice(en: string, say: (ctx: Plugin.Context, sessionID: string) => string): void {
  LOCALIZED_NOTICES.set(en, say)
}
localizeNotice(NOTICE_EN.automationsOff, (ctx, sessionID) => speaking(ctx, sessionID, () => notice("automationsOff")))

/** One line for the person per process: logged, and left in the next idle root session (the server plugin has no toast). */
export function personNotice(ctx: Plugin.Context): Effect.Effect<(text: string) => void, never, Scope.Scope> {
  return Effect.gen(function* () {
    const cell = noticeCell()
    // A host or a test context without session hooks: the line still goes to the log.
    if (typeof ctx.session?.hook === "function")
    yield* Effect.catchCause(
      ctx.session.hook("experimental.idle", (idle) =>
        Effect.promise(async () => {
          try {
            const text = cell.pending.shift()
            if (!text) return
            const sessionID = String(idle.sessionID)
            const info = (await Effect.runPromise(ctx.session.get({ sessionID: sessionID as never })).catch(() => undefined)) as
              | { parentID?: unknown }
              | undefined
            if (!info || info.parentID != null) {
              cell.pending.unshift(text)
              return
            }
            const localized = LOCALIZED_NOTICES.get(text)
            await sayHidden(ctx, sessionID, localized ? localized(ctx, sessionID) : text)
          } catch (error) {
            console.error(`[apex.automations] notice not delivered: ${String(error)}`)
          }
        }),
      ) as Effect.Effect<void, never, Scope.Scope>,
      () => Effect.void,
    )
    return (text: string) => {
      if (cell.said.has(text)) return
      cell.said.add(text)
      cell.pending.push(text)
      console.warn(`[apex] ${text}`)
    }
  })
}

const NOTICES = Symbol.for("apex.automations.notices.v1")
/** Shared by every project of the process: a notice is said once, not once per project. */
function noticeCell(): { said: Set<string>; pending: string[] } {
  const bag = globalThis as Record<symbol, { said: Set<string>; pending: string[] } | undefined>
  return (bag[NOTICES] ??= { said: new Set(), pending: [] })
}

/** modules.automations is off: are there automations whose trigger server is `apex`? Then say so, once. Never throws. */
async function warnAutomationsOff(ctx: Plugin.Context, notify: (text: string) => void): Promise<void> {
  try {
    const list = ctx.experimental?.automation?.list
    if (typeof list !== "function") return
    const found = (await Effect.runPromise(list() as Effect.Effect<ReadonlyArray<unknown>>)) as ReadonlyArray<{ trigger?: { type?: string; server?: string } }>
    if (found.some((item) => item?.trigger?.type === "event" && item.trigger.server === MCP_SERVER)) notify(AUTOMATIONS_OFF_NOTICE)
  } catch {
    // a host without automations, or a listing that failed: nothing to say
  }
}

/**
 * Servidor MCP `apex` para las automations. Por defecto, una entrada REMOTA que apunta al puente del daemon
 * (daemon/bridge.ts): ningún proceso por proyecto. La entrada sale de dos ficheros del daemon (core/bridge-link.ts) y no
 * espera a que el daemon esté arriba; el plugin lo arranca en segundo plano y lo vigila mientras está cargado.
 * Respaldo (`events.bridge: "process"` o un daemon que no puede): la entrada `local` por stdio de antes, un proceso por carpeta
 * con las conexiones solo mientras hay suscripciones (mcp/idle-streams.ts).
 *
 * Con workspace no se registra (el stdio arrancaría dentro del workspace y los watchers de automations no existen allí).
 * Una entrada `apex` puesta a mano en la config del usuario manda.
 */
export function registerAutomationsBridge(
  ctx: Plugin.Context,
  endpoint: () => ServerEndpoint,
  link: {
    readonly version: string
    readonly sources: readonly string[]
    readonly forced: "daemon" | "process"
    readonly notify: (text: string) => void
    readonly ensure: () => Promise<DaemonClient | null>
    readonly register: (client: DaemonClient) => Promise<void>
  },
): Effect.Effect<void, never, Scope.Scope> {
  return Effect.gen(function* () {
    const directory = ctx.location.directory
    const warn = (what: string, error: unknown) =>
      console.warn(`[apex.automations] ${what}: ${String((error as Error)?.message ?? error)}`)
    // Un host sin ctx.mcp.transform no deja a los plugins tocar la config MCP.
    if (!hostHas(ctx, "mcp.transform")) return featureOff("automations MCP bridge", "this OpenCode has no ctx.mcp.transform")
    const mcp = ctx.mcp
    if (!shouldRegisterMcp(ctx.location)) return

    const paths = daemonPaths()
    const bridge = createBridgeLink({
      paths,
      directory,
      forced: link.forced,
      sources: link.sources,
      server: () => endpoint().baseUrl ?? "",
      ensure: link.ensure,
      register: link.register,
      processEntry: () => mcpEntry({ directory, home: paths.home, endpoint: endpoint(), sources: link.sources }),
      // A host without the MCP reload call cannot refresh the entry; the watch then just keeps the one it has.
      reload: hostHas(ctx, "mcp.reload") ? async () => void (await Effect.runPromise(mcp.reload())) : null,
      notify: link.notify,
      log: (text) => console.warn(`[apex] ${text}`),
    })
    // Un `apex` puesto a mano en la config del usuario manda: el puente queda apagado, sin arrancar ni vigilar el daemon.
    let shadowed = false
    const taken = (editor: { get(name: string): unknown }): boolean => {
      const mine = editor.get(MCP_SERVER) !== undefined
      if (mine && !shadowed) warn("MCP bridge off", `an MCP server named "${MCP_SERVER}" is already configured`)
      shadowed = mine
      return mine
    }
    // Only the very first run on a machine waits (for the daemon to write its key); every later load goes straight on. That wait
    // starts the daemon, so whether the name is free is looked at before.
    if (bridge.waits()) {
      yield* mcp.transform((editor) => void taken(editor))
      if (!shadowed) yield* Effect.promise(() => bridge.start())
    }

    // The watch runs only while the entry is apex's own; the person may add or remove theirs with the project open.
    let stop: (() => void) | null = null
    let closed = false
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        closed = true
        stop?.()
      }),
    )
    yield* mcp.transform((editor) => {
      if (taken(editor)) {
        stop?.()
        stop = null
        return
      }
      editor.set(MCP_SERVER, bridge.entry() as never)
      if (!closed) stop ??= bridge.watch()
    })
  })
}

/** ¿Se registra el servidor `apex` en este directorio? No con workspace (ver registerAutomationsBridge). */
export function shouldRegisterMcp(location: { workspaceID?: string | null }): boolean {
  return !location.workspaceID
}
