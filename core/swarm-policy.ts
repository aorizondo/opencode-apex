/**
 * Permisos por rol del enjambre (swarm.ts), como reglas del guard: acción + recurso, la
 * última coincidencia gana por recurso, y entre recursos manda el más estricto
 * (core/guard.ts, decide). Motor puro, sin Effect ni IO.
 *
 * Dos direcciones:
 * - Endurecer: lo que el rol no debe hacer (editar siendo de solo lectura, delegar, preguntar
 *   al usuario siendo subagente) pasa a `deny`, con un mensaje que le dice que lo pida al
 *   orquestador. Un `deny` nunca se rebaja.
 * - Soltar (`autoAllow`): lo inocuo y propio del rol (comandos de inspección, la web para
 *   researcher, editar dentro del proyecto para fixer) sube de `ask` a `allow`, para que el
 *   enjambre no se pare a preguntar por un `git log`. Exige una regla que cubra TODOS los
 *   recursos de la llamada, y un comando que OpenCode no supo trocear nunca sube.
 *
 * Lo que la config del usuario deniega ni siquiera llega aquí (OpenCode corta antes de los
 * hooks), y el guard va después: sus reglas explícitas mandan sobre estas.
 */

import { realpathSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, posix } from "node:path"
import { decide, type GuardConfigShape, type GuardDecision, type GuardEffect, type GuardRule } from "./guard.js"

export type RolePolicies = Readonly<Record<string, readonly GuardRule[]>>

/** Comandos que solo leen. Patrones del guard: `*` cubre cualquier cosa. */
export const INSPECT_SHELL: readonly string[] = [
  "git status*", "git log*", "git show*", "git diff*", "git blame*", "git grep*", "git ls-files*",
  "git rev-parse*", "git describe*", "git remote -v", "git branch", "git branch -a", "git branch -vv", "git tag", "git tag -l*",
  "ls", "ls *", "pwd", "tree*", "wc *", "head *", "tail *", "cat *", "file *", "stat *", "du *", "rg *", "grep *", "which *",
  "jq *", "diff *", "cd *", "echo *", "echo", "printf *", "true", "date*", "env", "git stash list*", "git reflog*", "git shortlog*",
  "find *", "node -v", "node --version", "npm -v", "npm --version", "bun -v", "bun --version", "python --version", "python3 --version", "go version", "git --version", "deno --version",
  "git config --get*", "git config -l*", "git config --list*", "git remote*", "git worktree list*", "git cat-file*", "sort *", "uniq *", "cut *", "basename *", "dirname *", "realpath *",
]
/** Comprobaciones de proyecto: tests, tipos, lint. Escriben cachés, no código. */
export const CHECK_SHELL: readonly string[] = [
  "npm test*", "npm run test*", "npm run typecheck*", "npm run lint*", "npm run check*",
  "bun test*", "bun run test*", "bun run typecheck*", "pnpm test*", "pnpm run test*", "yarn test*",
  "npx tsc --noEmit*", "tsc --noEmit*", "pytest*", "python -m pytest*", "go test*", "go vet*", "cargo test*", "cargo check*",
]
/** Consultas a registros de paquetes, sin instalar nada. */
const PACKAGE_INFO_SHELL: readonly string[] = ["npm view *", "npm info *", "npm ls*", "pip show *", "pip index versions *", "go list -m *"]
/** GitHub de solo lectura. */
const GH_READ_SHELL: readonly string[] = [
  "gh pr view*", "gh pr list*", "gh pr checks*", "gh pr diff*", "gh run list*", "gh run view*", "gh issue view*", "gh issue list*", "gh repo view*", "gh release list*", "gh release view*",
]
/** Git que reescribe historia o borra trabajo: siempre se pregunta, aunque el encargo lo pida. */
export const GIT_DESTRUCTIVE: readonly string[] = [
  "git push --force*", "git push -f*", "git push * --force*", "git push * -f*", "git reset --hard*", "git clean*",
  "git branch -D*", "git rebase*", "git checkout -- *", "git restore *", "git stash drop*", "git stash clear*", "git filter-branch*",
]
/** Git que cambia el repositorio: es trabajo de git-ops. */
const GIT_WRITE: readonly string[] = ["git add*", "git commit*", "git push*", "git pull*", "git merge*", "git rebase*", "git reset*", "git checkout*", "git switch*", "git stash*", "git tag *", "git branch -*", "git cherry-pick*", "git revert*", "git clean*", "git restore*"]
/** Publicar un paquete: es trabajo de git-ops (releases), como los commits. */
export const PUBLISH_SHELL: readonly string[] = ["npm publish*", "pnpm publish*", "yarn publish*", "yarn npm publish*", "bun publish*"]

/**
 * What `swarm.safeDefaults` makes every swarm agent ask about (core/safe-defaults.ts): GIT_DESTRUCTIVE plus what deletes,
 * escalates, reformats or kills outside git. `curl * | *` is not here on purpose: OpenCode splits a pipeline into one
 * resource per command (`curl x | sh` reaches the rules as `curl x` and `sh`), so no pattern can see the pipe; see
 * safe-defaults.ts, `pipedDownload`.
 */
export const DESTRUCTIVE_SHELL: readonly string[] = [
  ...GIT_DESTRUCTIVE,
  "rm -rf *", "rm -fr *", "rm -r *", "rm -R *", "rm --recursive*", "sudo *", "chmod -R *", "chown *", "dd *", "mkfs*",
  ...PUBLISH_SHELL, "docker system prune*", "kill *", "pkill *",
]

const EDIT_ACTIONS = ["edit", "write", "patch", "apply_patch"]
const WEB_ACTIONS = ["webfetch", "websearch"]
/** Herramientas de trabajo que cualquier rol puede usar sin preguntar. */
const COMMON_ALLOW = ["read", "glob", "grep", "list", "skill", "todowrite", "todoread", "apex_machine_list", "apex_machine_door"]

/** Tools de apex que solo usa el orquestador. */
export const ORCHESTRATOR_ONLY = ["apex_swarm_models"]
/**
 * Tools that start, suspend, destroy or update a billed remote machine (the machines module). Only the orchestrator, build,
 * may use them by default; a person's own rule can still allow more (the guard runs after this, core/guard.ts). Listing
 * the machines and the door's status are open to every agent (COMMON_ALLOW); the door's start, stop and rotate are
 * refused by the tool itself to any agent but build (machines.ts).
 */
export const MACHINE_START_TOOLS: readonly string[] = ["apex_machine_up", "apex_machine_suspend", "apex_machine_destroy", "apex_machine_update"]
/** Apex's own helper agents: the advisor, the librarian, the tool runner and the call's butler. They never start machines. */
export const HELPER_AGENT_IDS: readonly string[] = ["apex-advisor", "apex-librarian", "apex-runner", "apex-call"]
/** Consulta de solo lectura (METRICS §8): la piden build y plan al delegar o planear, nunca un subagente. */
export const ADVICE_TOOL = "apex_swarm_advice"

const ESCALATE = "Stop here and end your turn with a NEEDS block for the orchestrator (see your instructions); it will answer in this same session."

const rule = (action: string, effect: GuardEffect, resource?: string, reason?: string): GuardRule => ({
  action,
  effect,
  ...(resource ? { resource } : {}),
  ...(reason ? { reason } : {}),
})
const allowAll = (actions: readonly string[]) => actions.map((action) => rule(action, "allow"))
const shell = (patterns: readonly string[], effect: GuardEffect, reason?: string) => patterns.map((pattern) => rule("shell", effect, pattern, reason))

/** Lo común a todo subagente: no delega, no pregunta al usuario, no toca los modelos. */
function subagentBase(): GuardRule[] {
  return [
    ...allowAll(COMMON_ALLOW),
    rule("subagent", "deny", undefined, `Subagents do not launch other agents. ${ESCALATE}`),
    rule("task", "deny", undefined, `Subagents do not launch other agents. ${ESCALATE}`),
    rule("question", "deny", undefined, `Subagents do not ask the user directly. ${ESCALATE}`),
    ...ORCHESTRATOR_ONLY.map((action) => rule(action, "deny", undefined, "Only the orchestrator manages the swarm's models.")),
    ...MACHINE_START_TOOLS.map((action) => rule(action, "deny", undefined, `Only the orchestrator starts, suspends or destroys remote machines. ${ESCALATE}`)),
    rule(ADVICE_TOOL, "deny", undefined, "Only build and plan read swarm advice."),
  ]
}

/** Solo lectura: nada de editar, y en la shell solo inspección (`sed -i` también edita). */
function readOnly(role: string, extraShell: readonly string[] = []): GuardRule[] {
  const why = `The ${role} role is read-only. Report the change that is needed instead of making it, or ${ESCALATE.charAt(0).toLowerCase()}${ESCALATE.slice(1)}`
  return [
    ...EDIT_ACTIONS.map((action) => rule(action, "deny", undefined, why)),
    rule(
      "shell",
      "deny",
      undefined,
      `The ${role} role may only run read-only inspection commands (git log/show/diff/blame/status, rg, ls, cat, head…); every command in a chain must be one. Split the chain or use read/grep/glob. If you truly need something else, ${ESCALATE.charAt(0).toLowerCase()}${ESCALATE.slice(1)}`,
    ),
    ...shell([...INSPECT_SHELL, ...extraShell], "allow"),
    // `find` también borra y ejecuta.
    ...shell(["find * -delete*", "find * -exec*", "find * -execdir*", "find * -ok*", "find * -fprint*", "find * -fls*"], "deny", `find with -delete, -exec or -fprint is not read-only. ${ESCALATE}`),
    // Una redirección escribe un fichero aunque el comando solo lea (las inocuas, 2>&1 y >/dev/null, se quitan antes).
    rule("shell", "deny", "*>*", "Output redirection writes files; run the command without it (2>&1 and >/dev/null are fine)."),
  ]
}

export interface RolePolicyOptions {
  /** Plan también escribe en `<proyecto>/.opencode/plan` (`plan.projectDir` con el módulo plan activo). Por defecto sí. */
  readonly planProjectDir?: boolean
  /** `swarm.strictLanes`: oracle sin web y la shell de git-ops solo con git, gh, consultas de paquetes e inspección. */
  readonly strictLanes?: boolean
}

/**
 * Políticas por rol. `projectDir` acota a fixer: editar dentro del proyecto sube a `allow`;
 * fuera, se queda como venga (normalmente `ask`).
 */
export function rolePolicies(projectDir: string, options: RolePolicyOptions = {}): RolePolicies {
  const inside = `${projectDir.replace(/\/+$/, "")}/*`
  const offLane = (lane: string) => `That belongs to ${lane}. ${ESCALATE}`
  const noWeb = WEB_ACTIONS.map((action) => rule(action, "deny", undefined, offLane("researcher (external docs and libraries)")))
  // Plan no toca el proyecto: OpenCode le deja escribir solo en su carpeta de planes, pero un `edit: allow` global va
  // después y lo anula, como en build y los subagentes. El `deny` amplio primero y las carpetas de planes detrás.
  // `decide` expande `~` con HOME y lo relativo con el proyecto (core/guard.ts, expandResource).
  const planDirs = ["~/.opencode/plan/*", ...((options.planProjectDir ?? true) ? [".opencode/plan/*"] : [])]
  const planWhy = `The plan role does not change the project: discuss the plan in the conversation and write it only in a plan folder (.opencode/plan). Implementation belongs to build and fixer.`
  const strict = options.strictLanes ?? false
  return {
    build: [
      ...allowAll(COMMON_ALLOW),
      rule("subagent", "allow"),
      ...allowAll(ORCHESTRATOR_ONLY),
      ...allowAll(MACHINE_START_TOOLS),
      rule(ADVICE_TOOL, "allow"),
      ...shell(INSPECT_SHELL, "allow"),
      ...shell(CHECK_SHELL, "allow"),
      ...shell(GIT_DESTRUCTIVE, "ask"),
    ],
    plan: [
      ...allowAll(COMMON_ALLOW),
      rule("subagent", "allow"),
      rule(ADVICE_TOOL, "allow"),
      ...shell(INSPECT_SHELL, "allow"),
      ...MACHINE_START_TOOLS.map((action) => rule(action, "deny", undefined, "Plan does not start, suspend or destroy remote machines: say what is needed in the conversation, and build starts them.")),
      ...EDIT_ACTIONS.map((action) => rule(action, "deny", undefined, planWhy)),
      ...EDIT_ACTIONS.flatMap((action) => planDirs.map((dir) => rule(action, "allow", dir))),
    ],
    explore: [...subagentBase(), ...readOnly("explore"), ...noWeb],
    researcher: [...subagentBase(), ...readOnly("researcher", PACKAGE_INFO_SHELL), ...allowAll(WEB_ACTIONS)],
    observer: [...subagentBase(), ...readOnly("observer"), ...noWeb],
    oracle: [...subagentBase(), ...readOnly("oracle", CHECK_SHELL), ...(strict ? noWeb : allowAll(WEB_ACTIONS))],
    fixer: [
      ...subagentBase(),
      ...EDIT_ACTIONS.map((action) => rule(action, "allow", inside)),
      ...shell(INSPECT_SHELL, "allow"),
      ...shell(CHECK_SHELL, "allow"),
      ...shell(GIT_WRITE, "deny", offLane("git-ops (commits, branches, history)")),
      ...shell(PUBLISH_SHELL, "deny", offLane("git-ops (releases and publishing)")),
      ...shell(["git status*", "git log*", "git show*", "git diff*", "git blame*"], "allow"),
      ...noWeb,
    ],
    "git-ops": [
      ...subagentBase(),
      ...EDIT_ACTIONS.map((action) => rule(action, "deny", undefined, offLane("fixer (source changes)"))),
      // Its commit-message and PR-body files: only inside OpenCode's temp dir (decideRole canonicalises the path, so a
      // `..` or a symlink cannot leave it). The allow goes after the deny: the last match wins.
      ...EDIT_ACTIONS.flatMap((action) => gitOpsTempDirs().map((dir) => rule(action, "allow", `${dir}/*`))),
      ...noWeb,
      ...(strict
        ? [
            rule("shell", "deny", undefined, `The git-ops role only runs git, gh, package-registry queries and inspection commands. ${ESCALATE}`),
            ...shell(["git *", "gh *"], "allow"),
            ...shell(PACKAGE_INFO_SHELL, "allow"),
          ]
        : []),
      ...shell(INSPECT_SHELL, "allow"),
      ...shell(GH_READ_SHELL, "allow"),
      ...shell(GIT_DESTRUCTIVE, "ask"),
    ],
  }
}

/** OpenCode's temp dir (`<tmpdir>/opencode`, as core/temp-access.ts), also under its real path when tmpdir is a link. */
function gitOpsTempDirs(): string[] {
  const dir = join(tmpdir(), "opencode").replaceAll("\\", "/")
  return [...new Set([dir, canonicalPath(dir)])]
}

/**
 * Absolute path with `.`/`..` resolved and symlinks followed (the deepest part that exists is `realpath`ed, the rest
 * is appended). A relative path is resolved against `base`. Never throws.
 */
export function canonicalPath(path: string, base = "/"): string {
  const abs = posix.normalize(path.startsWith("/") ? path : posix.join(base, path))
  const rest: string[] = []
  let head = abs
  for (;;) {
    try {
      return posix.join(realpathSync(head), ...rest.reverse())
    } catch {
      const parent = dirname(head)
      if (parent === head) return abs
      rest.push(posix.basename(head))
      head = parent
    }
  }
}

export interface RoleQuery {
  readonly agent?: string
  readonly action: string
  readonly resources: readonly string[]
  readonly incoming: GuardEffect
  readonly opaque: boolean
}

/**
 * Decide una llamada para un rol del enjambre. Devuelve null si el rol no tiene reglas o
 * ninguna cambia nada. Con `autoAllow` apagado solo endurece.
 */
export function decideRole(
  policies: RolePolicies,
  query: RoleQuery,
  options: { projectDir: string; home: string; autoAllow: boolean },
): GuardDecision | null {
  if (query.incoming === "deny") return null
  // Apex's helper agents have no role policy, so they are denied the machine tools here, before the lookup below.
  if (query.agent && HELPER_AGENT_IDS.includes(query.agent) && MACHINE_START_TOOLS.includes(query.action)) {
    const helper: GuardConfigShape = {
      mode: "enforce",
      fallback: "keep",
      keep: 0,
      agents: { [query.agent]: MACHINE_START_TOOLS.map((action) => rule(action, "deny", undefined, `Apex's helper agents do not start, suspend or destroy remote machines. ${ESCALATE}`)) },
    }
    const verdict = decide(helper, query, { projectDir: options.projectDir, home: options.home })
    if (verdict.effect === "deny") return verdict
  }
  const rules = query.agent ? policies[query.agent] : undefined
  if (!rules) return null
  const config: GuardConfigShape = { mode: "enforce", fallback: "keep", keep: 0, agents: { [query.agent!]: rules } }
  if (query.action === "shell") query = { ...query, resources: query.resources.map((command) => canonicalShell(command)) }
  // git-ops may write only in the temp dir: judge the real location, not the spelling (`/tmp/opencode/../x`, a link).
  else if (query.agent === "git-ops" && EDIT_ACTIONS.includes(query.action)) {
    query = { ...query, resources: query.resources.map((resource) => canonicalPath(resource, options.projectDir)) }
  }
  const verdict = decide(config, query, { projectDir: options.projectDir, home: options.home })
  if (verdict.effect === query.incoming) return null
  // Endurecer siempre vale.
  if (STRICTNESS[verdict.effect] > STRICTNESS[query.incoming]) return verdict
  // Soltar: solo con autoAllow, y nunca un comando con redirección (`cat a > b` casa con `cat *`).
  if (!options.autoAllow) return null
  if (query.action === "shell" && query.resources.some((resource) => resource.includes(">"))) return null
  return verdict
}

const STRICTNESS: Record<GuardEffect, number> = { allow: 0, ask: 1, deny: 2 }

/**
 * What the rules see for a shell segment (OpenCode already splits chains, one resource per command): harmless
 * redirects gone, `git -C dir` reduced, a standard bin dir dropped, and a strict `sed -n` print read as `cat`.
 */
export function canonicalShell(command: string): string {
  return sedPrintAsCat(withoutBinDir(withoutGitDir(harmlessRedirects(command))))
}

/**
 * `/usr/bin/bun test x` is `bun test x`: only a leading `/usr/bin/`, `/bin/` or `/usr/local/bin/` followed by a bare
 * program name (no further `/`, so no `..` and no other directory). Applied before every rule, deny rules included:
 * `/usr/bin/git push` still hits GIT_WRITE and `/bin/rm` still asks. Any other absolute path is left as it is.
 */
export function withoutBinDir(command: string): string {
  return command.replace(/^(?:\/usr\/bin|\/bin|\/usr\/local\/bin)\/(?=[A-Za-z0-9._+-]+(?:\s|$))/, "")
}

const PRINT = String.raw`\d+(?:,\d+)?p`
const SED_PRINT = new RegExp(String.raw`^sed\s+-n\s+(?:${PRINT}|'${PRINT}(?:;${PRINT})*'|"${PRINT}(?:;${PRINT})*")((?:\s+[A-Za-z0-9_./~@+,:=%][A-Za-z0-9_./~@+,:=%-]*)*)$`)

/**
 * `sed -n 10,20p file` only prints. sed scripts can also write and run commands (`w`, `e`, `s///e`, `-i`), so this is
 * not a `sed *` rule: only the numeric print forms below match, with plain file names (no option, quote, `$`, glob).
 * It is judged as the `cat <files>` it amounts to (INSPECT_SHELL allows `cat *`); anything else stays as it was.
 */
export function sedPrintAsCat(command: string): string {
  const hit = SED_PRINT.exec(command.trim())
  if (!hit) return command
  const files = (hit[1] ?? "").trim()
  return files ? `cat ${files}` : "cat -"
}

/** `git -C <dir> log` es `git log` en otra carpeta: se evalúa como el subcomando. */
export function withoutGitDir(command: string): string {
  return command.replace(/^git\s+-C\s+(?:"[^"]*"|'[^']*'|\S+)\s+/, "git ")
}

/** Quita las redirecciones que no escriben ficheros: `2>&1`, `>/dev/null`, `2>/dev/null`, `&>/dev/null`. */
export function harmlessRedirects(command: string): string {
  return command
    .replace(/\s*(?:\d|&)?>>?\s*\/dev\/null\b/g, "")
    .replace(/\s*\d?>&\d\b/g, "")
    .trim()
}

/** Mensaje para el modelo cuando se le deniega algo: el motivo de la regla, o uno genérico. */
export function denyMessage(agent: string | undefined, verdict: GuardDecision): string {
  return verdict.reason ?? `The ${agent ?? "current"} role may not use this tool here. ${ESCALATE}`
}
