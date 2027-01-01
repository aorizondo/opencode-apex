/**
 * What a shell command does, for the risk classes of core/risk-classes.ts. Pure: text in, a static label out. The label
 * names the kind of command, never a piece of the command itself, so it can be stored and shown.
 *
 * OpenCode's scanner hands over one resource per command of a pipeline or a list (core/shell/scan.ts), each as the raw
 * text the model wrote: quotes, escapes and wrappers included. core/risk-shell-words.ts resolves them; the destructive and the
 * download checks also read the plain text, as a floor.
 */

import { DESTRUCTIVE_SHELL, withoutBinDir, withoutGitDir } from "./swarm-policy.js"
import { wildcardMatch } from "./person-rules.js"
import { GAP, shellRuns } from "./risk-shell-words.js"

/** What a wildcard cannot say: a flag anywhere among the arguments (`rm x -rf`, `rm -f -r x`), or one of a family. */
const DESTRUCTIVE_FORMS: readonly (readonly [RegExp, string])[] = [
  [/^rm\s(?:.*\s)?(?:-(?=[a-zA-Z]*[rR])[a-zA-Z]+|--recursive)(?:\s|$)/s, "rm -r *"],
  [/^chmod\s(?:.*\s)?(?:-(?=[a-zA-Z]*R)[a-zA-Z]+|--recursive)(?:\s|$)/s, "chmod -R *"],
  [/^git push\s(?:.*\s)?\+\S/s, "git push +ref"],
  [/^find\s.*\s-delete(?:\s|$)/s, "find -delete"],
  [/^(?:shred|truncate|killall|shutdown|reboot|poweroff|wipefs|mkswap)(?:\s|$)/, "destroys or stops"],
  [/^docker (?:volume rm|(?:system|volume|image|container|network|builder) prune)(?:\s|$)/, "docker prune or volume rm"],
  [/^crontab\s(?:.*\s)?-r(?:\s|$)/s, "crontab -r"],
  [/^systemctl\s(?:.*\s)?(?:stop|disable|mask)(?:\s|$)/, "systemctl stop"],
]
const DISK_LABEL = "write to a disk device"
const DISK_DEVICE = /^\/dev\/(?:sd|nvme|vd|hd|mmcblk)/

// ---------------------------------------------------------------------------
// The floor: the command as text, as apex 2.5.5 read it
// ---------------------------------------------------------------------------
//
// The parser reads more spellings, but a text it reads differently from the shell could hide a command. So a command that
// 2.5.5 raised is still raised, whatever the parser says: test/risk-shell-floor.test.ts compares this with a frozen copy of
// 2.5.5. That keeps its false alarms too (`rm "a -r b"`). Same meaning as then, rewritten where the time grew with the
// square of the length. One thing is let go on purpose: a `dd` that only reads (`onlyReads`).

/** Commands that put their argument command in front of the rules: `FOO=1 rm -rf x`, `nohup rm -r x`, `timeout 5 rm -r x`. */
const TEXT_WRAPPERS =
  /^(?:(?:[A-Za-z_][A-Za-z0-9_]*=\S*|env(?:\s+-\S+)*|nohup|time|command|builtin|exec|eval|setsid|xargs(?:\s+-\S+(?:\s+\d+)?)*|timeout(?:\s+-\S+)*\s+[\d.]+[smhd]?|stdbuf(?:\s+-\S+)*|nice(?:\s+-n\s*-?\d+)?|ionice(?:\s+-\S+(?:\s+\d+)?)*)\s+)+/
/** `sh -c 'body'`, `bash -lc "body"`. */
const TEXT_SHELL_C = /^(?:ba|z|da|k)?sh\s+-[a-z]*c\s+(?:'([^']*)'|"([^"]*)")\s*$/
/** Each round takes at least one wrapper off: nobody writes this many. */
const MAX_ROUNDS = 1000

/** One spelling per command: no wrapper in front, no `\rm`, no `/bin/`, no `git -C dir`, single spaces when nothing is quoted. */
function plainText(command: string): string {
  let out = command.trim()
  if (!/['"]/.test(out)) out = out.replace(/\s+/g, " ")
  let rounds = 0
  for (let last = ""; last !== out; ) {
    if (++rounds > MAX_ROUNDS) throw new Error("shell text with too many wrappers")
    last = out
    out = withoutGitDir(withoutBinDir(out.replace(/^\\(?=[a-z])/, "").replace(TEXT_WRAPPERS, "")))
  }
  return out
}

/** `find … -exec rm -rf {} +`: the command find runs, up to `;`, `+` or the end, on one line. */
function textFindExec(form: string): string | undefined {
  const action = /\s-(?:exec|execdir|ok|okdir)\s+/g
  const end = /\s(?:\\;|;|\+)/g
  let stop = -1
  for (let found = action.exec(form); found; found = action.exec(form)) {
    const from = action.lastIndex
    if (stop <= from) {
      end.lastIndex = from + 1
      stop = end.exec(form)?.index ?? form.length
    }
    const text = form.slice(from, stop).trimEnd()
    const line = text.indexOf("\n")
    if (line < 0) return text
    action.lastIndex = from + line
  }
  return undefined
}

/** The command as text, its plain form, a `sh -c` body split in commands and what find runs. */
function textForms(command: string): string[] {
  const forms = [command, plainText(command)]
  const inner = TEXT_SHELL_C.exec(forms[1]!)
  const body = inner?.[1] ?? inner?.[2]
  if (body) for (const part of body.split(/&&|\|\||;|\||\n/)) if (part.trim()) forms.push(plainText(part))
  for (const form of [...forms]) {
    const run = form.startsWith("find ") ? textFindExec(form) : undefined
    if (run) forms.push(plainText(run))
  }
  return forms
}

const TEXT_DISK_DEVICE = /^(?:>|.*\s>)\s*\/dev\/(?:sd|nvme|vd|hd|mmcblk)/s
const TEXT_DOWNLOADER = /^(?:sudo\s+)?(?:curl|wget)(?:\s|$)/
/** An interpreter reading its program from stdin: bare, with `-` or `-s`, maybe under sudo. */
const TEXT_STDIN =
  /^(?:sudo(?:\s+-\S+)*\s+)?(?:env\s+\S[^\s=]*=\S*\s+)*(?:sh|bash|zsh|dash|ksh|fish|python3?|node|perl|ruby|php)(?:\s+(?:-s(?:\s+--?\s*(?:\S.*)?)?|-))?$/

/** `eval "$(curl x)"`, `bash <(curl x)`: an interpreter and, later on its line, a substituted download. */
function textRunsDownload(text: string): boolean {
  const runner = /(?:^|\s)(?:eval|source|\.|(?:ba|z|da)?sh)\s/g
  const download = /(?:\$\(|`|<\()\s*(?:curl|wget)\b/g
  let at = -1
  for (let found = runner.exec(text); found; found = runner.exec(text)) {
    const from = runner.lastIndex
    if (at < from) {
      download.lastIndex = from
      const hit = download.exec(text)
      if (!hit) return false
      at = hit.index
    }
    const line = text.indexOf("\n", from)
    const end = line < 0 ? text.length : line
    if (at < end) return true
    // Another one on this line adds nothing, but one that ends with the line starts up to 8 characters before its end.
    runner.lastIndex = Math.max(from - 1, end - 8)
  }
  return false
}

// --- dd as a reader ---
//
// 2.5.5 raised every `dd`. One that names no output writes to the screen or to a pipe, so it only reads (`dd if=a bs=1 count=4`).
// That holds for a command written out in full, in one of these spellings. A variable may be a value (`if=$F`), not an operand
// (`dd if=a $X`); a wrapper or a substitution keeps asking.

const DD_VALUE = `(?:[\\w./:,%+~=-]|\\$(?=\\w)|\\$\\{\\w+\\}|\\$\\(\\([\\w +*/%$-]*\\)\\)|"[^"\`\\\\(@]*"|'[^']*')*`
const DD_READ = new RegExp(`^\\s*(?:(?:/usr)?/bin/)?dd(?:\\s+(?:if|[io]?bs|cbs|skip|[io]?seek|count|status|conv|[io]flag)=${DD_VALUE}|\\s+<\\s*(?![<(&\\s])${DD_VALUE}|\\s+(?:[12&]?>\\s*/dev/null|2>&1))+\\s*$`)
/** What may stand in the same call: these print what they get. The others may keep it or run it (`dd if=a | sh`, `| tee /dev/sda`). */
const DD_COMPANION =
  /^\s*(?:cd|ls|stat|test|\[|true|sleep|echo|printf|cat|head|tail|wc|cut|tr|grep|od|hexdump|strings|cmp|cksum|md5sum|sha\d{1,3}sum|b2sum|base64|xxd(?:\s+-[a-qs-z]+(?:\s*\d+)?)*\s*$)(?![\w./-])(?:[^<>`$;&|]|\$(?!\()|[12&]?>\s*\/dev\/null|2>&1)*$/

const onlyReads = (command: string, call: readonly string[]): boolean =>
  DD_READ.test(command) && call.every((other) => DD_READ.test(other) || DD_COMPANION.test(other))

/**
 * The destructive pattern a shell command hits, if any. `call`: every command of its call, since a pipeline arrives in pieces.
 * Throws on a text beyond reason (shellRuns): the class then asks.
 */
export function destructivePattern(command: string, call: readonly string[] = [command]): string | undefined {
  const runs = shellRuns(command)
  if (onlyReads(command, call)) return undefined
  for (const form of [...runs.map((run) => run.form), ...textForms(command)]) {
    for (const pattern of DESTRUCTIVE_SHELL) if (wildcardMatch(form, pattern)) return pattern
    for (const [test, name] of DESTRUCTIVE_FORMS) if (test.test(form)) return name
    if (TEXT_DISK_DEVICE.test(form)) return DISK_LABEL
  }
  return runs.some((run) => run.writes.some((target) => DISK_DEVICE.test(target))) ? DISK_LABEL : undefined
}

/**
 * "Download piped into an interpreter". OpenCode's scanner splits a pipeline into one resource per command
 * (core/shell/scan.ts: `curl x | sh` → `["curl x", "sh"]`), so a pattern like `curl * | *` never matches. What the hook
 * does see is the whole call's resources together: a downloader plus an interpreter that reads its program from stdin, or a
 * download substituted into what an interpreter runs (`eval "$(curl x)"`, `bash <(curl x)`). `curl x; sh` (no pipe) also
 * asks: that is the cautious side.
 */
export function pipedDownload(resources: readonly string[]): boolean {
  let downloads = false
  let interprets = false
  for (const resource of resources) {
    for (const run of shellRuns(resource)) {
      if (run.runsDownload) return true
      downloads ||= run.downloads
      interprets ||= run.readsProgram
    }
    if (textRunsDownload(resource)) return true
    if (resources.length < 2) continue
    const form = plainText(resource).replace(/^(sudo(?:\s+-\S+)*\s+)?(?:\/usr\/bin|\/bin|\/usr\/local\/bin)\//, "$1")
    downloads ||= TEXT_DOWNLOADER.test(form)
    interprets ||= TEXT_STDIN.test(form)
  }
  return downloads && interprets
}

// ---------------------------------------------------------------------------
// The classes that only report by default
// ---------------------------------------------------------------------------

type Rule = readonly [RegExp, string]

/** `npx wrangler deploy`, `bunx vercel`, `pnpm dlx netlify-cli deploy`, `pnpm exec cdk deploy`: the package's command. */
const PACKAGE_RUNNER = /^(?:npx|bunx|pnpx|(?:pnpm|yarn|npm) (?:dlx|exec|x))(?:\s+(?:-y|--yes|--))*\s+/
const VERSION_SUFFIX = /^((?:@[\w.-]+\/)?[\w.-]+)@[\w.^~-]+(?=\s|$)/

/** The commands that really run, without wrapper or `sudo`, and also without the package runner in front. */
export function outboundForms(command: string): string[] {
  const forms = new Set<string>()
  for (const { form, outer } of shellRuns(command)) {
    if (outer) continue
    forms.add(form)
    if (PACKAGE_RUNNER.test(form)) forms.add(form.replace(PACKAGE_RUNNER, "").replace(VERSION_SUFFIX, "$1"))
  }
  return [...forms]
}

function firstRule(command: string, rules: readonly Rule[], skip?: (form: string) => boolean): string | undefined {
  for (const form of outboundForms(command)) for (const [test, label] of rules) if (test.test(form) && !skip?.(form)) return label
  return undefined
}

const DRY_RUN = /\s--(?:dry-run|check|help)(?:[=\s]|$)/
const isDryRun = (form: string): boolean => DRY_RUN.test(form)

const PUBLISH: readonly Rule[] = [
  [/^git push(?:\s|$)/, "git push"],
  [/^(?:npm|pnpm|yarn|bun|cargo|poetry|uv|jsr|vsce|ovsx|lerna|changeset)\s(?:.*\s)?publish(?:\s|$)/s, "package publish"],
  [/^(?:twine upload|gem push|mvn\s(?:.*\s)?deploy|helm push|dotnet nuget push)(?:\s|$)/s, "package publish"],
  [/^(?:docker|podman) (?:image )?push(?:\s|$)/, "image push"],
  [/^gh release (?:create|upload|edit|delete)(?:\s|$)/, "gh release"],
  [/^(?:gh pr|glab mr) (?:create|merge)(?:\s|$)/, "pull request"],
  [/^gh repo (?:create|edit|delete|rename)(?:\s|$)/, "gh repo"],
]

const DEPLOY: readonly Rule[] = [
  [/^(?:vercel|netlify|netlify-cli|wrangler|fly|flyctl|firebase|sst|sam|cdk|serverless|sls|eb|railway)\s(?:.*\s)?(?:deploy|launch|up|remove|destroy|rollback|--prod)(?:\s|$)/s, "hosting deploy"],
  [/^vercel$/, "hosting deploy"],
  [/^kubectl\s(?:.*\s)?(?:apply|create|delete|replace|patch|scale|rollout|set|edit|drain|cordon|uncordon)(?:\s|$)/s, "kubectl change"],
  [/^helm\s(?:.*\s)?(?:install|upgrade|uninstall|rollback)(?:\s|$)/s, "helm change"],
  [/^(?:terraform|tofu|terragrunt)\s(?:.*\s)?(?:apply|destroy|import)(?:\s|$)/s, "terraform change"],
  [/^pulumi\s(?:.*\s)?(?:up|update|destroy)(?:\s|$)/s, "pulumi change"],
  [/^(?:gcloud|az)\s(?:.*\s)?(?:deploy|up)(?:\s|$)/s, "cloud deploy"],
  [/^aws\s(?:.*\s)?(?:deploy|create-stack|update-stack|delete-stack|update-service|update-function-code)(?:\s|$)/s, "cloud deploy"],
  [/^docker (?:stack deploy|service (?:create|update|rollback))(?:\s|$)/, "docker service"],
  [/^ansible-playbook(?:\s|$)/, "ansible playbook"],
  [/^gh workflow run(?:\s|$)/, "workflow run"],
  [/^(?:npm run|pnpm(?: run)?|yarn(?: run)?|bun(?: run)?|make|just|task) (?:deploy|release)(?:[:\w.-]*)(?:\s|$)/, "deploy script"],
]

/** Commands that write to other people. */
const MESSAGING: readonly Rule[] = [
  [/^(?:mail|mailx|sendmail|mutt|msmtp|swaks)(?:\s|$)/, "mail command"],
  [/^git send-email(?:\s|$)/, "mail command"],
  [/^(?:gh|glab) (?:issue|pr|mr) (?:create|comment|note|review|close|reopen|edit)(?:\s|$)/, "issue or review comment"],
]

export function publishCommand(command: string): string | undefined {
  return firstRule(command, PUBLISH, isDryRun)
}

export function deployCommand(command: string): string | undefined {
  return firstRule(command, DEPLOY, isDryRun)
}

/** Creating a pull request is `publish-push`, so it is left out here. */
export function messagingCommand(command: string): string | undefined {
  return firstRule(command, MESSAGING, (form) => /^(?:gh pr|glab mr) create/.test(form))
}

// --- upload-exfil ---

const isLoopback = (host: string): boolean => /^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\]|0\.0\.0\.0)$/.test(host)

/** Is this URL on this machine? A URL that does not parse is not. */
export function isLoopbackUrl(text: string): boolean {
  try {
    return isLoopback(new URL(/^https?:\/\//i.test(text) ? text : `http://${text}`).hostname)
  } catch {
    return false
  }
}

const URL_LIKE = /^(?:https?:\/\/|localhost(?:[:/]|$)|\d{1,3}(?:\.\d{1,3}){3}(?:[:/]|$)|\[[0-9a-f:]+\]|[\w-]+(?:\.[\w-]+)+(?:[:/]|$))/i

const BLANK = new RegExp(`[\\s'"${GAP}]+`)

/** Every address in the command is on this machine, and there is at least one. An address in a variable is not seen: false. */
function staysLocal(form: string): boolean {
  const urls = form.split(BLANK).filter((word) => URL_LIKE.test(word))
  return urls.length > 0 && urls.every(isLoopbackUrl)
}

const HTTP_SENDS: readonly Rule[] = [
  [/^curl\s(?:.*\s)?(?:-[a-zA-Z]*[dFT]|--(?:data(?:-[a-z]+)?|json|form(?:-string)?|upload-file))(?:[\s=@'"]|\S|$)/s, "curl with a body"],
  [/^curl\s(?:.*\s)?(?:-[a-zA-Z]*X\s*|--request[\s=]+)['"]?(?:POST|PUT|PATCH|DELETE)\b/is, "curl with a write method"],
  [/^wget\s(?:.*\s)?--(?:post-data|post-file|body-data|body-file)[\s=]/s, "wget with a body"],
  [/^wget\s(?:.*\s)?--method[\s=]+['"]?(?:POST|PUT|PATCH|DELETE)\b/is, "wget with a write method"],
  [/^(?:https?|xhs?)\s(?:.*\s)?(?:POST|PUT|PATCH|DELETE)\s/s, "http client write"],
]

const UPLOADS: readonly Rule[] = [
  [/^(?:scp|rsync)\s(?:.*\s)?['"]?(?:[\w.-]+@)?[\w.-]+:\S*\s*$/s, "copy to another machine"],
  [/^rsync\s(?:.*\s)?rsync:\/\/\S*\s*$/s, "copy to another machine"],
  [/^(?:sftp|ftp|lftp|nc|ncat|netcat|socat|telnet)\s/, "raw network client"],
  [/^aws\s(?=(?:.*\s)?s3 (?:cp|sync|mv)\s).*\s(?!['"]?s3:|-|(?:cp|sync|mv)\s)\S+\s+['"]?s3:\/\//s, "cloud storage upload"],
  [/^aws\s(?:.*\s)?s3api put-object(?:\s|$)/s, "cloud storage upload"],
  [/^(?:gsutil|gcloud storage)\s(?=(?:.*\s)?(?:cp|rsync|mv)\s)(?:.*\s)?['"]?gs:\/\/\S*\s*$/s, "cloud storage upload"],
  [/^rclone (?:copy|copyto|sync|move|moveto|bisync)(?:\s|$)/, "cloud storage upload"],
  [/^(?:s3cmd put|az storage blob upload\S*)(?:\s|$)/, "cloud storage upload"],
  [/^gh gist (?:create|edit)(?:\s|$)/, "gist upload"],
]

/** A command that sends data off this machine. Requests to localhost do not count. */
export function uploadCommand(command: string): string | undefined {
  return firstRule(command, HTTP_SENDS, staysLocal) ?? firstRule(command, UPLOADS)
}

// --- credentials ---

/** A path that holds secrets. Templates (`.env.example`) and public keys do not. */
const SECRET_PATH =
  /(?:^|[\s'"=@:/<(])(?:\.env(?:\.(?!example|sample|template|dist|defaults)[\w-]+)?|\.netrc|\.npmrc|\.pypirc|\.git-credentials|\.pgpass|id_(?:rsa|dsa|ecdsa|ed25519)|[\w.-]+\.(?:pem|p12|pfx|kdbx|key)|\.aws\/credentials|\.docker\/config\.json|\.kube\/config|\.config\/gh\/hosts\.yml|proc\/[\w-]+\/environ)(?=$|[\s'";|)*>])/
const SECRET_DIR = /(?:^|[\s'"=@:/])\.(?:ssh|gnupg)\/(?!(?:known_hosts|config|[\w.-]+\.pub)(?=$|[\s'"]))\S/

/** Commands that name a file without reading it. */
const NAMES_ONLY = /^(?:ls|stat|test|\[|touch|chmod|chown|echo|printf|mkdir|file|du|basename|dirname|realpath|readlink|find|which|rm|git (?:status|check-ignore|ls-files|log|rm))(?:\s|$)/

const SECRET_COMMANDS: readonly Rule[] = [
  [/^(?:printenv|env|export -p|set)$/, "prints the environment"],
  [/^printenv\s/, "prints the environment"],
  [/^gh auth (?:token|status\s(?:.*\s)?(?:-t|--show-token))(?:\s|$)/s, "prints a token"],
  [/^gcloud auth (?:application-default )?print-(?:access|identity)-token(?:\s|$)/, "prints a token"],
  [/^aws (?:configure (?:get|export-credentials)|sts (?:get-session-token|assume-role\S*)|secretsmanager get-secret-value|ssm get-parameters?)(?:\s|$)/, "reads a secret store"],
  [/^kubectl\s(?=(?:.*\s)?get\s)(?:.*\s)?secrets?(?:[\s/]|$)/s, "reads a secret store"],
  [/^(?:pass show|op (?:read|item get)|bw get|vault (?:kv get|read)|secret-tool (?:lookup|search)|security find-\S+-password|keepassxc-cli (?:show|export)|infisical (?:secrets|export)|doppler secrets|heroku config|git credential fill|pass [\w-]+\/\S+)(?:\s|$)/, "reads a secret store"],
]

const SECRET_FILE = "secret file"

/** A command that reads secrets: a secret store, the environment, or a file that holds them. */
export function credentialCommand(command: string): string | undefined {
  const label = firstRule(command, SECRET_COMMANDS)
  if (label) return label
  const forms = outboundForms(command)
  if (![command, ...forms].some((text) => SECRET_PATH.test(text) || SECRET_DIR.test(text))) return undefined
  const named = forms.every((form) => NAMES_ONLY.test(form)) && !command.includes("<")
  return named ? undefined : SECRET_FILE
}

/** A file path that holds secrets (`read`, `edit`, `external_directory`). */
export function credentialPath(path: string): string | undefined {
  return SECRET_PATH.test(path) || SECRET_DIR.test(path) ? SECRET_FILE : undefined
}
