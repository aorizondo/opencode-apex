/**
 * FROZEN: the shell checks of apex 2.5.5 (core/safe-defaults.ts, with what it took from core/swarm-policy.ts and
 * core/person-rules.ts), copied as they were. The reference of test/risk-shell-floor.test.ts. Do not change it.
 */

const GIT_DESTRUCTIVE: readonly string[] = [
  "git push --force*", "git push -f*", "git push * --force*", "git push * -f*", "git reset --hard*", "git clean*",
  "git branch -D*", "git rebase*", "git checkout -- *", "git restore *", "git stash drop*", "git stash clear*", "git filter-branch*",
]

const PUBLISH_SHELL: readonly string[] = ["npm publish*", "pnpm publish*", "yarn publish*", "yarn npm publish*", "bun publish*"]

const DESTRUCTIVE_SHELL: readonly string[] = [
  ...GIT_DESTRUCTIVE,
  "rm -rf *", "rm -fr *", "rm -r *", "rm -R *", "rm --recursive*", "sudo *", "chmod -R *", "chown *", "dd *", "mkfs*",
  ...PUBLISH_SHELL, "docker system prune*", "kill *", "pkill *",
]

function withoutBinDir(command: string): string {
  return command.replace(/^(?:\/usr\/bin|\/bin|\/usr\/local\/bin)\/(?=[A-Za-z0-9._+-]+(?:\s|$))/, "")
}

function withoutGitDir(command: string): string {
  return command.replace(/^git\s+-C\s+(?:"[^"]*"|'[^']*'|\S+)\s+/, "git ")
}

const compiled = new Map<string, RegExp>()

function wildcardMatch(value: string, pattern: string): boolean {
  let re = compiled.get(pattern)
  if (!re) {
    let escaped = pattern
      .replaceAll("\\", "/")
      .replace(/[.+^${}()|[\]\\]/g, "\\$&")
      .replace(/\*/g, ".*")
      .replace(/\?/g, ".")
    if (escaped.endsWith(" .*")) escaped = `${escaped.slice(0, -3)}( .*)?`
    re = new RegExp(`^${escaped}$`, "s")
    compiled.set(pattern, re)
  }
  return re.test(value.replaceAll("\\", "/"))
}

/** Commands that put their argument command in front of the rules: `FOO=1 rm -rf x`, `nohup rm -r x`, `timeout 5 rm -r x`. */
const WRAPPERS =
  /^(?:(?:[A-Za-z_][A-Za-z0-9_]*=\S*|env(?:\s+-\S+)*|nohup|time|command|builtin|exec|eval|setsid|xargs(?:\s+-\S+(?:\s+\d+)?)*|timeout(?:\s+-\S+)*\s+[\d.]+[smhd]?|stdbuf(?:\s+-\S+)*|nice(?:\s+-n\s*-?\d+)?|ionice(?:\s+-\S+(?:\s+\d+)?)*)\s+)+/
/** `sh -c 'body'`, `bash -lc "body"`: the body runs commands the scanner does not split. */
const SHELL_C = /^(?:ba|z|da|k)?sh\s+-[a-z]*c\s+(?:'([^']*)'|"([^"]*)")\s*$/
/** `find … -exec rm -rf {} +`: the command find runs. */
const FIND_EXEC = /\s-(?:exec|execdir|ok|okdir)\s+(.+?)(?:\s+(?:\\;|;|\+)|$)/

/**
 * One spelling per command: no wrapper in front, no `\rm`, no `/bin/` or `/usr/bin/`, no `git -C dir`, single spaces (only
 * when nothing is quoted: spaces inside quotes are text).
 */
function plain(command: string): string {
  let out = command.trim()
  if (!/['"]/.test(out)) out = out.replace(/\s+/g, " ")
  for (let last = ""; last !== out; ) {
    last = out
    out = withoutGitDir(withoutBinDir(out.replace(/^\\(?=[a-z])/, "").replace(WRAPPERS, "")))
  }
  return out
}

/** The commands the destructive patterns should see: the plain form, a `sh -c` body split in commands, what find runs. */
function shellForms(command: string): string[] {
  const forms = [command, plain(command)]
  const inner = SHELL_C.exec(forms[1]!)
  const body = inner?.[1] ?? inner?.[2]
  if (body) for (const part of body.split(/\s*(?:&&|\|\||;|\||\n)\s*/)) if (part) forms.push(plain(part))
  for (const form of [...forms]) {
    const run = form.startsWith("find ") ? FIND_EXEC.exec(form)?.[1] : undefined
    if (run) forms.push(plain(run))
  }
  return forms
}

/** What a wildcard cannot say: a flag anywhere among the arguments (`rm x -rf`, `rm -f -r x`), or one of a family. */
const DESTRUCTIVE_FORMS: readonly (readonly [RegExp, string])[] = [
  [/^rm\s(?:.*\s)?(?:-[a-zA-Z]*[rR][a-zA-Z]*|--recursive)(?:\s|$)/s, "rm -r *"],
  [/^chmod\s(?:.*\s)?(?:-[a-zA-Z]*R[a-zA-Z]*|--recursive)(?:\s|$)/s, "chmod -R *"],
  [/^git push\s(?:.*\s)?\+\S/s, "git push +ref"],
  [/^find\s.*\s-delete(?:\s|$)/s, "find -delete"],
  [/^(?:shred|truncate|killall|shutdown|reboot|poweroff|wipefs|mkswap)(?:\s|$)/, "destroys or stops"],
  [/^docker (?:volume rm|(?:system|volume|image|container|network|builder) prune)(?:\s|$)/, "docker prune or volume rm"],
  [/^crontab\s+(?:.*\s)?-r(?:\s|$)/, "crontab -r"],
  [/^systemctl\s(?:.*\s)?(?:stop|disable|mask)(?:\s|$)/, "systemctl stop"],
  [/^(?:>|.*\s>)\s*\/dev\/(?:sd|nvme|vd|hd|mmcblk)/s, "write to a disk device"],
]

/** The destructive pattern a shell command hits, if any. */
export function destructivePattern(command: string): string | undefined {
  for (const form of shellForms(command)) {
    for (const pattern of DESTRUCTIVE_SHELL) if (wildcardMatch(form, pattern)) return pattern
    for (const [test, name] of DESTRUCTIVE_FORMS) if (test.test(form)) return name
  }
  return undefined
}

const DOWNLOADER = /^(?:sudo\s+)?(?:curl|wget)(?:\s|$)/
/** An interpreter reading its program from stdin: bare, with `-` or `-s`, maybe under sudo. */
const STDIN_INTERPRETER = /^(?:sudo(?:\s+-\S+)*\s+)?(?:env\s+\S+=\S*\s+)*(?:sh|bash|zsh|dash|ksh|fish|python3?|node|perl|ruby|php)(?:\s+(?:-s(?:\s+--?\s*.*)?|-))?$/
/** `eval "$(curl x)"`, `sh -c "$(wget -qO- x)"`, `bash <(curl x)`: the download is an argument of an interpreter. */
const SUBSTITUTED_DOWNLOAD = /(?:^|\s)(?:eval|source|\.|(?:ba|z|da)?sh(?:\s+-[a-z]*c)?)\s.*(?:\$\(|`|<\()\s*(?:curl|wget)\b/

/**
 * "Download piped into an interpreter". OpenCode's scanner splits a pipeline into one resource per command
 * (core/shell/scan.ts: `curl x | sh` → `["curl x", "sh"]`), so a pattern like `curl * | *` never matches. What the hook
 * does see is the whole call's resources together: a downloader plus a bare interpreter reading stdin, or a download
 * substituted into an interpreter's arguments. `curl x; sh` (no pipe) also asks: that is the cautious side.
 */
export function pipedDownload(resources: readonly string[]): boolean {
  if (resources.some((resource) => SUBSTITUTED_DOWNLOAD.test(resource))) return true
  if (resources.length < 2) return false
  const forms = resources.map((resource) => plain(resource).replace(/^(sudo(?:\s+-\S+)*\s+)?(?:\/usr\/bin|\/bin|\/usr\/local\/bin)\//, "$1"))
  return forms.some((form) => DOWNLOADER.test(form)) && forms.some((form) => STDIN_INTERPRETER.test(form))
}
