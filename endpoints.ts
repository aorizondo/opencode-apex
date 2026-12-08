/**
 * Apex Endpoints — el agente publica endpoints que reaccionan a llamadas externas, a
 * través del daemon de apex (daemon/main.ts):
 *
 * - apex_tunnel:  un puerto local en una ruta del túnel OpenTunnel (open/list/close, TTL)
 * - apex_webhook: un webhook con firma verificada que despierta al agente (create/list/delete)
 * - apex_daemon:  estado y parada del daemon
 * - servidor MCP `apex` (automations): registra en OpenCode el servidor MCP Events del
 *   daemon y le reenvía cada events.ingest aceptado, para triggers
 *   `{ type: "event", server: "apex", event: "apex.event" }`
 *
 * El trabajo lo hace el daemon (un proceso por usuario, fuera del plugin, que OpenCode
 * descarga tras 60 min). Aquí solo se habla con él y se le dice cómo llegar al servidor
 * de este proyecto para los events.ingest de los webhooks.
 */

import { Effect } from "effect"
import type { Scope } from "effect"
import type { Plugin } from "@opencode/plugin/effect"
import { subscribe } from "./core/bus.js"
import { mcpPath } from "./daemon/mcp.js"
import { daemonPaths, type McpInfo } from "./daemon/shared.js"
import { ensureDaemon, hasRegistryEntries, serverTarget, type DaemonClient } from "./core/daemon-client.js"
import type { ServerEndpoint } from "./core/server-endpoint.js"

interface EndpointsInput {
  readonly version: string
  /** Del módulo events (null si está apagado: sin events, un webhook no despierta a nadie). */
  readonly endpoint: (() => ServerEndpoint) | null
  /** Registrar el servidor MCP `apex` para las automations (modules.automations, requiere events). */
  readonly automations: boolean
}

/** Nombre del servidor MCP en OpenCode (el `server` de los triggers de automations). */
export const MCP_SERVER = "apex"
const PING_MS = Number(process.env.APEX_MCP_PING_MS ?? 60_000)

/** Entrada MCP de OpenCode para el servidor Events del daemon, solo para este proyecto. */
export function mcpConfig(info: McpInfo, directory: string) {
  return {
    type: "remote" as const,
    url: `http://127.0.0.1:${info.port}${mcpPath(directory)}`,
    headers: { authorization: `Bearer ${info.token}` },
    oauth: false as const,
    // Sin tools: nada que pasar por Code Mode (y así no se añade ?codemode=false a la URL).
    codemode: false,
    // Events solo existe en 2026-07-28; sin "auto" no hay sondeo legacy que el daemon rechace.
    protocol: "2026-07-28" as const,
  }
}

/** Lo que el bus de apex lleva en `apex:event` (lo emite events.ts al aceptar un ingest). */
interface IngestedEvent {
  eventID: string
  source: string
  type?: string
  payload: Record<string, unknown>
  location: string
}

type Args = Record<string, unknown>
type ToolContext = { sessionID?: string }

const PROVISIONING_HINT =
  "The device tunnel is being created (first time only, about a minute while its certificate is issued). " +
  "Call the list action shortly to get the URL."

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
        ? `Tunnel error: ${result.tunnel?.lastError ?? "unknown"}. It retries by itself; check apex_daemon status.`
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

    /** Daemon vivo + el servidor de este proyecto al día (su URL cambia al reiniciar). */
    const daemon = async (spawn = true): Promise<DaemonClient> => {
      const client = await ensureDaemon({ version: input.version, spawn, paths })
      if (!client) throw new Error("apex daemon is not running")
      const target = input.endpoint ? serverTarget(input.endpoint()) : null
      if (target) await client.request("POST", "/v1/server", { directory, target }).catch(() => undefined)
      return client
    }

    // Al cargar: si hay endpoints que mantener (p. ej. tras reiniciar el equipo), que el
    // daemon esté vivo. Sin registro no se lanza nada.
    if (hasRegistryEntries(paths) && !input.automations) {
      yield* Effect.promise(() =>
        daemon().catch((error) => console.warn(`[apex.endpoints] daemon: ${String((error as Error).message ?? error)}`)),
      )
    }

    if (input.automations) yield* registerAutomationsBridge(ctx, daemon)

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
          output: { type: "object", additionalProperties: true },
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

    const ttl = {
      type: "number",
      description: "Minutes until it is removed automatically (omit or 0 = permanent). Use one for anything temporary",
    }
    const owner = (args: Args, toolCtx: ToolContext) => ({
      directory,
      sessionID: toolCtx.sessionID ?? null,
      ttlMinutes: args.ttlMinutes,
    })

    yield* tool({
      name: "apex_tunnel",
      description:
        "Publish a local port on a public HTTPS URL through OpenTunnel (same device tunnel as OpenCode remote " +
        "access, own route). open → {id, url}; list; close {id}. Anyone with the URL reaches the port: the app " +
        "behind it MUST authenticate requests. Never publish the OpenCode server port.",
      properties: {
        action: { type: "string", enum: ["open", "list", "close"] },
        port: { type: "number", description: "open: local port" },
        host: { type: "string", description: "open: local host (default 127.0.0.1)" },
        name: { type: "string", description: "open: readable route name (default random, unguessable)" },
        proxyProtocol: { type: "string", enum: ["v1", "v2"], description: "open: send a PROXY header (only if the app expects it)" },
        ttlMinutes: ttl,
        id: { type: "string", description: "close: tunnel id or route name" },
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
        "Create a public webhook URL that verifies each call (github, stripe, slack, generic hmac or token) and " +
        "then wakes this project's agents through events.ingest locally (the server password never leaves the " +
        "machine). Pair it with apex_subscribe (filter source). create → {url, secretFile}; list; delete {id}.",
      properties: {
        action: { type: "string", enum: ["create", "list", "delete"] },
        name: { type: "string", description: "create: unique name (also prefixes event IDs)" },
        provider: {
          type: "string",
          enum: ["github", "stripe", "slack", "hmac", "token"],
          description:
            "create: github (X-Hub-Signature-256), stripe (Stripe-Signature, needs its whsec_ secret), slack " +
            "(signing secret), hmac (HMAC-SHA256 of the body in a header), token (Bearer / X-Apex-Token / ?token=)",
        },
        secret: { type: "string", description: "create: secret the sender gives you (stripe, slack). Omit to generate one" },
        header: { type: "string", description: "create, hmac: signature header (default X-Signature)" },
        encoding: { type: "string", enum: ["hex", "base64"], description: "create, hmac: signature encoding (default hex)" },
        source: { type: "string", description: "create: events.ingest source (default the provider)" },
        ttlMinutes: ttl,
        id: { type: "string", description: "delete: webhook id or name" },
      },
      required: ["action"],
      run: async (args, toolCtx) => {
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
            `Configure the sender with this URL and the secret read from secretFile at run time (never paste it in ` +
            `the chat). Then apex_subscribe with filter {field:"source", operator:"equals", value:"${hook.source}"}.`,
        })
      },
    })

    yield* tool({
      name: "apex_plan_panel",
      description:
        "Open this session's plan as a web panel (steps, status, refresh and ping buttons) served by the apex daemon, " +
        "with no login and no CORS. Returns {url}: public through the device tunnel when it is up, otherwise a local " +
        "URL that only works on this machine. Anyone with the URL can read the plan: share it with care, and use " +
        "ttlMinutes for a temporary link. Needs the events module (it reaches the OpenCode server).",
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
              ? `Tunnel error: ${panel.tunnel?.lastError ?? "unknown"}. It retries by itself; the local URL works meanwhile.`
              : "The device tunnel is still being created (first time only, about a minute). Call apex_plan_panel again " +
                "shortly for the public URL; the local URL works on this machine meanwhile.",
        }
      },
    })

    yield* tool({
      name: "apex_daemon",
      description:
        "The apex daemon that keeps tunnels and webhooks alive: status (tunnel state, everything it keeps, log " +
        "file) or stop (the next apex tool call or plugin load starts it again).",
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
  })
}

/**
 * Puente con automations: el servidor MCP Events del daemon entra en la config MCP de
 * OpenCode como `apex` (URL de este proyecto), y cada events.ingest aceptado aquí se le
 * reenvía. Un ping periódico mantiene vivo el daemon mientras el plugin esté cargado (sin
 * él, una automation no podría crearse: OpenCode comprueba el tipo de evento al crearla) y,
 * si el daemon cambió de puerto o token, recarga la entrada MCP.
 */
function registerAutomationsBridge(
  ctx: Plugin.Context,
  daemon: (spawn?: boolean) => Promise<DaemonClient>,
): Effect.Effect<void, never, Scope.Scope> {
  return Effect.gen(function* () {
    const directory = ctx.location.directory
    const warn = (what: string, error: unknown) =>
      console.warn(`[apex.automations] ${what}: ${String((error as Error)?.message ?? error)}`)
    // OpenCode < 2.1 no deja a los plugins tocar la config MCP.
    const mcp = (ctx as { mcp?: Plugin.Context["mcp"] }).mcp
    if (!mcp?.transform) {
      warn("MCP bridge off", "this OpenCode has no ctx.mcp.transform")
      return
    }

    const fetchInfo = () =>
      daemon()
        .then((client) => client.request<McpInfo>("GET", "/v1/mcp"))
        .catch((error) => {
          warn("daemon", error)
          return null
        })
    let info = yield* Effect.promise(fetchInfo)
    let shadowed = false

    yield* mcp.transform((editor) => {
      if (!info) return
      // Un `apex` puesto a mano en la config del usuario manda.
      if (editor.get(MCP_SERVER)) {
        if (!shadowed) warn("MCP bridge off", `an MCP server named "${MCP_SERVER}" is already configured`)
        shadowed = true
        return
      }
      editor.set(MCP_SERVER, mcpConfig(info, directory) as never)
    })

    // Reenvío: el bus es de proceso y lo comparten todos los directorios cargados.
    const forwarding = subscribe<IngestedEvent>("apex:event", (event) => {
      const ingested = event.payload
      if (ingested.location !== directory) return
      void daemon()
        .then((client) =>
          client.request("POST", "/v1/events", {
            directory,
            event: { id: ingested.eventID, source: ingested.source, type: ingested.type, payload: ingested.payload },
          }),
        )
        .catch((error) => warn("forward event", error))
    })
    yield* Effect.addFinalizer(() => Effect.sync(() => forwarding.unsubscribe()))

    yield* Effect.gen(function* () {
      yield* Effect.sleep(`${PING_MS} millis`)
      const next = yield* Effect.promise(fetchInfo)
      if (!next || (next.port === info?.port && next.token === info?.token)) return
      info = next
      yield* mcp.reload()
    }).pipe(Effect.forever, Effect.forkScoped)
  })
}
