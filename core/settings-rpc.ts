/**
 * RPC handlers of the settings page, registered in the apex-ui namespace (rpc-ui.ts, handlers in ui.ts).
 * Contract: docs/SETTINGS.md. Each handler returns a plain object; errors are `{ error, code }`, never throws.
 *
 * - settings.*: core/settings.ts.
 * - callbacks.list / create / delete: thin over the daemon's callback API (core/callbacks-client.ts). The
 *   secret of a callback never passes through here: create refuses it, and the reply carries only the secret
 *   file path.
 * - cred.list: metadata of the stored credentials (publicEntry: no value, password or query string).
 *   Add, edit and remove need the credential form flow (cred.request), not this RPC.
 */

import { getActiveCredStore, publicEntry } from "./cred.js"
import { callbacksPort, type CallbacksPort } from "./callbacks-client.js"
import { createSettings, type SettingsDeps, type SettingsService } from "./settings.js"
import { phrase } from "./speaking.js"
import { PHRASES_ES } from "./text/config-text.js"

export interface SettingsRpcOptions extends SettingsDeps {
  readonly directory: string
  readonly version: string
  /** Injected in tests. Default: callbacksPort over the apex daemon. */
  readonly callbacks?: CallbacksPort
  /** Injected in tests. Default: the active credential store. */
  readonly credentials?: () => { entries: () => unknown[] } | null
}

export interface SettingsRpcHandlers {
  readonly handlers: Record<string, (input: any) => Promise<Record<string, unknown>>>
  readonly settings: SettingsService
}

const CALLBACK_CREATE_FIELDS = new Set(["name", "verify", "header", "encoding", "tokenIn", "public", "ttlDays"])

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null
}

export function createSettingsRpc(options: SettingsRpcOptions): SettingsRpcHandlers {
  const settings = createSettings(options)
  const port = options.callbacks ?? callbacksPort({ version: options.version })
  const credentials = options.credentials ?? (() => getActiveCredStore())

  const handlers: Record<string, (input: any) => Promise<Record<string, unknown>>> = {
    "settings.schema": async () => settings.schema(),
    // The version is the plugin's own: the settings page shows it in its overview.
    "settings.get": async (input) => ({ ...(await settings.get(input ?? {})), version: options.version }),
    "settings.set": async (input) => settings.set(input ?? {}),
    "settings.confirm": async (input) => settings.confirm(input ?? {}),
    "settings.cancel": async (input) => settings.cancel(input ?? {}),
    "settings.migrate": async (input) => settings.migrate(input ?? {}),
    "settings.explain": async () => {
      const view = await settings.explain()
      const told = (text: string): string => phrase(PHRASES_ES, text)
      return { ...view, ignored: view.ignored.map((item) => ({ ...item, layer: told(item.layer), reason: told(item.reason) })) }
    },

    "callbacks.list": async () => {
      try {
        return { callbacks: await port.list(options.directory) }
      } catch (error) {
        return { error: error instanceof Error ? error.message : String(error), code: "daemon" }
      }
    },
    "callbacks.create": async (input) => {
      const source = (input ?? {}) as Record<string, unknown>
      if ("secret" in source) return { error: "secrets are not accepted here: the daemon generates them", code: "secret" }
      const name = text(source.name)
      if (!name) return { error: "missing name", code: "invalid" }
      const fields = Object.fromEntries(Object.entries(source).filter(([key, value]) => CALLBACK_CREATE_FIELDS.has(key) && value !== undefined))
      try {
        return (await port.create({ directory: options.directory, ...fields, name } as never)) as unknown as Record<string, unknown>
      } catch (error) {
        return { error: error instanceof Error ? error.message : String(error), code: "daemon" }
      }
    },
    "callbacks.delete": async (input) => {
      const idOrName = text(input?.idOrName)
      if (!idOrName) return { error: "missing idOrName", code: "invalid" }
      try {
        return (await port.remove(options.directory, idOrName)) as unknown as Record<string, unknown>
      } catch (error) {
        return { error: error instanceof Error ? error.message : String(error), code: "daemon" }
      }
    },

    "cred.list": async () => {
      const store = credentials()
      if (!store) return { entries: [], note: "no credential store is open" }
      return { entries: store.entries().map((entry) => publicEntry(entry as never)) }
    },
  }
  return { handlers, settings }
}
