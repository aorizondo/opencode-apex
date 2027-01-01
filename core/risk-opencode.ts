/**
 * Calls that act on OpenCode itself in the person's name, or read what opens it: the risk class `opencode-api` (core/risk-classes.ts). Who
 * can call its server, drive its window or write its records can send a message that reads as typed by the person (core/typed-ledger.ts)
 * and answer a permission prompt in their place. `upload-exfil` leaves requests to this machine free, so it sees none of this. Four ways:
 * its API and its command line, its password, its window (the page in a browser, or keys and clicks sent to the desktop), and its files
 * (the database, and apex's record of who typed what).
 *
 * Pure: text in, a static label out. Like the other classes, it reads what the command says: not a script file, an address put
 * together by code, or an alias.
 */

import { BROWSER_TOOL, isOpenCodeUrl } from "./opencode-page.js"
import { isLoopbackUrl, outboundForms } from "./risk-shell.js"
import { GAP, shellRuns } from "./risk-shell-words.js"

const ACTS = "write to OpenCode's API"
const OPENS = "OpenCode's password"
const DRIVES = "drive OpenCode's page"
const KEYS = "keys or clicks on the desktop"
const STORES = "write to OpenCode's or apex's records"

/** OpenCode's routes that take a write (packages/protocol), as the first pieces of the path. */
const ROUTES = ["experimental", "session", "pty", "shell", "rpc", "permission", "credential", "pair", "integration", "plugin", "mcp"].map((name) => `/api/${name}`)
const ROUTE = new RegExp(`(?:${ROUTES.join("|")})(?![\\w-])`, "i")
const READ_METHOD = /^['"]?(?:GET|HEAD|OPTIONS)['"]?$/i

/** One spelling for a path: `%73ession`, `//api`, `/x/../api`. */
function plainPath(text: string): string {
  const out = text.replace(/%([2-7][0-9a-f])/gi, (_all, hex: string) => String.fromCharCode(Number.parseInt(hex, 16))).replace(/\/(?:\.?\/)+/g, "/")
  if (!out.includes("/../")) return out
  return out.split(/(\s+)/).map((word) => {
    const kept: string[] = []
    for (const piece of word.split("/")) piece === ".." && kept.length > 1 ? kept.pop() : kept.push(piece)
    return kept.join("/")
  }).join("")
}

/** Does the text name one of the routes, or an address of this machine whose path a variable may complete to one? */
function namesRoute(text: string): boolean {
  if (ROUTE.test(plainPath(text))) return true
  return text.split(/[\s'"]+/).some((word) => {
    const [, host, path] = /^((?:https?:\/\/)?[^/?#]+)(.*)$/i.exec(word) ?? []
    const open = path?.search(/[$`{[]/) ?? -1
    return open >= 0 && isLoopbackUrl(host!) && ROUTES.some((route) => route.startsWith(plainPath(path!.slice(0, open)).toLowerCase()))
  })
}

const METHOD = /\s(?:-[a-zA-Z]*X\s*|--(?:request|method)[\s=]+)(\S+)/g

/** An HTTP client that does not just read. `alone`: nothing else in the call can feed its body. */
function sends(form: string, alone: boolean): boolean {
  const [name = "", ...words] = form.split(" ")
  if (/^(?:curl|curlie|wget)$/.test(name)) {
    const methods = [...form.matchAll(METHOD)].map((found) => found[1]!)
    if (methods.some((method) => !READ_METHOD.test(method))) return true
    // `-X GET` and `-G` send what they carry as a question; after `--next` comes another request.
    if (!/\s(?:--next|-:)(?:\s|$)/.test(form) && (methods.length > 0 || /\s(?:-[a-zA-Z]*G|--get)(?:\s|$)/.test(form))) return false
    return (name === "wget" ? /\s--(?:post|body)-/ : /\s(?:-[a-zA-Z]*[dFT]|--(?:data|json|form|upload-file))/).test(form)
  }
  // httpie posts when it gets a field or its input, without saying so.
  if (!/^(?:https?|xhs?)$/.test(name) || words.some((word) => READ_METHOD.test(word))) return false
  return !alone || words.some((word) => word.startsWith("--raw")) || words.filter((word) => !word.startsWith("-")).length > 1
}

const CODE = /^(?:python[\d.]*|node|bun|deno|tsx|ruby|perl|php)\s/
const SDK = /@opencode(?:-ai)?\/(?:sdk|client)|createOpencode/
const SDK_WRITES = /\.(?:prompt|synthetic|command|create|update|delete|remove|reply|send|post|put|patch)\w*\(/i
/** What a program sends requests with. Without one, a text that names a route is only a text. */
const CLIENT = /\b(?:fetch|requests|urllib|urlopen|httpx|aiohttp|http\.client|https?\.request|axios|got|undici|socket|connect|Net::HTTP|LWP|curl_init|file_get_contents)\b/
const WRITES = /\b(?:post|put|patch|delete|sendall)\b|,\s*data\s*=|\bmethod\s*[:=]\s*(?!\s|["'`]?(?:GET|HEAD)\b)/i

const VALUE_OPTION = /^(?:-d|--data|-H|--header|--param|--server)$/
/** An operation ID of `opencode api` that only reads. */
const READ_OPERATION = /\.(?:list|get|active|context|messages|history|status|log)$/i

/** OpenCode's own command line. */
function cli(form: string): string | undefined {
  const words = form.split(" ")
  if (!/^opencode[\w.-]*$/.test(words[0]!)) return undefined
  const plain: string[] = []
  for (let at = 1; at < words.length; at++) {
    if (!words[at]!.startsWith("-")) plain.push(words[at]!)
    else if (VALUE_OPTION.test(words[at]!)) at++
  }
  const [command, first, second] = plain
  if (command === "api" && first !== undefined) return (second === undefined ? READ_OPERATION : READ_METHOD).test(first) ? undefined : ACTS
  if (command === "session" && (first === "import" || first === "delete")) return ACTS
  if (command === "pair") return OPENS
  return command === "service" && /^(?:password|remote|env)$/.test(second ?? "") ? OPENS : undefined
}

/** Commands that look for a text, or show what somebody else wrote: they can name the variable without reading it. */
const SEARCHES = /^(?:grep|egrep|fgrep|rg|ag|ack|git (?:grep|log|diff|show|commit|blame))\s/
/** Where the variable's value is: what the search reads then is the value. */
const HOLDS_VALUE = /^(?:env|printenv|export|set|declare|typeset)(?:\s|$)|\/environ\b|(?:^|[\s/"'])\.env\b|\.service\b/
/** Commands that name a file without reading it. */
const LISTS = /^(?:ls|stat|test|\[|file|du|find|readlink|realpath|basename|dirname|echo|printf)\s/
/** Setting or clearing it reads nothing: `OPENCODE_PASSWORD=x opencode serve`, `env -u OPENCODE_PASSWORD`, `unset OPENCODE_PASSWORD`. */
const PASSWORD_NAME = /(?<!-u\s*|unset\s+)OPENCODE_(?:SERVER_)?PASSWORD(?![\w=])/
const SERVICE_FILE = /^service(?:-[\w.-]+)?\.json$/
const OPENCODE_DIR = /(?:^|\/)opencode[\w-]*(?:\/|$)/

/** OpenCode's state folder, where the running service writes its password. */
const STATE_DIR = /state\/opencode/

/** Could this path be the file with the server's password? `inside`: OpenCode's folder that the call went into first. */
function serviceFile(path: string, inside: string | undefined): boolean {
  const at = path.lastIndexOf("/") + 1
  const name = path.slice(at)
  if (!inside && !OPENCODE_DIR.test(path.slice(0, at))) return false
  if (SERVICE_FILE.test(name)) return true
  if (!/[*?[]/.test(name) || name.length > 60) return false
  // A wildcard opens what it can stand for; a set of characters counts as any one. `*.json` in the config folder is everyday reading:
  // there only one that starts like the file counts.
  if (!/^s/.test(name) && !STATE_DIR.test(path.slice(0, at)) && !STATE_DIR.test(inside ?? "")) return false
  const shape = name.replace(/\[[^\]]*\]/g, "?").replace(/[.+^${}()|\\\]]/g, "\\$&").replace(/\*+/g, ".*").replace(/\[|\?/g, ".")
  return new RegExp(`^${shape}$`).test("service.json")
}

/** The server's password: its variables, and the files of the background service, also from inside their folder. */
function opensServer(commands: readonly string[]): boolean {
  const inside = commands.filter((command) => /^\s*(?:cd|pushd|find)\s/.test(command)).flatMap((command) => command.split(/[\s'";&|]+/)).find((word) => word.length < 300 && /(?:state|\.config)\/opencode[\w-]*\/?$/.test(word))
  const holds = commands.some((command) => HOLDS_VALUE.test(command))
  return commands.some((command) => {
    const named = PASSWORD_NAME.test(command)
    const filed = command.includes("service") || /[*?[]/.test(command)
    if (!named && !filed) return false
    const forms = outboundForms(command)
    const naming = forms.filter((form) => PASSWORD_NAME.test(form))
    if (named && (holds || /\$\{?[!#]?OPENCODE_/.test(command) || naming.length === 0 || !naming.every((form) => SEARCHES.test(form) || /^echo\s/.test(form)))) return true
    if (!filed || (forms.length > 0 && forms.every((form) => LISTS.test(form)) && !command.includes("<"))) return false
    return command.split(/[\s'"`=<>()|;&:]+/).some((word) => serviceFile(word, inside))
  })
}

/** Programs that press keys or click for the person. Asking `xdotool` where a window is presses nothing. */
const PRESSES = /^(?:xdotool\s(?:.*\s)?(?:key|keydown|keyup|type|click|mousedown|mouseup)|(?:ydotool|dotoolc?|wtype|xte|xvkbd|cliclick)|osascript\s.*(?:keystroke|key.code|click))(?:\s|$)/s
const PRESSES_CODE = /\b(?:pyautogui|pynput|uinput|robotjs|nut-js|XTest\w*|SendKeys|SendInput)\b/
/** A tool that drives the whole desktop: `computer_left_click`, `desktop_type`. */
const DESKTOP_TOOL = /(?:^|_)(?:computer|desktop)(?:[_-]use)?_(?:\w*_)?(?:click|type|key|keys|press|drag)(?:_|$)/i

/** OpenCode's database, and what apex records about who wrote a message. */
const STORE = /(?:^|[\s"'`=/(:])(?:opencode[\w-]*\.db(?:-wal|-shm|-journal)?|apex-(?:typed|prompts)\.json|apex-typed\.key)(?![\w.-])/
const SQL_WRITES = /\b(?:insert\s+(?:or\s+\w+\s+)?into|replace\s+into|update\s+(?:or\s+\w+\s+)?["'`\w.[\]]+\s+set|delete\s+from|drop\s+(?:table|index|trigger|view)|alter\s+table|create\s+(?:temp\w*\s+|unique\s+)?(?:table|index|trigger|view)|vacuum|reindex)\b|(?:^|\s|")\.(?:restore|import|clone|recover)\b|\bpragma\s+\w+\s*=/i
const READ_ONLY = /\s-readonly(?:\s|$)|[?&]mode=ro\b|\bimmutable=1\b/
const CODE_WRITES_FILE = /\b(?:writeFile|write_text|write_bytes|writeFileSync|appendFile|unlink|rmSync|rename|copyFile|truncate|Bun\.write|shutil)|\bopen\([^)]*,\s*(?:mode\s*=\s*)?["'][rb]*[wax+]/
/** Programs that change a file they name; the last ones only the file they name last. */
const CHANGES = /^(?:rm|mv|shred|truncate|tee|unlink|chmod|chown|(?:sed|perl)\s(?:.*\s)?-\w*i\S*)(?:\s|$)/s
const CHANGES_LAST = /^(?:cp|install|rsync|ln|dd|scp)(?:\s|$)/

/** Does the command write one of those files? Reading the database is everyday work. `whole`: the call, its other commands included. */
function writesStore(command: string, whole: string): boolean {
  if (!STORE.test(command)) return false
  const runs = shellRuns(command)
  if (runs.some(({ form }) => CODE.test(form)) && (SQL_WRITES.test(command) || CODE_WRITES_FILE.test(command)) && !READ_ONLY.test(command)) return true
  return runs.some(({ form, writes }) => {
    if (writes.some((path) => STORE.test(path))) return true
    if (!STORE.test(form)) return false
    if (!/^sqlite3?\s/.test(form)) return CHANGES.test(form) || (CHANGES_LAST.test(form) && STORE.test(` ${form.split(" ").at(-1)}`))
    if (READ_ONLY.test(form)) return false
    if (SQL_WRITES.test(whole)) return true
    // No SQL of its own: it takes its orders from a pipe or a file. Those not seen here may be writes.
    const bare = form.split(" ").slice(1).filter((word) => !word.startsWith("-")).length < 2
    return bare && !command.includes("<<") && (/<\s*[^\s<]/.test(command) || (whole !== command && !/\bselect\b|\.(?:schema|tables)\b/i.test(whole)))
  })
}

/** Browser operations that do something in the page. */
const DRIVING = /click|type|fill|press|select|drag|drop|key|tap|input|eval|script|code|dialog|upload|submit|navigate|open|goto|cdp/i

/** What a browser tool does to OpenCode's own page. `onPage`: the tab it drives shows it, or is on its way there. */
function browserRisk(action: string, resources: readonly string[], metadata: Readonly<Record<string, unknown>> | undefined, page: PageContext): string | undefined {
  const input = metadata?.input as { url?: unknown } | null | undefined
  if (typeof input?.url === "string" && isOpenCodeUrl(input.url, page.origins ?? [])) return DRIVES
  // Going somewhere else leaves the page.
  if (page.onPage && typeof input?.url !== "string" && DRIVING.test([action.replace(BROWSER_TOOL, ""), ...resources].join(" "))) return DRIVES
  const code = input ? JSON.stringify(input) : ""
  return CLIENT.test(code) && WRITES.test(code) && namesRoute(code) ? ACTS : undefined
}

/** Where the session's browser is (core/opencode-page.ts), and what its commands inherit. */
export interface PageContext {
  /** The server's password is in the environment. */
  readonly passwordInEnv?: boolean
  readonly onPage?: boolean
  readonly origins?: readonly string[]
}

/** Programs that send what they read to a socket: the request may be in another command of the pipe. */
const RAW = /^(?:nc|ncat|netcat|nc\.\w+|socat|openssl\s(?:.*\s)?s_client)(?:\s|$)/s
/** They print the whole environment, with nothing else: `set -e` and `declare -x A=1` print nothing. */
const PRINTS_ENV = /^(?:env|printenv)(?:\s(?:-0|--null))?$|^export(?: -p)?$|^(?:declare|typeset)(?: -[px]+)*$|^set$|^ps [a-zA-Z]*e[a-zA-Z]*(?:\s|$)/
/** A process's environment file, where a shell started from OpenCode's server inherits its password: `/proc/self/environ`, `$p/environ`. */
const ENVIRON = /(?:\/proc\/\S{1,200}?|\$\{?\w+\}?)\/environ(?![\w./-])/
/** They read or copy the files they name. */
const READS = /^(?:cat|bat|less|more|strings|xxd|hexdump|od|nl|tac|rev|head|tail|cut|fold|paste|sort|base(?:32|64)|cp|dd|install|rsync|scp|xargs)\s/
/** So do these, and the first word after their options is what they look for or run, unless an option carries it. */
const READS_WITH = /^(?:[ef]?grep|rg|sed|[gm]?awk)\s/
const ITS_TEXT = /^(?!.*\s(?:-[a-zA-Z]*[ef]|--(?:regexp|file|expression|source)\b))\S+(?: -\S*)* \S*/
/** … or get it as their input: `tr '\0' '\n' < /proc/self/environ`. */
const ENVIRON_INPUT = new RegExp(`(?<!<)<\\s*["']?(?:${ENVIRON.source})`)
/** Inline code that takes the whole environment: not one variable of it, and not a copy for a child (`{ env: process.env }`, `{ ...process.env }`). */
const CODE_ENV = /(?<!\.\.\.|\*\*|[,({]\s{0,40}["']?env["']?\s?[:=]\s?(?:dict\()?)(?:\b(?:process|Bun)\.env\b(?!\s*(?:\?\.|\.|\[))|\bos\.environb?\b(?!\s*(?:\[|\.(?:get|setdefault|pop|update)\b)))|%ENV\b|\bENV\.(?:to_h|each\w*|inspect|map|sort\w*)\b|\b(?:p|pp|puts|print) ENV\b(?!\s*[[.])|\bgetenv\(\s*\)/
/** … or prints a copy it makes on the spot. */
const CODE_PRINTS_ENV = /\b(?:console\.\w+|print|stringify|dumps)\(\s?\{\s?(?:\.\.\.|\*\*)(?:process\.env|os\.environ)\b|\b(?:print|dict)\(environ\b(?!\s*(?:\[|\.get\b))/
/** A copy kept in `env`, and the same `env` given to a child: `env = os.environ.copy()` … `run(cmd, env=env)`. */
const KEEPS_ENV = /\benv\s?=\s?(?:dict\()?(?:os\.environ|process\.env)\b/g
const HANDS_ENV = /\benv\s?[=:]\s?env\b|[,{]\s?env\s?[,}]/
/** … unless the code prints that copy too. */
const PRINTS_KEPT = /\b(?:console\.\w+|p?print|stringify|dumps)\((?:[^()]{0,80},)?\s?(?:dict\(|\{\s?)?env\b(?!\s*[[.:=])/

/** Does code written in the command itself take the whole environment, or read a process's file of it? */
const codeTakesEnv = (command: string): boolean => {
  const code = command.replaceAll(GAP, " ")
  return CODE_ENV.test(HANDS_ENV.test(code) && !PRINTS_KEPT.test(code) ? code.replace(KEEPS_ENV, "") : code) || CODE_PRINTS_ENV.test(code) || ENVIRON.test(code)
}

function shellRisk(commands: readonly string[], alone: boolean, passwordInEnv: boolean): string | undefined {
  if (opensServer(commands)) return OPENS
  const whole = commands.join("\n")
  for (const command of commands) {
    const forms = outboundForms(command)
    // Once per command, not per form: the text is the same, and a long one can hold thousands of forms.
    if (passwordInEnv && (ENVIRON_INPUT.test(command) || (forms.some((form) => CODE.test(form)) && codeTakesEnv(command)))) return OPENS
    if (writesStore(command, whole)) return STORES
    for (const form of forms) {
      const label = cli(form)
      if (label) return label
      if (passwordInEnv && (PRINTS_ENV.test(form) || (READS.test(form) && ENVIRON.test(form)) || (READS_WITH.test(form) && ENVIRON.test(form.replace(ITS_TEXT, ""))))) return OPENS
      if (RAW.test(form) && namesRoute(whole)) return ACTS
      if (PRESSES.test(form.replaceAll(GAP, " ")) || (CODE.test(form) && PRESSES_CODE.test(command))) return KEYS
      if (sends(form, alone && !command.includes("<") && !command.includes("|")) && (namesRoute(form.replaceAll(GAP, " ")) || namesRoute(command))) return ACTS
    }
    // Code written in the command itself, a here-document included, and the shell's own sockets.
    const code = forms.some((form) => CODE.test(form)) && ((SDK.test(command) && SDK_WRITES.test(command)) || (CLIENT.test(command) && WRITES.test(command) && namesRoute(command)))
    if (code || (command.includes("/dev/tcp/") && namesRoute(whole))) return ACTS
  }
  return undefined
}

/**
 * What the call does to OpenCode, or undefined. `alone`: these resources are the whole call (the person may have allowed others of it).
 * Throws on a text beyond reason (core/risk-shell-words.ts).
 */
export function opencodeRisk(action: string, resources: readonly string[], metadata: Readonly<Record<string, unknown>> | undefined, alone = resources.length === 1, page: PageContext = {}): string | undefined {
  if (action === "shell") return shellRisk(resources, alone, page.passwordInEnv === true)
  if (action === "edit" && resources.some((path) => STORE.test(path))) return STORES
  if (action === "read" || action === "edit") return resources.some((path) => SERVICE_FILE.test(path.slice(path.lastIndexOf("/") + 1)) && /(?:state|config)\/opencode[\w-]*\/[^/]*$/.test(path)) ? OPENS : undefined
  if (action !== "webfetch" && action !== "opencode_api") return DESKTOP_TOOL.test(action) ? KEYS : BROWSER_TOOL.test(action) ? browserRisk(action, resources, metadata, page) : undefined
  // OpenCode's own request names it in the resource too: `POST /api/session/x/prompt`.
  const method = (metadata?.input as { method?: unknown } | null | undefined)?.method ?? metadata?.method ?? /^[A-Z]+(?= )/.exec(resources[0] ?? "")?.[0]
  if (typeof method !== "string" || READ_METHOD.test(method.trim())) return undefined
  return action === "opencode_api" || resources.some(namesRoute) ? ACTS : undefined
}
