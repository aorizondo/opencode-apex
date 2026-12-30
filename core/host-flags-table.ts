/**
 * The table of OpenCode `experimental.*` flags apex proposes (2.4.42, docs/HOST-FLAGS.md). One file holds the policy: the value, a short
 * reason (English and Spanish), the apex module that makes an "off" flag redundant, and the OpenCode versions that know the flag.
 * Nothing else in apex names a flag value.
 *
 * Evidence for `since` and `lastSeen` (the OpenCode source, `packages/schema/src/config/flag.ts`, the `registry` object and its
 * `optInOnly` set, read per release tag; checked on the tags v2.2.6 … v2.7.0 that exist in the local OpenCode repository):
 *  - `since`: the first release tag whose registry has the flag. Every row matches its first tag.
 *  - `lastSeen`: "latest" when the 2.7.0 registry still has the flag; otherwise the last release that did. The 2.6.7 registry no
 *    longer has idle_compaction, env_secrets, codemode_wait and identity_status (last seen 2.6.6). The 2.7.0 registry no longer has
 *    no_project, subagent_join, compaction_jobs and codemode_shell_timeout (last seen 2.6.7). Why they went (stable, renamed or
 *    deleted) cannot be read from the source here, so for such a host apex writes nothing for them.
 *  - `optInOnly`: from the registry's `optInOnly` set (2.7.0: todo, model_speeds; 2.6.6 also had idle_compaction, env_secrets,
 *    codemode_wait). The flag is off in every build unless named, so a `false` changes nothing.
 * apex 2.5 needs OpenCode 2.7.0 or later (`MIN_HOST_VERSION`, core/compat.ts). A flag is written only when the host version is
 * KNOWN and inside [since, lastSeen]. Rows whose lastSeen is below 2.7.0 stay for hosts that still ran them; apex does not
 * support those hosts.
 */

import { compareVersions } from "./compat.js"

/**
 * The apex module a flag belongs to. A `value: false` flag is turned off only while that module really runs (its work makes the flag
 * redundant). A `value: true` flag is wanted only while the module runs: `machines`, the one flag apex turns on by itself (2.5.1).
 */
export type FlagModule = "plan" | "compaction" | "memory" | "credInject" | "swarm" | "machines"

export interface HostFlagRule {
  readonly name: string
  readonly value: boolean
  readonly reason: { readonly en: string; readonly es: string }
  /** The module the flag belongs to (see FlagModule). */
  readonly module?: FlagModule
  /** First OpenCode release whose registry has the flag. */
  readonly since: string
  /** Last release that knows it, or "latest" (still in the published config schema). */
  readonly lastSeen: string
  readonly optInOnly?: boolean
  /** Proposed only when the person uses this provider and apex can tell reliably (it cannot: never proposed). */
  readonly needs?: "bifrost"
  /** Needs another flag on (the host says so in its description). */
  readonly requires?: string
}

export const HOST_FLAG_RULES: readonly HostFlagRule[] = [
  // ---- on: useful, and apex does not do it ----
  { name: "media_blob", value: true, since: "2.2.6", lastSeen: "latest", reason: { en: "Stores pictures and audio once instead of in every message: a smaller history", es: "Guarda imágenes y audio una sola vez en vez de en cada mensaje: historial más pequeño" } },
  { name: "model_speeds", value: true, since: "2.4.1", lastSeen: "latest", optInOnly: true, reason: { en: "Shows a model's fast and slow tiers as one entry with a speed choice", es: "Muestra los niveles rápido y lento de un modelo como una sola entrada con selector de velocidad" } },
  { name: "session_asset", value: true, since: "2.6.0", lastSeen: "latest", reason: { en: "Lists the pictures, videos, audio and documents of a session in one place", es: "Reúne en un solo sitio las imágenes, vídeos, audios y documentos de una sesión" } },
  { name: "artifacts", value: true, since: "2.2.6", lastSeen: "latest", reason: { en: "Lets the agent publish pages and documents you can open; the plan panel link needs it", es: "Permite al agente publicar páginas y documentos que puedes abrir; el enlace del panel del plan lo necesita" } },
  { name: "full_codemode", value: true, since: "2.3.1", lastSeen: "latest", reason: { en: "Lets the agent run scripts that call several tools in one step", es: "Permite al agente ejecutar scripts que usan varias herramientas en un solo paso" } },
  { name: "codemode_repl", value: true, since: "2.4.6", lastSeen: "latest", requires: "full_codemode", reason: { en: "Keeps the variables of a script alive between runs in a session", es: "Mantiene las variables de un script entre ejecuciones de una sesión" } },
  { name: "codemode_shell_timeout", value: true, since: "2.6.0", lastSeen: "2.6.7", reason: { en: "A command inside a script stops at a time limit and returns what it printed", es: "Un comando dentro de un script se detiene al llegar a un límite de tiempo y devuelve lo que imprimió" } },
  { name: "subagent_join", value: true, since: "2.6.0", lastSeen: "2.6.7", reason: { en: "Subagents can wait for their background commands before they report", es: "Los subagentes pueden esperar a sus comandos en segundo plano antes de informar" } },
  { name: "project_overlay", value: true, since: "2.4.0", lastSeen: "latest", reason: { en: "Loads your personal settings folder for each project from your own config", es: "Carga tu carpeta personal de ajustes de cada proyecto desde tu configuración" } },
  { name: "sqlite_fts", value: true, since: "2.4.0", lastSeen: "latest", reason: { en: "Fast search over the titles and text of your past sessions", es: "Búsqueda rápida en los títulos y el texto de tus sesiones anteriores" } },
  { name: "model_promotions", value: true, since: "2.5.1", lastSeen: "latest", reason: { en: "Shows free and discounted models in the model picker", es: "Muestra los modelos gratis o con descuento en el selector de modelos" } },
  { name: "mcp_apps", value: true, since: "2.5.0", lastSeen: "latest", reason: { en: "Shows the interactive views of MCP servers in Desktop", es: "Muestra en Desktop las vistas interactivas de los servidores MCP" } },
  { name: "console_watches", value: true, since: "2.2.7", lastSeen: "latest", reason: { en: "Wakes sessions when a watched thread, pull request or run changes", es: "Despierta las sesiones cuando cambia un hilo, una pull request o una ejecución vigilados" } },
  { name: "identity_status", value: true, since: "2.6.0", lastSeen: "2.6.6", reason: { en: "Says when a sign-in is needed instead of failing quietly", es: "Avisa cuando hace falta iniciar sesión en vez de fallar en silencio" } },
  { name: "browser_stream_tunnel", value: true, since: "2.4.3", lastSeen: "latest", reason: { en: "Streams the remote browser over one connection: smoother", es: "Transmite el navegador remoto por una sola conexión: más fluido" } },
  { name: "rich_media", value: true, since: "2.4.6", lastSeen: "latest", reason: { en: "Plays videos inline in the terminal app and lets you attach them", es: "Reproduce vídeos en la terminal y permite adjuntarlos" } },
  { name: "sidebar_multi_select", value: true, since: "2.6.0", lastSeen: "latest", reason: { en: "Select several sessions or tabs in the sidebar and act on them together", es: "Selecciona varias sesiones o pestañas en la barra lateral y actúa sobre todas a la vez" } },
  { name: "machines", value: true, since: "2.4.0", lastSeen: "latest", module: "machines", reason: { en: "Lets a path name another machine, as in gpu:/work/file", es: "Permite que una ruta nombre otra máquina, como gpu:/work/archivo" } },
  { name: "no_project", value: true, since: "2.6.0", lastSeen: "2.6.7", reason: { en: "Start Desktop sessions without choosing a project", es: "Permite iniciar sesiones en Desktop sin elegir un proyecto" } },
  // Only for people who use Bifrost. Apex cannot tell reliably (the sign-in lives in OpenCode's own store), so it never proposes it.
  { name: "bifrost", value: true, since: "2.6.0", lastSeen: "latest", needs: "bifrost", reason: { en: "Offers Bifrost as a provider and lists the models of your key", es: "Ofrece Bifrost como proveedor y lista los modelos de tu clave" } },

  // ---- off: apex does it, and only while its module really runs ----
  { name: "todo", value: false, since: "2.2.6", lastSeen: "latest", optInOnly: true, module: "plan", reason: { en: "Apex keeps the task list; OpenCode's own task tool would duplicate it", es: "Apex mantiene la lista de tareas; la herramienta de OpenCode la duplicaría" } },
  { name: "idle_compaction", value: false, since: "2.6.0", lastSeen: "2.6.6", optInOnly: true, module: "compaction", reason: { en: "Apex summarises idle sessions itself", es: "Apex resume por su cuenta las sesiones inactivas" } },
  { name: "compaction_jobs", value: false, since: "2.4.2", lastSeen: "2.6.7", module: "compaction", reason: { en: "Apex's compaction already carries the open work into the summary", es: "La compactación de Apex ya lleva el trabajo abierto al resumen" } },
  { name: "home_memory", value: false, since: "2.4.0", lastSeen: "latest", module: "memory", reason: { en: "Apex keeps your memory, also when it lives in OpenCode's folder; OpenCode's own memory would write and inject it twice", es: "Apex guarda tu memoria, también cuando vive en la carpeta de OpenCode; la memoria propia de OpenCode la escribiría e inyectaría dos veces" } },
  { name: "env_secrets", value: false, since: "2.5.1", lastSeen: "2.6.6", optInOnly: true, module: "credInject", reason: { en: "Apex puts your credentials into commands and hides them from output", es: "Apex pone tus credenciales en los comandos y las oculta de la salida" } },
  { name: "codemode_agents", value: false, since: "2.4.3", lastSeen: "latest", module: "swarm", reason: { en: "Apex's agent team already starts subagents from scripts", es: "El equipo de agentes de Apex ya lanza subagentes desde scripts" } },
  { name: "codemode_wait", value: false, since: "2.6.0", lastSeen: "2.6.6", optInOnly: true, module: "swarm", reason: { en: "Apex's agent team already waits for its subagents", es: "El equipo de agentes de Apex ya espera a sus subagentes" } },
]

/** Keys OpenCode marks as deprecated in `experimental` (2.6.x `ConfigExperimental.Info`): ignored by the host. */
export const DEPRECATED_HOST_FLAGS: readonly string[] = ["portable_shell_scanner", "codemode_vm", "session_tools"]

export type KnowledgeState = "known" | "too-old" | "removed" | "unknown-host"

/** Does a host of this version know the rule's flag? Unknown version: never (nothing is written blind). */
export function hostKnows(rule: HostFlagRule, hostVersion: string | undefined): KnowledgeState {
  if (compareVersions(hostVersion, "0.0.0") === undefined) return "unknown-host"
  if ((compareVersions(hostVersion, rule.since) ?? -1) < 0) return "too-old"
  if (rule.lastSeen !== "latest" && (compareVersions(hostVersion, rule.lastSeen) ?? 1) > 0) return "removed"
  return "known"
}
