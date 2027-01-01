/**
 * Permisos dinámicos (grants): apex recuerda lo que la persona concede con «una vez» y lo que
 * el advisor permite, como permisos ESTRECHOS y duraderos, y los aplica en `permission.evaluate`
 * (ask → allow) para no volver a preguntar lo mismo.
 *
 * Por qué no el «siempre» de OpenCode: guarda patrones demasiado amplios (shell `rm *`,
 * `pkill *`, external_directory `/*`). Un grant nunca es más ancho que lo que cubre su patrón:
 *   - shell: el comando exacto, o `<cmd> *` solo para lectura pura con argumentos simples
 *     (ver READONLY_CMDS y GIT_READONLY). Nunca destructivo, nunca con comillas, `$`, `*`,
 *     metacaracteres ni un fichero con nombre de secreto.
 *   - external_directory: la RAÍZ DEL PROYECTO (ancestro con `.git`) o, si no la hay, el
 *     directorio exacto. Nunca la raíz que sea el directorio de la sesión o un ancestro suyo.
 *   - read/edit/write/patch: el FICHERO exacto (FILE_GRANT_SCOPE, cambiable a "project").
 *   - webfetch: el origen `https://host/*`, o la URL exacta si el host es local o privado.
 *   - Cualquier otra acción (MCP, task, skill, doom_loop, question, apex_*): nunca.
 *
 * Todo recurso con `*` se rechaza, salvo el `<dir>/*` final de external_directory.
 * Los enlaces simbólicos se comprueban por su ruta real.
 *
 * El store es un JSON por proyecto bajo `<stateDirectory>/apex/grants/`, escrito bajo bloqueo
 * (si el bloqueo no se consigue, la escritura se salta) y con escritura atómica. Varias
 * instancias de apex comparten el store: cada evaluación relee el fichero si cambió.
 *
 * El bus de OpenCode es global: cada instancia ve las peticiones de todas las carpetas. Por eso
 * `permission.asked/replied` se filtran por directorio (isForeignEvent) y el mapa de peticiones
 * pendientes es de proceso: la primera instancia que trata un `replied` lo retira y crea el grant.
 * `permission.evaluate` sí se llama una vez por petición.
 *
 * Solo se pasa `ask` → `allow`. Un deny nunca se toca, ni un `ask` forzado (core/forced-ask.ts),
 * ni un comando opaco (con `metadata.reason`). Ninguna tool del modelo crea ni borra grants.
 */

import { createHash, randomUUID } from "node:crypto"
import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from "node:fs"
import { acquireLock, writeAtomic } from "./grants-io.js"
import { commandArgument } from "./command-args.js"
import { homedir } from "node:os"
import { isAbsolute, join, posix } from "node:path"
import { Effect, Stream } from "effect"
import type { Scope } from "effect"
import type { Plugin } from "@opencode/plugin/effect"
import type { GrantsConfig } from "./config.js"
import { configDirectory, readServerPassword, resolveServerEndpoint, stateDirectory } from "./server-endpoint.js"
import { claimForInstance } from "./event-claim.js"
import { bump, flushStats, markUncovered, readStats, renderStats, requestKey, statsFile, takeUncovered } from "./grants-stats.js"
import { cleanupAlwaysRules } from "./grants-saved.js"
import { RECORD_EVENT_TYPES, recordFile, recordPermissionEvent, type RecordOptions, type SessionKind } from "./permission-record.js"
import { isAdvisorSession } from "./advisor-session.js"
import { ADVISOR_AGENT_ID } from "./advisor-agent.js"
import { memoryForkRoot } from "./memory-fork.js"
import { pluginLog } from "./plugin-log.js"
import { sayHidden } from "./hidden-messages.js"
import { isForcedAsk, markForcedAsk, wasForced } from "./forced-ask.js"
import { riskOf } from "./advisor-risk.js"
import { isOneUse, riskMarkOf } from "./risk-mark.js"
import { isForeignEvent } from "../events.js"
import { personSay, sayN } from "./speaking.js"
import { EN, ES } from "./text/grants-text.js"
import { commandText, speaking } from "./language.js"

const say = personSay(EN, ES)

export type GrantSource = "user" | "advisor"

export interface Grant {
  readonly id: string
  readonly action: string
  readonly pattern: string
  readonly source: GrantSource
  readonly createdAt: number
  lastUsedAt: number
  /** Milisegundos epoch. `NO_EXPIRY` = sin caducidad (ttlDays 0). */
  expiresAt: number
  hits: number
  readonly sessionID?: string
  readonly agent?: string
  /**
   * webfetch only: the HTTP methods the grant covers. Approving a GET or HEAD stores `["GET", "HEAD"]`; a person's
   * approval of another method stores that one. Absent, in a stored grant: GET and HEAD.
   */
  readonly methods?: readonly string[]
}

/** Grant nuevo, antes de tener id y fechas. */
export interface NewGrant {
  readonly action: string
  readonly pattern: string
  readonly source: GrantSource
  readonly sessionID?: string
  readonly agent?: string
  readonly methods?: readonly string[]
}

/** Rutas y entorno que usa la derivación. Inyectable en tests. */
export interface GrantPaths {
  /** HOME (lexical y real): ni ellos ni un padre suyo se conceden. */
  readonly homes: readonly string[]
  /** Directorio del plugin: base de rutas relativas si no hay sesión. */
  readonly cwd?: string
  /** Directorio de la sesión: base de rutas relativas, y su raíz nunca se concede. */
  readonly sessionDir?: string
  /** Directorios que nunca se conceden: ni ellos, ni nada dentro, ni nada que los contenga. */
  readonly sensitive: readonly string[]
  /** Raíz del repo (ancestro con `.git`) de un directorio, o undefined. */
  readonly rootOf?: (dir: string) => string | undefined
  /** Ruta real (enlaces resueltos), o undefined si no existe. */
  readonly realpath?: (path: string) => string | undefined
}

export const NO_EXPIRY = Number.MAX_SAFE_INTEGER
/** Start of the id of a `grants.allow` entry of the config. Stored grants have a UUID. */
const ALLOW_ID = "allow:"
const DAY_MS = 24 * 60 * 60 * 1000
const HOUR_MS = 60 * 60 * 1000
/** Un acierto solo reescribe el store si el último uso tiene más de esto. */
const TOUCH_WRITE_MS = HOUR_MS
const LOCK_WAIT_MS = 5000

/**
 * Alcance de las acciones de fichero. "file": el fichero exacto (por defecto, decisión del mantenedor).
 * "project": la raíz del proyecto del fichero, como external_directory. Cambiar aquí basta.
 */
export const FILE_GRANT_SCOPE: "file" | "project" = "file"

/** Acciones de fichero que pueden conceder un grant. */
const FILE_ACTIONS = new Set(["read", "edit", "write", "patch"])
/** Acciones que pueden conceder un grant (todo lo demás, nunca). */
const GRANTABLE = new Set(["shell", "external_directory", "webfetch", ...FILE_ACTIONS])

/** Argumento «simple»: sin comillas, `\`, `$`, `~` ni `*`. Solo así se generaliza un comando. */
const SIMPLE_ARG = /^[A-Za-z0-9_@%+=:,./-]+$/
/** Nombres que parecen secretos: nunca se conceden por `<cmd> *`, ni como fichero. */
const SECRET_NAME = /^\.env|\.pem$|\.key$|\.p12$|\.pfx$|\.kdbx$|^id_|^credentials|^\.netrc$|^\.npmrc$|^\.pypirc$|^\.git-credentials$/

// ---------------------------------------------------------------------------
// Rutas
// ---------------------------------------------------------------------------

const trimSlash = (path: string): string => (path.length > 1 ? path.replace(/\/+$/, "") : path)

/** `child` es `parent` o está dentro de él, comparando por segmentos (`/a/bc` no está en `/a/b`). */
export function isWithin(child: string, parent: string): boolean {
  if (child === parent) return true
  return child.startsWith(parent.endsWith("/") ? parent : `${parent}/`)
}

/** Raíz de proyecto: el directorio más cercano (él incluido) que contiene `.git`. */
export function findProjectRoot(dir: string): string | undefined {
  let current = dir
  while (current !== "/" && current.length > 0) {
    if (existsSync(join(current, ".git"))) return current
    current = posix.dirname(current)
  }
  return undefined
}

/**
 * Ruta real, o undefined si no existe. Un enlace simbólico colgado da "/" (inaccesible): no
 * puede llevar a un destino que todavía no existe.
 */
export function realpathSafe(path: string): string | undefined {
  try {
    return realpathSync(path)
  } catch {
    try {
      return lstatSync(path).isSymbolicLink() ? "/" : undefined
    } catch {
      return undefined
    }
  }
}

/** Rutas reales del entorno: OpenCode, apex, caché, HOME y las claves SSH/cloud (también por su ruta real). */
export function defaultGrantPaths(
  cwd?: string,
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
  rootOf: (dir: string) => string | undefined = findProjectRoot,
  realpath: (path: string) => string | undefined = realpathSafe,
): GrantPaths {
  const xdgConfig = env.XDG_CONFIG_HOME && env.XDG_CONFIG_HOME.length > 0 ? env.XDG_CONFIG_HOME : join(home, ".config")
  const xdgData = env.XDG_DATA_HOME && env.XDG_DATA_HOME.length > 0 ? env.XDG_DATA_HOME : join(home, ".local", "share")
  const xdgCache = env.XDG_CACHE_HOME && env.XDG_CACHE_HOME.length > 0 ? env.XDG_CACHE_HOME : join(home, ".cache")
  const claudeConfig = env.CLAUDE_CONFIG_DIR && env.CLAUDE_CONFIG_DIR.length > 0 ? [env.CLAUDE_CONFIG_DIR] : []
  const lexical = [
    configDirectory(env, home),
    join(home, ".config", "opencode"),
    join(home, ".local", "share", "opencode"),
    join(xdgData, "opencode"),
    stateDirectory(env, home),
    join(home, ".local", "state", "opencode"),
    join(xdgCache, "opencode"),
    join(home, ".cache", "opencode"),
    join(home, ".ssh"),
    join(home, ".gnupg"),
    join(home, ".aws"),
    join(home, ".kube"),
    "/etc",
    // Claude Code: ajustes y hooks, y su instalación (los binarios están en versions/).
    join(home, ".claude"),
    ...claudeConfig,
    join(xdgConfig, "claude"),
    join(home, ".config", "claude"),
    join(home, ".local", "share", "claude"),
    join(xdgData, "claude"),
    join(home, ".local", "bin"),
    // Autoarranque y configuración de git, que se ejecutan o cargan solos.
    join(home, ".config", "systemd"),
    join(xdgConfig, "systemd"),
    join(home, ".config", "autostart"),
    join(xdgConfig, "autostart"),
    join(home, ".config", "git"),
    join(xdgConfig, "git"),
    // Runtimes y gestores de paquetes: lo que hay dentro se ejecuta.
    join(home, ".npm"),
    join(home, ".bun"),
    join(home, ".cargo"),
    join(home, ".rustup"),
    join(home, ".nvm"),
    join(home, ".deno"),
    join(home, ".local", "lib"),
    join(home, ".pyenv"),
    // Caché entera (también la de XDG, no solo la de OpenCode).
    xdgCache,
    join(home, ".cache"),
    // Sistema: el subárbol completo. /srv y /data no van aquí: tienen proyectos.
    "/usr",
    "/bin",
    "/sbin",
    "/lib",
    "/lib32",
    "/lib64",
    "/libx32",
    "/opt",
    "/boot",
    "/var/lib",
    "/var/spool/cron",
  ].map((path) => trimSlash(posix.normalize(path)))
  // "/" como ruta real (enlace colgado) dejaría todo el disco como sensible o como HOME: se descarta.
  const usable = (p: string | undefined): p is string => p !== undefined && p !== "/"
  const sensitive = [...new Set([...lexical, ...lexical.map((p) => realpath(p)).filter(usable)])]
  const homeLexical = trimSlash(posix.normalize(home))
  const homeReal = realpath(homeLexical)
  const homes = [...new Set([homeLexical, ...(homeReal && usable(homeReal) ? [homeReal] : [])])]
  return {
    homes,
    ...(cwd ? { cwd } : {}),
    sensitive,
    rootOf,
    realpath,
  }
}

/** Mismas rutas, con el directorio de una sesión concreta (base de las rutas relativas). */
export function withSession(paths: GrantPaths, directory: string): GrantPaths {
  return { ...paths, cwd: directory, sessionDir: directory }
}

const realOf = (path: string, paths: GrantPaths): string => paths.realpath?.(path) ?? path

/**
 * ¿Un directorio se puede conceder? Absoluto, fuera de `/` y de primer nivel, sin `..` ni `.git`,
 * ni el HOME ni un padre suyo, ni sensible, ni dentro de uno sensible, ni con uno dentro.
 */
function validDir(dir: string, paths: GrantPaths): boolean {
  if (!isAbsolute(dir)) return false
  const segments = dir.split("/").filter(Boolean)
  if (segments.length < 2) return false
  if (segments.includes(".git") || segments.includes("..")) return false
  if (paths.homes.some((home) => isWithin(home, dir))) return false
  return !paths.sensitive.some((sensitive) => isWithin(dir, sensitive) || isWithin(sensitive, dir))
}

/** Válido tanto por su ruta escrita como por su ruta real (un enlace no escapa a un sensible). */
function reachable(dir: string, paths: GrantPaths): boolean {
  return validDir(dir, paths) && validDir(realOf(dir, paths), paths)
}

/** ¿La raíz es el directorio de la sesión o un ancestro suyo? Entonces no se concede. */
function coversSession(root: string, paths: GrantPaths): boolean {
  const session = paths.sessionDir
  if (!session) return false
  const realSession = realOf(session, paths)
  const realRoot = realOf(root, paths)
  return isWithin(session, root) || isWithin(realSession, realRoot)
}

/** Patrón de un directorio: la raíz del proyecto si es válida y no es ancestro de la sesión; si no, el directorio exacto. */
function dirPattern(dir: string, paths: GrantPaths): string | undefined {
  if (!reachable(dir, paths)) return undefined
  const root = paths.rootOf?.(dir)
  if (root && reachable(root, paths) && !coversSession(root, paths)) return `${root}/*`
  return `${dir}/*`
}

/** Directorio de un recurso external_directory: `<dir>/*` (o `<dir>`), absoluto y sin `..` ni `*`. */
function externalDir(resource: string): string | undefined {
  const raw = resource.replaceAll("\\", "/")
  const dirForm = raw.endsWith("/*")
  const path = dirForm ? raw.slice(0, -2) : raw
  if (path.includes("*") || path.split("/").includes("..") || !isAbsolute(path)) return undefined
  return trimSlash(posix.normalize(path))
}

/** Ruta absoluta de un recurso de fichero (relativa → sesión o cwd del plugin). */
function fileAbs(resource: string, paths: GrantPaths): string | undefined {
  const raw = resource.replaceAll("\\", "/")
  if (raw.includes("*") || raw.split("/").includes("..")) return undefined
  if (raw.startsWith("/")) return posix.normalize(raw)
  const base = paths.sessionDir ?? paths.cwd
  if (!base || !isAbsolute(base)) return undefined
  return posix.normalize(posix.join(base, raw))
}

function secretName(path: string): boolean {
  return SECRET_NAME.test(posix.basename(path).toLowerCase())
}

function filePattern(resource: string, paths: GrantPaths): string | undefined {
  const path = fileAbs(resource, paths)
  if (!path || path.split("/").includes(".git") || secretName(path)) return undefined
  if (FILE_GRANT_SCOPE === "project") return dirPattern(posix.dirname(path), paths)
  if (!reachable(posix.dirname(path), paths)) return undefined
  const real = realOf(path, paths)
  if (real !== path && (real.split("/").includes(".git") || secretName(real) || !reachable(posix.dirname(real), paths))) return undefined
  return path
}

// ---------------------------------------------------------------------------
// Shell
// ---------------------------------------------------------------------------

/** Lectura pura: se generaliza a `<cmd> *` solo con argumentos simples (SIMPLE_ARG). */
const READONLY_CMDS = new Set([
  "ls", "cat", "head", "tail", "wc", "grep", "cut", "tr", "echo", "printf", "pwd", "which", "whoami", "stat",
  "basename", "dirname", "realpath", "readlink", "cmp", "diff", "sha256sum", "md5sum", "du", "df",
  "test", "true", "false", ":", "cd",
])
/** Subcomandos de git que solo leen: `git <sub> *`, con las reglas de GIT_LONG_OPTIONS. */
const GIT_READONLY = new Set(["status", "log", "diff", "show", "rev-parse", "ls-files", "blame", "describe", "shortlog", "cat-file"])
/** Opciones largas de git permitidas en la generalización. Cualquier otra `--…` → exacto. */
const GIT_LONG_OPTIONS = new Set([
  "--oneline", "--stat", "--name-only", "--name-status", "--short", "--porcelain", "--cached", "--staged",
  "--abbrev-ref", "--show-toplevel", "--graph", "--decorate", "--no-color", "--",
])
/** Shells e intérpretes de envoltorio: ejecutan texto; nunca se conceden. */
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "csh", "tcsh", "fish", "busybox", "toybox"])
const DESTRUCTIVE_CMDS = new Set([
  "rm", "rmdir", "shred", "dd", "mount", "umount", "kill", "pkill", "killall", "reboot", "shutdown", "poweroff",
  "halt", "sudo", "su", "doas", "eval", "exec", "source", ".",
])
const SERVICE_VERBS = new Set(["start", "stop", "restart", "enable", "disable", "mask"])
const DOCKER_VERBS = new Set(["rm", "rmi", "kill", "stop", "prune", "system"])
const GIT_DESTRUCTIVE = new Set(["push", "reset", "clean", "checkout", "restore", "rebase"])
const HTTP_WRITE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"])
/** Envoltorios: el comando real va después. */
const WRAPPERS = new Set([
  "env", "nice", "nohup", "time", "timeout", "xargs", "command", "builtin", "stdbuf", "ionice", "watch", "strace",
  "chroot", "setsid", "unbuffer",
])
/** `find` ejecuta lo que sigue: si ese comando es destructivo o un shell, la búsqueda entera no se concede. */
const EXEC_FLAGS = new Set(["-exec", "-execdir", "-ok", "-okdir"])
/** Palabras clave de shell: no son el comando. */
const KEYWORDS = new Set(["{", "}", "(", ")", "!", "if", "then", "do", "else", "elif", "while", "until"])
/** Redirecciones inocuas (ancladas): se quitan antes de clasificar. */
const INOCUOUS_REDIRECTS = /(?:&>|\d?>>?)\s*\/dev\/null(?=\s|$)|\d?>&\d+(?=\s|$)/g
/** Metacaracteres: con cualquiera, solo vale el comando exacto. */
const META = /[;|&<>`]|\$\(/
/** Separadores de segmento para buscar un destructivo en cualquier posición. */
const SEGMENT_SPLIT = /[;|&<>`(){}\n]|\$\(/

const baseName = (token: string): string => token.slice(token.lastIndexOf("/") + 1)
const positionals = (args: readonly string[]): string[] => args.filter((a) => !a.startsWith("-"))

/** Primer token que es el comando: salta palabras clave, opciones, `VAR=x`, números y envoltorios. */
function commandIndex(tokens: readonly string[]): number {
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i] ?? ""
    if (KEYWORDS.has(token) || token.startsWith("-") || token.includes("=") || /^\d/.test(token)) continue
    if (WRAPPERS.has(baseName(token))) continue
    return i
  }
  return -1
}

/** `git [opciones] <sub> [args]`: el subcomando y si hubo opciones globales antes. */
function gitParts(args: readonly string[]): { sub?: string; rest: string[]; global: boolean } {
  let global = false
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? ""
    if (a === "-C" || a === "-c" || a === "--git-dir" || a === "--work-tree") {
      global = true
      i++
      continue
    }
    if (a.startsWith("-")) {
      global = true
      continue
    }
    return { sub: a, rest: args.slice(i + 1), global }
  }
  return { rest: [], global }
}

function gitDestructive(args: readonly string[]): boolean {
  const { sub, rest } = gitParts(args)
  if (!sub) return false
  if (GIT_DESTRUCTIVE.has(sub) || sub.startsWith("filter-")) return true
  if (sub === "branch" || sub === "tag") return rest.some((a) => a === "-d" || a === "-D" || a === "--delete")
  if (sub === "stash") return rest[0] === "drop" || rest[0] === "clear"
  return false
}

function httpWrites(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? ""
    if (a === "-X" || a === "--request" || a === "--method") {
      if (HTTP_WRITE_METHODS.has((args[i + 1] ?? "").toUpperCase())) return true
      continue
    }
    if (/^-X./.test(a) && HTTP_WRITE_METHODS.has(a.slice(2).toUpperCase())) return true
    if (/^--(request|method)=/.test(a) && HTTP_WRITE_METHODS.has(a.split("=")[1]?.toUpperCase() ?? "")) return true
    if (/^(-d|-F|-T|--data|--form|--upload-file|--post|--body)/.test(a)) return true
  }
  return false
}

function isDestructive(name: string, args: readonly string[]): boolean {
  if (DESTRUCTIVE_CMDS.has(name) || SHELLS.has(name) || name.startsWith("mkfs")) return true
  switch (name) {
    case "chmod":
    case "chown":
      return args.some((a) => a === "--recursive" || /^-[a-zA-Z]*R/.test(a))
    case "systemctl":
    case "service":
      return args.some((a) => SERVICE_VERBS.has(a))
    case "docker":
      return DOCKER_VERBS.has(positionals(args)[0] ?? "")
    case "kubectl":
      return positionals(args)[0] === "delete"
    case "git":
      return gitDestructive(args)
    case "npm":
    case "pnpm":
    case "yarn":
    case "bun":
      return ["publish", "unpublish"].includes(positionals(args)[0] ?? "")
    case "curl":
    case "wget":
      return httpWrites(args)
    case "find":
      return args.some(
        (a, i) =>
          a === "-delete" ||
          (EXEC_FLAGS.has(a) && args.slice(i + 1).some((b) => DESTRUCTIVE_CMDS.has(baseName(b)) || SHELLS.has(baseName(b)))),
      )
    default:
      return false
  }
}

/**
 * Un argumento que parece un fichero secreto por su nombre. Se prueba el token entero, cada trozo
 * tras un `=` (`--from-file=.env`) y cada uno sin una letra de opción inicial (`-f.env`).
 */
function secretArg(arg: string): boolean {
  const pieces = [arg, ...arg.split("=")]
  return pieces.some((piece) =>
    [piece, piece.replace(/^-[A-Za-z]/, "")].some((candidate) => SECRET_NAME.test(baseName(candidate).toLowerCase())),
  )
}

/**
 * `grep` y `diff` que recorren directorios o leen con `-r`: no se generalizan (leerían el árbol
 * entero, secretos incluidos). Cubre `-r`, `-R`, grupos cortos con `r`/`R`, `--recursive`,
 * `--dereference-recursive`, `-d recurse` y `--directories=recurse`.
 */
function recursiveArg(args: readonly string[]): boolean {
  return args.some(
    (a, i) =>
      a === "--recursive" ||
      a === "--dereference-recursive" ||
      a.startsWith("--directories=recurse") ||
      (a === "recurse" && args[i - 1] === "-d") ||
      (/^-[^-]/.test(a) && /[rR]/.test(a.slice(1))),
  )
}

type ShellVerdict = { kind: "destructive" } | { kind: "readonly"; prefix: string } | { kind: "exact" }

/**
 * Clasifica UNA línea de shell. Antes se quitan las redirecciones inocuas y las comillas, `\`
 * (para que `\rm`, `"rm"` y `r''m` cuenten como `rm`). Un destructivo en cualquier segmento, o
 * un nombre de comando con `$`, lo vuelve destructivo.
 */
function classifyCommand(orig: string): ShellVerdict {
  const noRedir = orig.replace(INOCUOUS_REDIRECTS, " ").replace(/\s+/g, " ").trim()
  const clean = noRedir.replace(/[\\'"]/g, "").replace(/\s+/g, " ").trim()
  for (const segment of clean.split(SEGMENT_SPLIT)) {
    const words = segment.trim().split(" ").filter(Boolean)
    const at = commandIndex(words)
    if (at < 0) continue
    const word = words[at] ?? ""
    if (word.includes("$") || isDestructive(baseName(word), words.slice(at + 1))) return { kind: "destructive" }
    // Envoltorio (`timeout -s KILL 5 rm x`, `xargs -a f rm`): el comando real puede ir en cualquier posición.
    const wrapped = words.slice(0, at + 1).some((w) => WRAPPERS.has(baseName(w)))
    if (wrapped && words.some((w) => DESTRUCTIVE_CMDS.has(baseName(w)) || SHELLS.has(baseName(w)))) return { kind: "destructive" }
  }
  if (clean.length === 0 || META.test(clean)) return { kind: "exact" }
  const tokens = noRedir.split(" ").filter(Boolean)
  const idx = commandIndex(tokens)
  if (idx < 0) return { kind: "exact" }
  const cmd = tokens[idx] ?? ""
  const name = baseName(cmd)
  const args = tokens.slice(idx + 1)
  // Solo el nombre desnudo como primera palabra: `/tmp/x/ls` o `{ ls` no son el `ls` de confianza.
  if (idx !== 0 || cmd.includes("/")) return { kind: "exact" }
  const simpleArgs = args.every((a) => SIMPLE_ARG.test(a) && !secretArg(a))
  if (name === "git") {
    const { sub, global } = gitParts(args)
    if (!sub || global || !GIT_READONLY.has(sub) || !simpleArgs) return { kind: "exact" }
    if (args.some((a) => a.startsWith("--") && !GIT_LONG_OPTIONS.has(a))) return { kind: "exact" }
    return { kind: "readonly", prefix: `git ${sub}` }
  }
  if (!READONLY_CMDS.has(name) || !simpleArgs) return { kind: "exact" }
  if ((name === "grep" || name === "diff") && recursiveArg(args)) return { kind: "exact" }
  return { kind: "readonly", prefix: name }
}

/**
 * Patrón de un comando de shell. Destructivo → undefined. Solo lectura con argumentos simples →
 * `<cmd> *`. Resto → el comando exacto. Bloque de varias líneas: undefined si alguna línea es
 * destructiva; si no, el bloque exacto. Cualquier `*` → undefined.
 */
export function shellPattern(raw: string): string | undefined {
  if (raw.includes("*")) return undefined
  const parts = raw
    .split(/[\r\n]+/)
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter((line) => line.length > 0)
  if (parts.length === 0) return undefined
  if (parts.length > 1) {
    if (parts.some((line) => classifyCommand(line).kind === "destructive")) return undefined
    return parts.join("\n")
  }
  const command = parts[0] ?? ""
  const verdict = classifyCommand(command)
  if (verdict.kind === "destructive") return undefined
  if (verdict.kind === "readonly") return `${verdict.prefix} *`
  return command
}

// ---------------------------------------------------------------------------
// webfetch
// ---------------------------------------------------------------------------

/** Host local o privado: loopback, RFC1918, link-local, ULA, nombres internos. */
export function isLocalHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, "")
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".internal") || h.endsWith(".local")) return true
  // Cualquier literal de IP (v4 o v6, también `::ffff:…` y los 100.64.0.0/10): nunca se concede el origen entero.
  return h.includes(":") || /^\d+\.\d+\.\d+\.\d+$/.test(h)
}

/** Origen de una URL http(s): `https://host/*`; la URL exacta si el host es local o privado. */
function urlPattern(resource: string): string | undefined {
  try {
    const url = new URL(resource)
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined
    return isLocalHost(url.hostname) ? resource : `${url.origin}/*`
  } catch {
    return undefined
  }
}

/** Methods that only read: the only ones an advisor allow may turn into a webfetch grant, and what a GET approval covers. */
export const WEBFETCH_READ_METHODS: readonly string[] = ["GET", "HEAD"]

/**
 * HTTP method of a webfetch request, from its metadata. Code Mode `fetch` always sends `{ method, url }`
 * (OpenCode codemode/fetch.ts); image and video generation send `{ url }` only and fetch with GET, as
 * OpenCode's own `display` defaults a missing method to GET.
 */
export function webfetchMethod(metadata: Record<string, unknown> | undefined): string {
  const method = metadata?.method
  return typeof method === "string" && method.trim().length > 0 ? method.trim().toUpperCase() : "GET"
}

/**
 * Methods a webfetch grant covers, or undefined for any method. A stored grant without `methods` is from before they were
 * written for that source: what was approved then is unknown, so it counts as GET/HEAD. A `grants.allow` entry of the
 * config (not stored, id `allow:<n>`) covers any method.
 */
export function grantMethods(grant: Pick<Grant, "action" | "methods"> & { readonly id?: string }): readonly string[] | undefined {
  if (grant.action !== "webfetch") return undefined
  if (grant.methods) return grant.methods
  return grant.id?.startsWith(ALLOW_ID) ? undefined : WEBFETCH_READ_METHODS
}

// ---------------------------------------------------------------------------
// Derivación y cobertura
// ---------------------------------------------------------------------------

/**
 * Patrón que concedería un recurso, o undefined si no se concede. Solo acciones de GRANTABLE;
 * cualquier `*` fuera del `<dir>/*` final de external_directory se rechaza.
 */
export function derivePattern(action: string, resource: string, paths: GrantPaths = defaultGrantPaths()): string | undefined {
  if (!resource || !GRANTABLE.has(action)) return undefined
  if (action === "external_directory") {
    const dir = externalDir(resource)
    if (!dir || dir.split("/").includes(".git")) return undefined
    return dirPattern(dir, paths)
  }
  if (resource.includes("*")) return undefined
  if (action === "shell") return shellPattern(resource)
  if (action === "webfetch") return urlPattern(resource)
  return filePattern(resource, paths)
}

/**
 * ¿El grant cubre este recurso de esta acción? `method` is the webfetch request's method (see `webfetchMethod`); a
 * grant limited to some methods never covers a request whose method is unknown.
 */
export function covers(grant: Grant, action: string, resource: string, paths: GrantPaths = defaultGrantPaths(), method?: string): boolean {
  if (grant.action !== action || !GRANTABLE.has(action)) return false
  const methods = grantMethods(grant)
  if (methods && (method === undefined || !methods.includes(method.toUpperCase()))) return false
  if (action !== "external_directory") return derivePattern(action, resource, paths) === grant.pattern
  if (!grant.pattern.endsWith("/*")) return false
  const dir = externalDir(resource)
  if (!dir || !reachable(dir, paths)) return false
  const root = grant.pattern.slice(0, -2)
  if (!reachable(root, paths)) return false
  return isWithin(dir, root) && isWithin(realOf(dir, paths), realOf(root, paths))
}

/**
 * Grants que cubren TODOS los recursos (uno por recurso), o undefined si alguno no está cubierto.
 * Cobertura parcial no es allow.
 */
export function matchGrants(
  grants: readonly Grant[],
  action: string,
  resources: readonly string[],
  paths: GrantPaths = defaultGrantPaths(),
  method?: string,
): Grant[] | undefined {
  if (resources.length === 0) return undefined
  const used = new Map<string, Grant>()
  for (const resource of resources) {
    const grant = grants.find((g) => covers(g, action, resource, paths, method))
    if (!grant) return undefined
    used.set(grant.id, grant)
  }
  return [...used.values()]
}

export function allCovered(grants: readonly Grant[], action: string, resources: readonly string[], paths?: GrantPaths, method?: string): boolean {
  return matchGrants(grants, action, resources, paths, method) !== undefined
}

export interface GrantOrigin {
  readonly source: GrantSource
  readonly sessionID?: string
  readonly agent?: string
  /** El evento trae `metadata.reason` (comando opaco): nunca se concede. */
  readonly opaque?: boolean
  /** webfetch: the request's method (GET when absent). The grant covers only it, or GET and HEAD for either of them. */
  readonly method?: string
}

/**
 * Grants nuevos para una concesión de una sola vez: uno por recurso, todos o ninguno. Undefined
 * si algún recurso no se puede conceder o el comando es opaco.
 */
export function grantsFromOnce(action: string, resources: readonly string[], paths: GrantPaths, origin: GrantOrigin): NewGrant[] | undefined {
  if (resources.length === 0 || origin.opaque) return undefined
  // An advisor allow of a webfetch covers only reads: a POST, PUT, PATCH or DELETE is asked again every time.
  const method = (origin.method ?? "GET").toUpperCase()
  const reads = WEBFETCH_READ_METHODS.includes(method)
  if (action === "webfetch" && origin.source === "advisor" && !reads) return undefined
  const out: NewGrant[] = []
  for (const resource of resources) {
    const pattern = derivePattern(action, resource, paths)
    if (pattern === undefined) return undefined
    if (!out.some((g) => g.pattern === pattern)) {
      out.push({
        action,
        pattern,
        source: origin.source,
        ...(origin.sessionID ? { sessionID: origin.sessionID } : {}),
        ...(origin.agent ? { agent: origin.agent } : {}),
        ...(action === "webfetch" ? { methods: reads ? WEBFETCH_READ_METHODS : [method] } : {}),
      })
    }
  }
  return out
}

/** Respuesta de la persona: solo «una vez» concede, y nunca si la petición fue forzada. */
export function grantsForReply(reply: unknown, asked: AskedRequest, paths: GrantPaths): NewGrant[] | undefined {
  // «Siempre» también crea los grants estrechos; lo amplio que guardó OpenCode se limpia aparte (onAlways).
  if ((reply !== "once" && reply !== "always") || asked.blocked) return undefined
  return grantsFromOnce(asked.action, asked.resources, paths, {
    source: "user",
    sessionID: asked.sessionID,
    opaque: asked.opaque,
    ...(asked.method ? { method: asked.method } : {}),
  })
}

// ---------------------------------------------------------------------------
// Store por proyecto
// ---------------------------------------------------------------------------

export interface GrantFile {
  readonly version: 1
  readonly project: string
  readonly grants: Grant[]
}
/** Estado que usan las lecturas y escrituras del store. */
export interface GrantStore {
  grants: Grant[]
}

export function grantsDirectory(base: string = stateDirectory()): string {
  return join(base, "apex", "grants")
}

/** Fichero del store de un proyecto. La clave es el projectID o el directorio de la sesión. */
export function grantsFile(projectKey: string, base: string = stateDirectory()): string {
  const hash = createHash("sha256").update(projectKey).digest("hex").slice(0, 16)
  return join(grantsDirectory(base), `${hash}.json`)
}

function isGrant(value: unknown): value is Grant {
  if (typeof value !== "object" || value === null) return false
  const g = value as Record<string, unknown>
  return (
    typeof g.id === "string" &&
    typeof g.action === "string" &&
    typeof g.pattern === "string" &&
    (g.source === "user" || g.source === "advisor") &&
    typeof g.createdAt === "number" &&
    typeof g.lastUsedAt === "number" &&
    typeof g.expiresAt === "number" &&
    typeof g.hits === "number" &&
    (g.methods === undefined || (Array.isArray(g.methods) && g.methods.every((m) => typeof m === "string")))
  )
}

/**
 * Lista del fichero; vacía si no existe o está corrupto (se avisa en el log). Los campos antiguos
 * `touched` y `touchedBy` (versiones previas) se ignoran y se quitan al siguiente escribir.
 */
export function readGrantFile(file: string): GrantStore & { project?: string } {
  if (!existsSync(file)) return { grants: [] }
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<GrantFile>
    const grants = Array.isArray(raw.grants) ? raw.grants.filter(isGrant) : []
    return { ...(typeof raw.project === "string" ? { project: raw.project } : {}), grants }
  } catch (error) {
    console.error(`[apex.grants] could not read ${file}, ignored: ${String(error)}`)
    return { grants: [] }
  }
}

/**
 * Cambia la lista del proyecto bajo bloqueo: relee lo que hay AHORA (otra instancia pudo
 * escribir), aplica `change` y escribe. Devuelve el estado nuevo, o undefined si no se pudo
 * bloquear (nada se escribe: así un grant revocado no vuelve por una copia vieja).
 */
export function updateGrantFile(
  file: string,
  project: string,
  change: (current: GrantStore, now: number) => GrantStore,
  now: number = Date.now(),
  waitMs: number = LOCK_WAIT_MS,
): GrantStore | undefined {
  const release = acquireLock(file, waitMs)
  if (!release) {
    console.warn(`[apex.grants] store busy at ${file}; not written`)
    return undefined
  }
  try {
    const next = change({ grants: readGrantFile(file).grants }, now)
    const body: GrantFile = { version: 1, project, grants: next.grants }
    writeAtomic(file, `${JSON.stringify(body, null, 2)}\n`)
    return next
  } finally {
    release()
  }
}

/** Cambia solo los grants del proyecto. */
export function mutateGrantFile(
  file: string,
  project: string,
  change: (grants: Grant[], now: number) => Grant[],
  now: number = Date.now(),
  waitMs: number = LOCK_WAIT_MS,
): Grant[] | undefined {
  return updateGrantFile(file, project, (current, at) => ({ grants: change(current.grants, at) }), now, waitMs)?.grants
}

/** Caducidad para un grant creado o usado en `now`. ttlDays 0 = sin caducidad. */
export function expiresFrom(now: number, ttlDays: number): number {
  return ttlDays <= 0 ? NO_EXPIRY : now + ttlDays * DAY_MS
}

/** What the advisor allowed lasts this long from its creation, whatever `grants.ttlDays` says. Using it does not extend it. */
export const ADVISOR_GRANT_MS = DAY_MS

/** When a grant of this source ends, if it is approved (or used) now. An advisor grant counts from its creation. */
function endOf(grant: Pick<Grant, "source" | "createdAt">, now: number, ttlDays: number): number {
  const sliding = expiresFrom(now, ttlDays)
  return grant.source === "advisor" ? Math.min(sliding, grant.createdAt + ADVISOR_GRANT_MS) : sliding
}

/**
 * Grants vivos. Con `ttlDays > 0` la caducidad se limita a `now + ttl` al leer, así que un
 * `NO_EXPIRY` creado con ttl 0 deja de ser eterno si luego se configura una caducidad. An advisor grant, also one stored
 * before the 24 h limit, ends ADVISOR_GRANT_MS after its creation.
 */
export function liveGrants(grants: readonly Grant[], now: number, ttlDays = 0): Grant[] {
  return grants
    .map((g) => {
      const end = endOf(g, now, ttlDays)
      return g.expiresAt > end ? { ...g, expiresAt: end } : g
    })
    .filter((g) => g.expiresAt > now)
}

/** Expulsa lo menos usado (menos hits, luego el más antiguo en uso) hasta el tope. Mantiene el orden. */
export function capGrants(grants: readonly Grant[], maxPerProject: number): Grant[] {
  if (grants.length <= maxPerProject) return [...grants]
  const victims = [...grants]
    .sort((a, b) => a.hits - b.hits || a.lastUsedAt - b.lastUsedAt)
    .slice(0, grants.length - maxPerProject)
  const drop = new Set(victims.map((g) => g.id))
  return grants.filter((g) => !drop.has(g.id))
}

/** Caducidad deslizante: cada uso alarga la vida hasta `ttlDays` desde ahora. Not for an advisor grant. */
export function touchGrant(grant: Grant, now: number, ttlDays: number): Grant {
  grant.lastUsedAt = now
  grant.hits += 1
  grant.expiresAt = grant.source === "advisor" ? Math.min(grant.expiresAt, endOf(grant, now, ttlDays)) : Math.max(grant.expiresAt, expiresFrom(now, ttlDays))
  return grant
}

/**
 * Añade grants. Sin duplicados por (action, pattern): si ya existe, solo alarga su caducidad.
 * Descarta los caducados y aplica el tope por proyecto. An advisor allow never extends anything; the person's approval of
 * what the advisor had allowed replaces that grant with one of theirs.
 */
export function addGrants(
  list: readonly Grant[],
  candidates: readonly NewGrant[],
  now: number,
  options: { ttlDays: number; maxPerProject: number },
): Grant[] {
  const next = liveGrants(list, now, options.ttlDays).map((g) => ({ ...g }))
  for (const candidate of candidates) {
    // Same methods too: a GET/HEAD grant must not swallow one for another method, or the reverse.
    const sameMethods = (g: Grant) => (grantMethods(g) ?? []).join(",") === (grantMethods(candidate) ?? []).join(",")
    const existing = next.find((g) => g.action === candidate.action && g.pattern === candidate.pattern && sameMethods(g))
    if (existing && candidate.source === "advisor") continue
    if (existing?.source === "user") {
      existing.expiresAt = Math.max(existing.expiresAt, expiresFrom(now, options.ttlDays))
      continue
    }
    if (existing) next.splice(next.indexOf(existing), 1)
    next.push({
      id: randomUUID(),
      action: candidate.action,
      pattern: candidate.pattern,
      source: candidate.source,
      createdAt: now,
      lastUsedAt: now,
      expiresAt: endOf({ source: candidate.source, createdAt: now }, now, options.ttlDays),
      hits: 0,
      ...(candidate.sessionID ? { sessionID: candidate.sessionID } : {}),
      ...(candidate.agent ? { agent: candidate.agent } : {}),
      ...(candidate.methods ? { methods: candidate.methods } : {}),
    })
  }
  return capGrants(next, options.maxPerProject)
}

/** Quita el grant cuyo id empieza por `prefix`. Solo si el prefijo identifica uno. */
export function revokeGrant(list: readonly Grant[], prefix: string): { next: Grant[]; removed?: Grant } {
  const hits = list.filter((g) => g.id.startsWith(prefix))
  if (prefix.length === 0 || hits.length !== 1) return { next: [...list] }
  const removed = hits[0]
  return { next: list.filter((g) => g !== removed), ...(removed ? { removed } : {}) }
}

// ---------------------------------------------------------------------------
// Sesiones y claves de proyecto
// ---------------------------------------------------------------------------

export interface SessionInfo {
  /** Clave del store: projectID, o el directorio si no hay proyecto con git. */
  readonly key: string
  /** Directorio de la sesión. */
  readonly directory: string
  /** projectID tal cual lo da OpenCode (incluido `global`): la API de reglas guardadas lo pide así. */
  readonly projectID?: string
}

/**
 * Clave y directorio de una sesión. `global` (OpenCode lo usa para directorios sin git) y un
 * projectID ausente caen a la clave por directorio.
 */
export function projectKeyFromInfo(info: { projectID?: unknown; directory?: unknown }, fallbackDir: string): SessionInfo {
  const directory = typeof info.directory === "string" && info.directory.length > 0 ? info.directory : fallbackDir
  const id = typeof info.projectID === "string" ? info.projectID : ""
  const key = id.length > 0 && id !== "global" ? `project:${id}` : directory
  return { key, directory, ...(id.length > 0 ? { projectID: id } : {}) }
}

const sessionCache = new Map<string, SessionInfo>()

async function sessionInfoFor(ctx: Plugin.Context, sessionID: string): Promise<SessionInfo> {
  const known = sessionCache.get(sessionID)
  if (known) return known
  const fallback = ctx.location?.directory ?? process.cwd()
  let info: SessionInfo = { key: fallback, directory: fallback }
  try {
    const raw = (await Effect.runPromise(ctx.session.get({ sessionID: sessionID as never }))) as {
      projectID?: unknown
      directory?: unknown
    }
    info = projectKeyFromInfo(raw, fallback)
  } catch {
    // Sesión desconocida: vale el directorio del plugin.
  }
  if (sessionCache.size >= 500) sessionCache.clear()
  sessionCache.set(sessionID, info)
  return info
}

/** Known kinds; `unknown` only for UNKNOWN_KIND_MS, so a session that cannot be read is not asked again for each request. */
const kindCache = new Map<string, { kind: SessionKind; until: number }>()
/** Lookups in flight: parallel requests of one session share one `session.get`. */
const kindLookups = new Map<string, Promise<SessionKind>>()
const UNKNOWN_KIND_MS = 30_000

async function lookupSessionKind(ctx: Plugin.Context, sessionID: string): Promise<SessionKind> {
  try {
    if (isAdvisorSession(sessionID)) return "helper"
    const raw = (await Effect.runPromise(ctx.session.get({ sessionID: sessionID as never }))) as
      | { parentID?: unknown; metadata?: Record<string, unknown> }
      | undefined
    const meta = raw?.metadata
    if (meta?.apexAdvisorFor !== undefined || meta?.apexLibrarian !== undefined || meta?.apexCall !== undefined) return "helper"
    if (typeof raw?.parentID === "string" && raw.parentID) return "child"
    return raw ? "root" : "unknown"
  } catch {
    return "unknown"
  }
}

/**
 * Kind of a session for the permission record: an apex helper (advisor, librarian, call), a child (has a parent) or a root.
 * One `session.get` per session, shared while in flight and cached; `unknown` when it cannot be read (cached briefly).
 */
export function sessionKindFor(ctx: Plugin.Context, sessionID: string, now: number = Date.now()): Promise<SessionKind> {
  const known = kindCache.get(sessionID)
  if (known && (known.kind !== "unknown" || now < known.until)) return Promise.resolve(known.kind)
  const pending = kindLookups.get(sessionID)
  if (pending) return pending
  const lookup = lookupSessionKind(ctx, sessionID)
    .then((kind) => {
      if (kindCache.size >= 500) kindCache.clear()
      kindCache.set(sessionID, { kind, until: Date.now() + UNKNOWN_KIND_MS })
      return kind
    })
    .finally(() => kindLookups.delete(sessionID))
  kindLookups.set(sessionID, lookup)
  return lookup
}

/** Olvida la sesión movida: su proyecto o directorio pudo cambiar. */
export function forgetSession(sessionID: string): void {
  sessionCache.delete(sessionID)
}

/** `session.moved` de otro directorio no cuenta; el de aquí olvida la clave cacheada. */
export function handleSessionMoved(event: { type: string; data?: unknown }): string | undefined {
  if (event.type !== "session.moved") return undefined
  const sessionID = (event.data as { sessionID?: unknown } | undefined)?.sessionID
  if (typeof sessionID !== "string") return undefined
  forgetSession(sessionID)
  return sessionID
}

// ---------------------------------------------------------------------------
// Hook permission.evaluate
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Perfil seguro y lista de la configuración
// ---------------------------------------------------------------------------

/** Tests del proyecto que aprueba el perfil con `grants.profileTests` (opt-in), solo en estas formas exactas. */
export const TEST_COMMANDS: ReadonlySet<string> = new Set([
  "npm test",
  "npm run test",
  "bun test",
  "bun run test",
  "pnpm test",
  "yarn test",
  "pytest",
  "go test ./...",
  "cargo test",
])

export interface AllowEntry {
  readonly action: string
  readonly pattern: string
}

/**
 * Valida la lista `grants.allow` de la configuración con las reglas de siempre: acción concedible,
 * sin bare wildcard, y el patrón debe ser exactamente lo que apex derivaría para él (nada destructivo,
 * sensible ni fuera de la lista). Las válidas salen como grants de origen usuario, sin caducidad.
 */
export function validateAllowList(
  entries: readonly AllowEntry[],
  paths: GrantPaths,
): { valid: Grant[]; rejected: { entry: AllowEntry; reason: string }[] } {
  const valid: Grant[] = []
  const rejected: { entry: AllowEntry; reason: string }[] = []
  entries.forEach((entry, index) => {
    const reject = (reason: string) => rejected.push({ entry, reason })
    if (!GRANTABLE.has(entry.action)) return reject("action not grantable")
    const pattern = entry.pattern.trim()
    if (pattern === "" || pattern === "*") return reject("bare wildcard")
    let ok: boolean
    if (entry.action === "shell" && pattern.endsWith(" *")) {
      const base = pattern.slice(0, -2)
      ok = !base.includes("*") && derivePattern("shell", `${base} x`, paths) === pattern
    } else if (entry.action === "webfetch" && pattern.endsWith("/*")) {
      // Origen `https://host/*`: solo si apex lo derivaría así (un host local o privado solo admite la URL exacta).
      const origin = pattern.slice(0, -2)
      ok = !origin.includes("*") && urlPattern(origin) === pattern
    } else if (entry.action === "external_directory") {
      ok = pattern.endsWith("/*") && derivePattern(entry.action, pattern, paths) === pattern
    } else {
      ok = !pattern.includes("*") && derivePattern(entry.action, pattern, paths) === pattern
    }
    if (!ok) return reject("not a rule apex would grant (destructive, sensitive or off the list)")
    valid.push({ id: `${ALLOW_ID}${index}`, action: entry.action, pattern, source: "user", createdAt: 0, lastUsedAt: 0, expiresAt: NO_EXPIRY, hits: 0 })
  })
  return { valid, rejected }
}

/** Proyecto del que cuelgan los recursos de la sesión: su raíz con `.git` (o el propio directorio de la sesión). */
function projectRootOf(paths: GrantPaths): string | undefined {
  if (!paths.sessionDir) return undefined
  return paths.rootOf?.(paths.sessionDir) ?? paths.sessionDir
}

/** Claves de git que hacen que ejecute otra cosa: fsmonitor, diff/merge externos, filtros, textconv, pager, comandos. */
const GIT_RISKY = /fsmonitor|external|textconv|filter\.|pager|command/i
const gitRiskCache = new Map<string, { stamp: string; risky: boolean }>()

/** ¿Este fichero contiene una de esas claves? Cacheado por mtime y tamaño; ante un error, sí (lado seguro). */
function riskyGitFile(file: string): boolean {
  if (!existsSync(file)) return false
  try {
    const info = statSync(file)
    const stamp = `${info.mtimeMs}:${info.size}`
    const hit = gitRiskCache.get(file)
    if (hit && hit.stamp === stamp) return hit.risky
    const risky = GIT_RISKY.test(readFileSync(file, "utf8"))
    gitRiskCache.set(file, { stamp, risky })
    return risky
  } catch {
    return true
  }
}

/** ¿El repo de `root` puede hacer que git ejecute comandos? Entonces el perfil no aprueba sus lecturas. */
export function gitConfigRisky(root: string): boolean {
  return [join(root, ".git", "config"), join(root, ".gitattributes"), join(root, ".git", "info", "attributes")].some(riskyGitFile)
}

const PROFILE_REFUSED_ROOTS = /^\/(proc|sys|dev)(\/|$)/

/** Una ruta ya absoluta: dentro de la raíz del proyecto, fuera de sensibles y de `.git`, /proc, /sys y /dev. */
function insideProject(abs: string, root: string, paths: GrantPaths): boolean {
  if (PROFILE_REFUSED_ROOTS.test(abs) || !isWithin(abs, root) || abs.split("/").includes(".git")) return false
  if (paths.sensitive.some((sensitive) => isWithin(abs, sensitive) || isWithin(sensitive, abs))) return false
  return isWithin(realOf(abs, paths), realOf(root, paths))
}

/**
 * Argumentos de un comando de lectura: las rutas (relativas a la sesión o absolutas) deben quedar
 * dentro de la raíz del proyecto. `~` y `$` no se aprueban; `cd` sin argumentos (va a HOME) tampoco.
 */
function pathArgsInside(command: string, root: string, paths: GrantPaths): boolean {
  const [name = "", ...words] = command.split(" ")
  if (name === "cd" && words.length === 0) return false
  for (const word of words) {
    if (word.includes("$") || word.startsWith("~")) return false
    const value = word.startsWith("-") && word.includes("=") ? word.slice(word.indexOf("=") + 1) : word
    if (!value.startsWith("/") && !value.startsWith(".") && !value.includes("/")) continue
    const abs = value.startsWith("/") ? posix.normalize(value) : posix.normalize(posix.join(paths.sessionDir ?? root, value))
    if (!insideProject(abs, root, paths)) return false
  }
  return true
}

/** Lectura de shell que el perfil aprueba: rutas dentro del proyecto y, para git, un repo sin claves peligrosas. */
function profileReadAllowed(pattern: string, command: string, paths: GrantPaths): boolean {
  const root = projectRootOf(paths)
  if (!root) return false
  if (pattern.startsWith("git ") && gitConfigRisky(root)) return false
  return pathArgsInside(command, root, paths)
}

/**
 * Lo que el perfil aprueba sin grant guardado, para TODOS los recursos o ninguno:
 *   - shell de lectura (`<cmd> *`, la misma clasificación que los grants) con rutas dentro del proyecto;
 *   - los tests de TEST_COMMANDS, solo si `tests` (opt-in, `grants.profileTests`); sin seguimiento;
 *   - la lista `grants.allow` de la configuración (ya validada).
 * El perfil no mira la razón del guard ni los asks forzados: eso lo decide el llamador.
 */
export function profileAllows(event: EvaluationEvent, paths: GrantPaths, opts: { tests?: boolean; allow: readonly Grant[] }): boolean {
  if (event.resources.length === 0) return false
  return event.resources.every((resource) => {
    if (event.action === "shell") {
      const command = resource.replace(/\s+/g, " ").trim()
      if (opts.tests === true && TEST_COMMANDS.has(command)) return true
      const pattern = derivePattern("shell", resource, paths)
      if (pattern !== undefined && pattern.endsWith(" *") && profileReadAllowed(pattern, command, paths)) return true
    }
    return opts.allow.some((grant) => covers(grant, event.action, resource, paths))
  })
}

/**
 * «Siempre» de OpenCode: ¿la regla guardada es peligrosa, es decir, apex no la concedería tal cual?
 * Solo se miran shell y external_directory; el resto (MCP, ficheros, webfetch, task…) es elección
 * explícita de la persona y se conserva.
 *   - shell: un bare wildcard, o lo que apex derivaría no es la misma regla (`rm *`, `sed *`,
 *     `sort *`…). `<cmd> *` se compara con `<cmd> x`.
 *   - external_directory: un bare wildcard, una carpeta que no apex derivaría (`/*`, `/workspace/*`),
 *     o una carpeta que contiene o es la sesión (`/workspace/x` guardado como `/workspace/*`).
 */
export function isDangerousSavedRule(action: string, resource: string, paths: GrantPaths): boolean {
  if (action !== "shell" && action !== "external_directory") return false
  if (resource.trim() === "*") return true
  if (action === "shell") {
    const generated = resource.endsWith(" *") ? derivePattern("shell", `${resource.slice(0, -2)} x`, paths) : derivePattern("shell", resource, paths)
    return generated !== resource
  }
  if (derivePattern(action, resource, paths) !== resource) return true
  const dir = externalDir(resource)
  return dir !== undefined && coversSession(dir, paths)
}

export interface EvaluationEvent {
  sessionID: string
  agent?: string
  action: string
  resources: readonly string[]
  metadata?: Record<string, unknown>
  /** Origen de la llamada (`{ type, messageID, id }`): el id identifica la petición entre el hook y el bus. */
  source?: unknown
  effect: "allow" | "deny" | "ask"
  message?: string
}

const STORE_ACTIONS = new Set(["edit", "write", "patch", "shell"])
/** Fragmentos que delatan el store o el estado de apex/OpenCode (además de su ruta real). */
// Nunca `.local/state` a secas: en un servidor con XDG_STATE_HOME ahí, casi cualquier lectura de logs
// acabaría en deny. El store se protege por su ruta real (storeRoots) y por estos fragmentos.
const STORE_PATTERNS = [/(^|\/)apex\/+grants/, /XDG_STATE_HOME/]
const STORE_MESSAGE = "⛔ apex.grants: the grants store is managed by the person only (/apex-grants)"

/** ¿La evaluación toca el store de grants (o el estado de apex)? Un agente no lo escribe ni lo lee por shell. */
export function touchesGrantStore(event: Pick<EvaluationEvent, "action" | "resources">, storeRoots: readonly string[]): boolean {
  if (!STORE_ACTIONS.has(event.action)) return false
  return event.resources.some((resource) => {
    const path = resource.replaceAll("\\", "/")
    return storeRoots.some((root) => path.includes(root)) || STORE_PATTERNS.some((pattern) => pattern.test(path))
  })
}

/**
 * Evaluaciones que no se conceden: sesiones del advisor y copias de memoria. Función pura: el
 * que llama aporta los datos.
 */
export function isIgnoredEvaluation(flags: { agent?: string; advisorSession: boolean; memoryCopy: boolean }): boolean {
  return flags.agent === ADVISOR_AGENT_ID || flags.advisorSession || flags.memoryCopy
}

/**
 * Aplica los grants a un evento: solo ask → allow, y solo si todo lo pedido está cubierto, el ask
 * no es forzado y no hay comando opaco. Devuelve los grants usados, o undefined si no cambió nada.
 */
export function applyGrantsToEvent(event: EvaluationEvent, grants: readonly Grant[], paths: GrantPaths): Grant[] | undefined {
  if (event.effect !== "ask" || isForcedAsk(event) || event.metadata?.reason) return undefined
  const method = event.action === "webfetch" ? webfetchMethod(event.metadata) : undefined
  const matched = matchGrants(grants, event.action, event.resources, paths, method)
  if (!matched) return undefined
  event.effect = "allow"
  return matched
}

/**
 * The grants the person made for exactly these resources, or none when one of them has no such grant. A wider one
 * (`git log *`, `https://host/*`, the root of a project for one of its folders) is apex's generalisation of their answer, not
 * their answer.
 */
export function personsExactGrants(grants: readonly Grant[], action: string, resources: readonly string[]): Grant[] {
  const own = grants.filter((grant) => grant.source === "user" && grant.action === action)
  const exact = resources.map((resource) => own.filter((grant) => grant.pattern === resource.trim()))
  return exact.every((found) => found.length > 0) ? exact.flat() : []
}

/** Caché de lecturas del store por fichero, validada por mtime y tamaño (varias instancias escriben). */
const readCache = new Map<string, { stamp: string; store: GrantStore }>()

function readStoreCached(file: string): GrantStore {
  if (!existsSync(file)) return { grants: [] }
  const info = statSync(file)
  const stamp = `${info.mtimeMs}:${info.size}`
  const hit = readCache.get(file)
  if (hit && hit.stamp === stamp) return hit.store
  const read = readGrantFile(file)
  const store = { grants: read.grants }
  readCache.set(file, { stamp, store })
  return store
}

export interface HookOptions {
  readonly paths: GrantPaths
  readonly storeRoots: readonly string[]
  readonly sessionFor: (sessionID: string) => Promise<SessionInfo>
  readonly ttlDays: number
  readonly base?: string
  /** Perfil seguro (ver profileAllows). `enabled: false` lo apaga; `allow` es la lista ya validada. */
  /** `tests`: aprueba los tests de TEST_COMMANDS sin grant (opt-in, `grants.profileTests`). */
  readonly profile: { readonly enabled: boolean; readonly tests?: boolean; readonly allow: readonly Grant[] }
}

/** Hook de `permission.evaluate`: ask → allow si los grants lo cubren. Nunca toca un deny. */
export async function evaluateWithGrants(
  event: EvaluationEvent,
  opts: HookOptions,
  isAdvisorSessionFn: (sessionID: string) => boolean,
  isMemoryCopy: (sessionID: string) => Promise<boolean>,
): Promise<void> {
  if (touchesGrantStore(event, opts.storeRoots)) {
    if (event.effect !== "deny") {
      event.effect = "deny"
      event.message = STORE_MESSAGE
    }
    return
  }
  // Comando opaco con el guard en report: el ask no lo baja ningún grant, y se marca para que el alta
  // de «una vez» que llegue por el bus tampoco lo conceda (permission.asked no trae la razón).
  if (event.effect === "ask" && event.metadata?.reason) {
    markForcedAsk(event)
    return
  }
  if (event.effect !== "ask" || isForcedAsk(event)) return
  if (isIgnoredEvaluation({ agent: event.agent, advisorSession: isAdvisorSessionFn(event.sessionID), memoryCopy: await isMemoryCopy(event.sessionID) })) return
  const session = await opts.sessionFor(event.sessionID)
  const paths = withSession(opts.paths, session.directory)
  const file = grantsFile(session.key, opts.base)
  const statsPath = statsFile(grantsDirectory(opts.base))
  const now = Date.now()
  const store = readStoreCached(file)
  // A risk class that only the person answers: neither the profile, nor what the advisor allowed, nor a grant wider than
  // this very request may answer for them.
  const personOnly = riskMarkOf(event)?.route === "person"
  // 1) Grants guardados: lo que la persona ya concedió (o el advisor permitió).
  // What needs the person's own words (core/advisor-risk.ts), or goes out or reads secrets: an earlier allow of the advisor was for that one call.
  const all = liveGrants(store.grants, now, opts.ttlDays)
  const advised = all.some((grant) => grant.source === "advisor") && !isOneUse(event) && riskOf(event) === undefined
  const live = all.filter((grant) => grant.source === "user" || advised)
  const grants = personOnly ? personsExactGrants(live, event.action, event.resources) : live
  const used = grants.length > 0 ? applyGrantsToEvent(event, grants, paths) : undefined
  if (used) {
    pluginLog("info", `[apex.grants] ${event.action} allowed by grant (${used.map((g) => g.pattern).join(", ")})`)
    bump(statsPath, session.key, "grants", now)
    // Un acierto solo escribe si el último uso tiene más de una hora: no hay un lock por petición.
    const stale = new Set(used.filter((g) => now - g.lastUsedAt > TOUCH_WRITE_MS).map((g) => g.id))
    if (stale.size > 0) {
      mutateGrantFile(file, session.key, (list, at) => list.map((g) => (stale.has(g.id) ? touchGrant(g, at, opts.ttlDays) : g)).filter((g) => g.expiresAt > at), now)
    }
    return
  }
  // 2) Perfil seguro: lo que apex permite de serie. No se guarda como grant.
  if (!personOnly && opts.profile.enabled && profileAllows(event, paths, { tests: opts.profile.tests === true, allow: opts.profile.allow })) {
    event.effect = "allow"
    pluginLog("info", `[apex.grants] ${event.action} allowed by profile (${event.resources.join(", ")})`)
    bump(statsPath, session.key, "profile", now)
    return
  }
  // 3) Lo que no cubre nada: pasa al advisor o a la persona. Se cuenta para el contador por nivel.
  bump(statsPath, session.key, "uncovered", now)
  markUncovered(requestKey(event.sessionID, event.source, event.action, event.resources), now)
}

// ---------------------------------------------------------------------------
// Altas: persona (bus) y advisor
// ---------------------------------------------------------------------------

/** Pendientes de respuesta: de PROCESO (el bus es global y las instancias se recargan). */
export interface AskedRequest {
  readonly sessionID: string
  readonly action: string
  readonly resources: string[]
  /** Petición forzada (guard o choque) o comando opaco: no crea grant aunque se conceda una vez. */
  readonly blocked: boolean
  readonly opaque: boolean
  /** webfetch: the method asked for (see `webfetchMethod`). */
  readonly method?: string
  /** Patrones que OpenCode guardaría con «siempre» (campo `save` del permission.asked). */
  readonly save: readonly string[]
  /** Clave de la petición (ver requestKey), para casarla con lo que vio el hook. */
  readonly key: string
}
const PENDING_KEY = Symbol.for("apex.grants.asked.v1")
const PENDING_MAX = 200

function pendingRequests(): Map<string, AskedRequest> {
  const holder = globalThis as Record<symbol, Map<string, AskedRequest> | undefined>
  return (holder[PENDING_KEY] ??= new Map())
}

export function rememberAsked(id: string, asked: AskedRequest): void {
  const map = pendingRequests()
  if (!map.has(id) && map.size >= PENDING_MAX) {
    const oldest = map.keys().next()
    if (!oldest.done) map.delete(oldest.value)
  }
  map.set(id, asked)
}

/** Retira la petición pendiente: la primera instancia que la trata la reclama; las demás no ven nada. */
export function takeAsked(id: string): AskedRequest | undefined {
  const map = pendingRequests()
  const asked = map.get(id)
  map.delete(id)
  return asked
}

export interface BusOptions {
  readonly directory: string
  readonly fromUser: boolean
  readonly ttlDays: number
  readonly maxPerProject: number
  readonly paths: GrantPaths
  readonly sessionFor: (sessionID: string) => Promise<SessionInfo>
  readonly base?: string
  /**
   * «Siempre» de la persona: limpia de las reglas que guardó OpenCode las peligrosas, y avisa.
   * Inyectable en tests; en el plugin lo implementa registerGrants (HTTP + sayHidden).
   */
  readonly onAlways?: (info: {
    readonly sessionID: string
    readonly projectID?: string
    readonly action: string
    readonly patterns: readonly string[]
    readonly resources: readonly string[]
    readonly paths: GrantPaths
  }) => Promise<void>
}

/**
 * Trata un evento del bus `permission.asked` / `permission.replied`. Descarta los de otro
 * directorio. «Una vez» de la persona crea grants; la petición se retira al responder, así que
 * con varias instancias solo una da el alta. Una petición forzada (guard, choque) o un comando
 * opaco no crea grant.
 */
export async function handlePermissionEvent(
  event: { type: string; data?: unknown; location?: { directory?: string } | null },
  opts: BusOptions,
): Promise<void> {
  if (!opts.fromUser) return
  if (isForeignEvent(event, opts.directory)) return
  const data = (event.data ?? {}) as Record<string, unknown>
  const statsPath = statsFile(grantsDirectory(opts.base))
  if (event.type === "permission.asked") {
    const id = typeof data.id === "string" ? data.id : ""
    const sessionID = typeof data.sessionID === "string" ? data.sessionID : ""
    const action = typeof data.action === "string" ? data.action : ""
    const resources = Array.isArray(data.resources) ? data.resources.filter((r): r is string => typeof r === "string") : []
    if (!id || !sessionID || !action) return
    const opaque = Boolean((data.metadata as { reason?: unknown } | undefined)?.reason)
    const blocked = opaque || wasForced(sessionID, action, resources)
    const save = Array.isArray(data.save) ? data.save.filter((p): p is string => typeof p === "string") : []
    const key = requestKey(sessionID, data.source, action, resources)
    const method = action === "webfetch" ? { method: webfetchMethod(data.metadata as Record<string, unknown> | undefined) } : {}
    rememberAsked(id, { sessionID, action, resources, blocked, opaque, ...method, save, key })
    // El contador lo cuenta una sola instancia del bus (el bus es global).
    if (claimForInstance(event, "grants.stats")) {
      const session = await opts.sessionFor(sessionID)
      const now = Date.now()
      bump(statsPath, session.key, "user", now)
      if (takeUncovered(key, now)) bump(statsPath, session.key, "matched", now)
    }
    return
  }
  if (event.type !== "permission.replied") return
  // Una sola instancia trata cada respuesta: alta de grants, «siempre» y contador.
  if (!claimForInstance(event, "grants.replied")) return
  const requestID = typeof data.requestID === "string" ? data.requestID : ""
  const asked = takeAsked(requestID)
  if (!asked) return
  const session = await opts.sessionFor(asked.sessionID)
  const paths = withSession(opts.paths, session.directory)
  const reply = data.reply
  if (reply === "once" || reply === "always" || reply === "reject") bump(statsPath, session.key, reply, Date.now())
  const grants = grantsForReply(reply, asked, paths)
  if (grants) {
    const file = grantsFile(session.key, opts.base)
    const saved = mutateGrantFile(file, session.key, (list, now) => addGrants(list, grants, now, { ttlDays: opts.ttlDays, maxPerProject: opts.maxPerProject }))
    const how = reply === "always" ? "always" : "once"
    if (saved) pluginLog("info", `[apex.grants] granted by the person (${how}): ${grants.map((g) => `${g.action} ${g.pattern}`).join("; ")}`)
  }
  if (reply === "always" && !asked.blocked && asked.save.length > 0 && opts.onAlways) {
    // Sin esperar: la limpieza reintenta y espera a que OpenCode guarde las reglas; no retrasa el bus.
    const onAlways = opts.onAlways
    void Promise.resolve()
      .then(() =>
        onAlways({
          sessionID: asked.sessionID,
          projectID: session.projectID,
          action: asked.action,
          patterns: asked.save,
          resources: asked.resources,
          paths,
        }),
      )
      .catch((error: unknown) => pluginLog("warn", `[apex.grants] cleanup of 'always' failed: ${String(error)}`))
  }
}

/** El advisor permitió: alta con source advisor si todo se puede conceder. Nunca lanza. */
export async function recordAdvisorGrant(
  ctx: Plugin.Context,
  event: { sessionID: string; agent?: string; action: string; resources: readonly string[]; metadata?: Record<string, unknown> },
  config: GrantsConfig,
): Promise<void> {
  try {
    if (isForcedAsk(event) || isOneUse(event) || riskOf(event) !== undefined) return
    const session = await sessionInfoFor(ctx, event.sessionID)
    const paths = withSession(defaultGrantPaths(session.directory), session.directory)
    const grants = grantsFromOnce(event.action, event.resources, paths, {
      source: "advisor",
      sessionID: event.sessionID,
      ...(event.agent ? { agent: event.agent } : {}),
      opaque: Boolean(event.metadata?.reason),
      ...(event.action === "webfetch" ? { method: webfetchMethod(event.metadata) } : {}),
    })
    if (!grants) return
    const saved = mutateGrantFile(grantsFile(session.key), session.key, (list, now) =>
      addGrants(list, grants, now, { ttlDays: config.ttlDays, maxPerProject: config.maxPerProject }),
    )
    if (saved) pluginLog("info", `[apex.grants] granted by advisor: ${grants.map((g) => `${g.action} ${g.pattern}`).join("; ")}`)
  } catch (error) {
    console.error(`[apex.grants] could not record advisor grant: ${String(error)}`)
  }
}

// ---------------------------------------------------------------------------
// Comando /apex-grants
// ---------------------------------------------------------------------------

function renderGrantList(grants: readonly Grant[], now: number, ttlDays: number): string {
  const live = liveGrants(grants, now, ttlDays)
  if (live.length === 0) return say("none")
  const rows = live.map((g) =>
    say("row", {
      id: g.id.slice(0, 8),
      action: g.action.padEnd(18),
      pattern: grantMethods(g) ? `${g.pattern} (${grantMethods(g)?.join("/")})` : g.pattern,
      origin: say(g.source === "user" ? "person" : "advisor"),
      hits: g.hits,
      until: g.expiresAt >= NO_EXPIRY ? say("never") : new Date(g.expiresAt).toISOString().slice(0, 10),
    }),
  )
  return [say("head", { n: live.length }), ...rows, "", say("foot")].join("\n")
}

async function grantsCommand(ctx: Plugin.Context, input: { sessionID?: unknown; prompt?: unknown }, config: GrantsConfig, base?: string): Promise<void> {
  const sessionID = String(input.sessionID ?? "")
  const words = commandArgument(input.prompt, "apex-grants").split(" ").filter(Boolean)
  const session = await sessionInfoFor(ctx, sessionID)
  const file = grantsFile(session.key, base)
  const now = Date.now()
  const sub = words[0] ?? "list"
  let reply: string
  if (sub === "revoke") {
    const outcome: { removed?: Grant } = {}
    const saved = mutateGrantFile(
      file,
      session.key,
      (list) => {
        const result = revokeGrant(list, words[1] ?? "")
        if (result.removed) outcome.removed = result.removed
        return result.next
      },
      now,
    )
    const removed = outcome.removed
    reply =
      saved === undefined
        ? say("busy")
        : removed
          ? say("revoked", { action: removed.action, pattern: removed.pattern })
          : say("unknown")
  } else if (sub === "clear") {
    // Borra los grants del proyecto y también las definiciones de tests anotadas (de todas las raíces): el perfil vuelve a aprobar los tests.
    const before = liveGrants(readGrantFile(file).grants, now, config.ttlDays).length
    const saved = updateGrantFile(file, session.key, () => ({ grants: [] }), now)
    reply = saved === undefined ? say("busy") : sayN(say, "cleared", before)
  } else if (sub === "stats") {
    const statsPath = statsFile(grantsDirectory(base))
    flushStats(statsPath, now, { force: true })
    reply = renderStats(readStats(statsPath), session.key, now, 7)
  } else if (sub === "list") {
    reply = renderGrantList(readGrantFile(file).grants, now, config.ttlDays)
  } else {
    reply = say("usage")
  }
  await sayHidden(ctx, sessionID, reply)
}

// ---------------------------------------------------------------------------
// Registro
// ---------------------------------------------------------------------------

/** Llamadas HTTP del plugin a su propio servidor (Basic `opencode:<password>`), leyendo el cuerpo. */
function serverRequest(ctx: Plugin.Context): { get(path: string): Promise<unknown | undefined>; del(path: string): Promise<boolean> } {
  const call = async (method: "GET" | "DELETE", path: string): Promise<{ ok: boolean; body?: unknown }> => {
    const endpoint = resolveServerEndpoint({ directory: ctx.location?.directory ?? process.cwd() })
    const password = readServerPassword(endpoint.auth.password)
    if (!endpoint.baseUrl || !password) return { ok: false }
    try {
      const response = await fetch(`${endpoint.baseUrl.replace(/\/+$/, "")}${path}`, {
        method,
        headers: { authorization: `Basic ${Buffer.from(`${endpoint.auth.username}:${password}`).toString("base64")}` },
        signal: AbortSignal.timeout(5000),
      })
      if (!response.ok) return { ok: false }
      return method === "GET" ? { ok: true, body: await response.json() } : { ok: true }
    } catch {
      return { ok: false }
    }
  }
  return {
    get: async (path) => {
      const result = await call("GET", path)
      return result.ok ? result.body : undefined
    },
    del: async (path) => (await call("DELETE", path)).ok,
  }
}

/** «Siempre» de la persona: limpia las reglas peligrosas que OpenCode guardó en esa respuesta, y avisa. */
function alwaysHandler(ctx: Plugin.Context): NonNullable<BusOptions["onAlways"]> {
  const server = serverRequest(ctx)
  return async (info) => {
    if (!info.projectID) {
      pluginLog("warn", "[apex.grants] 'always' without projectID: saved rules not cleaned")
      return
    }
    const result = await cleanupAlwaysRules({
      projectID: info.projectID,
      action: info.action,
      patterns: info.patterns,
      list: (projectID) => server.get(`/api/permission/saved?projectID=${encodeURIComponent(projectID)}`),
      remove: (id) => server.del(`/api/permission/saved/${encodeURIComponent(id)}`),
      isDangerous: (action, resource) => isDangerousSavedRule(action, resource, info.paths),
      wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    })
    pluginLog("info", `[apex.grants] 'always' (${info.action}): removed ${result.removed.length}, kept ${result.kept.length}`)
    if (result.removed.length === 0) return
    // Automatic cleanup, not a reply to the person: no bubble. The broad rule goes to the plugin log only.
    pluginLog("info", `[apex.grants] removed the broad saved rule '${result.removed.join("', '")}'`)
  }
}

export function registerGrants(
  ctx: Plugin.Context,
  config: GrantsConfig,
  options: { base?: string } = {},
): Effect.Effect<void, never, Scope.Scope> {
  return Effect.gen(function* () {
    const directory: string = ctx.location?.directory ?? process.cwd()
    const paths = defaultGrantPaths(directory)
    const storeDir = grantsDirectory(options.base)
    const storeRoots = [...new Set([storeDir, realOf(storeDir, paths)])]
    const sessionFor = (sessionID: string) => sessionInfoFor(ctx, sessionID)
    // La lista de la configuración se valida con las reglas de siempre; lo que no pasa se avisa y se ignora.
    const allow = validateAllowList(config.allow, paths)
    for (const { entry, reason } of allow.rejected) {
      pluginLog("warn", `[apex.grants] grants.allow rule ignored (${entry.action} ${entry.pattern}): ${reason}`)
    }
    // Who answered each published request (core/permission-record.ts): on whenever this module is.
    const recordOptions: RecordOptions = { file: recordFile(options.base), kindOf: (sessionID) => sessionKindFor(ctx, sessionID) }
    const busOptions: BusOptions = {
      directory,
      fromUser: config.fromUser,
      ttlDays: config.ttlDays,
      maxPerProject: config.maxPerProject,
      paths,
      sessionFor,
      onAlways: alwaysHandler(ctx),
      ...(options.base ? { base: options.base } : {}),
    }
    const hookOptions: HookOptions = {
      paths,
      storeRoots,
      sessionFor,
      ttlDays: config.ttlDays,
      profile: { enabled: config.profile === "safe", tests: config.profileTests, allow: allow.valid },
      ...(options.base ? { base: options.base } : {}),
    }
    yield* Effect.logInfo(
      `[apex.grants] active · person=${config.fromUser} · advisor=${config.fromAdvisor} · profile=${config.profile} · expiry=${config.ttlDays > 0 ? `${config.ttlDays} days` : "no expiry"} · limit=${config.maxPerProject} per project · files=${FILE_GRANT_SCOPE}`,
    )
    // El contador se vuelca al cerrar el plugin (si no se consigue el bloqueo, se queda pendiente).
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        flushStats(statsFile(storeDir), Date.now(), { force: true })
      }),
    )

    // Envuelto como en guard.ts: un fallo aquí no debe cortar los hooks de detrás.
    yield* ctx.permission.hook("evaluate", (event) =>
      Effect.promise(async () => {
        try {
          await evaluateWithGrants(
            event as unknown as EvaluationEvent,
            hookOptions,
            isAdvisorSession,
            async (sessionID) => (await memoryForkRoot(ctx, sessionID)) !== undefined,
          )
        } catch (error) {
          console.error(`[apex.grants] evaluation failed, left as it was: ${String(error)}`)
        }
      }),
    )

    // El bus es global: cada instancia recibe las peticiones de todas las carpetas (ver cabecera).
    const types = [...new Set([...RECORD_EVENT_TYPES, "session.moved"])]
    yield* ctx.event.subscribe({ types } as never).pipe(
      Stream.runForEach((event) =>
        Effect.promise(async () => {
          try {
            const bus = event as never
            handleSessionMoved(bus)
            // The record's process state is shared: only `asked` is claimed (opening twice would leave an entry open);
            // closing is idempotent, so the frequent tool events take no claim.
            const type = (event as { type?: unknown }).type
            if (type !== "permission.asked" || claimForInstance(event, "permission.record")) recordPermissionEvent(bus, recordOptions)
            await handlePermissionEvent(bus, busOptions)
          } catch (error) {
            console.error(`[apex.grants] could not process an event: ${String(error)}`)
          }
        }),
      ),
      Effect.forkScoped,
    )

    yield* ctx.command.transform((editor) => {
      editor.add({
        name: "apex-grants",
        description: commandText(ctx, "apex-grants"),
        execute: (input) =>
          Effect.promise(async () => {
            try {
              await speaking(ctx, String((input as { sessionID?: unknown }).sessionID ?? ""), () => grantsCommand(ctx, input as never, config, options.base))
            } catch (error) {
              console.error(`[apex.grants] /apex-grants failed: ${String(error)}`)
            }
          }),
      })
    })
  })
}
