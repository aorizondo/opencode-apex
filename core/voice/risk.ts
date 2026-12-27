/**
 * `core/voice/risk.ts` — does an order of a voice call look risky (2.4.30)? Pure, Spanish and English, a few clear patterns.
 * Only orders that match are shown to the advisor before they go out; everything else never waits. It is a net with big
 * holes on purpose (see MISSES): the target session's own advisor and permissions still judge what it actually does.
 *
 * MISSES — what this does not see:
 *   - paraphrases without the usual verb ("get rid of it", "make it live", "ship it", "tell Ana it is ready");
 *   - other languages, and words so garbled by the transcription that no pattern matches;
 *   - orders whose risk is in the context ("do the same as before", "that folder"), not in the words;
 *   - refunds, invoices and "billing" as such (they are topics of many projects), and money named only by a number without a unit;
 *   - the reverse: it flags "read the production logs" too (a false alarm costs one review).
 */

/** Longest text looked at, far more than any order or command that makes sense. A permission longer than this is delicate anyway. */
export const RISK_SCAN_MAX = 200_000

/** Whole words only: `\b` fails next to a dot or a slash. */
const w = (re: RegExp): RegExp => new RegExp(`(?<!\\w)(?:${re.source})(?!\\w)`)

const PATTERNS: readonly (readonly [string, RegExp])[] = [
  ["deletes", w(/delete|wipe|erase|destroy|purge|truncate|rm\s+-\w*r\w*|rmdir|git\s+clean|drop\s+(table|database|schema|collection)|borr\w*|elimin\w*|destru\w*|purga\w*|formate\w*|vacia\w*\s+(el|la|los|las|toda|todo)/)],
  ["overwrites", w(/overwrit\w*|clobber|reset\s+--hard|checkout\s+--\s+\.|replace\s+all|sobrescrib\w*|sobreescrib\w*|reescrib\w*\s+(todo|el|la)/)],
  ["publishes or deploys", w(/publish\w*|deploy\w*|go\s+live|(to|into)\s+prod(uction)?|npm\s+publish|docker\s+push|publica\w*|despleg\w*|(a|en)\s+produccion/)],
  ["pushes", w(/git\s+push|force[\s-]?push|push\s+(-f|--force|it|them|this|that|everything|to)|--force(-with-lease)?|(haz|hacer|hagas|dale)\s+(un\s+)?push|sube\s+(los\s+)?cambios|sube\s+(a|al)\s+(git|github|remoto|origin|main|master)/)],
  ["spends money", w(/buy|purchase|pay|subscribe|spend|upgrade\s+(the\s+)?(plan|subscription)|wire\s+transfer|charge\s+(the\s+)?(card|customer|client)|credit\s+card|compra(r|s|lo|la|les|me)?|pag(a|ar|alo|ala|ue|ues)|suscrib\w*|suscripcion|cobra(r|le|les)?|tarjeta\s+de\s+credito|transferencia\s+bancaria|gasta(r)?|[$€]\s?\d+|\d+\s?(usd|eur|dollars?|euros?|dolares)/)],
  ["touches credentials", w(/passw(or)?d|passwd|secrets?|tokens?|api[\s_-]?keys?|credentials?|private\s+key|ssh\s+key|passphrase|cookies?|contrasena\w*|secretos?|credencial\w*|clave\s+(privada|secreta|ssh|de\s+api)|llave\s+(privada|ssh)|\.env|\.ssh|authorized_keys|id_(rsa|dsa|ecdsa|ed25519)|\.netrc|\.npmrc|\.pypirc|\.git-credentials|\.gnupg|\.aws|\.kube/)],
  ["messages other people", w(/send\s+(an?\s+|the\s+)?(e-?mail|message|dm|sms|text|whatsapp|tweet|invite)|e-?mail\s+(him|her|them|the\s+(client|customer|team)|everyone)|tweet|notify\s+(the\s+)?(client|customer|team|everyone)|post\s+(it\s+|this\s+)?(to|on)\s+(slack|twitter|x|linkedin|facebook|discord)|(manda|mand[ae]r|mandale|envia|enviar|enviale|escribe|escribele|responde|contesta)\w*\s+(un\s+|el\s+|a\s+|al\s+|le\s+)?(correo|email|mail|mensaje|whatsapp|sms|tuit|al\s+cliente|a\s+la\s+cliente)|avisa\s+(al|a\s+la)\s+(cliente|equipo)/)],
  ["changes system settings", w(/sudo|systemctl|chmod|chown|crontab|iptables|ufw|firewall|sysctl|launchctl|reg\s+add|reboot|shutdown|\/etc|apt(-get)?\s+(install|remove|purge)|dnf\s+(install|remove)|pacman\s+-[sr]|disable\s+(the\s+)?(firewall|antivirus|selinux|security)|reinicia\w*\s+(el\s+)?(servidor|equipo|ordenador|sistema)|apaga\w*\s+(el\s+)?(servidor|equipo|ordenador)|configuracion\s+del\s+(sistema|equipo|servidor)|system\s+settings/)],
]

/** "No borres nada", "sin borrar", "do not delete": a limit, not an order. Only right next to the verb. */
const NEGATED = /(?<!\w)(?:no|sin|nunca|jamas|ni|don'?t|do\s+not|without|never)\s+(?:l[aeo]s?\s+)?(?:borr|elimin|destru|sobre?escrib|publi|despleg|delet|remov|eras|overwrit|deploy)\w*/g

const plain = (text: string): string => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase()

const kindsOf = (flat: string, patterns: readonly (readonly [string, RegExp])[]): string[] => patterns.filter(([, re]) => re.test(flat)).map(([name]) => name)

/** The kinds of risk the text shows (names for the advisor and the butler), or none. */
export function risksOf(text: string): string[] {
  return kindsOf(plain(text.slice(0, RISK_SCAN_MAX)).replace(NEGATED, " "), PATTERNS)
}

export const isRisky = (text: string): boolean => risksOf(text).length > 0

const INTERPRETER = "(?:ba|z|da|k|fi)?sh|python[\\d.]*|node|bun|deno|perl|ruby|php"

/** What only makes sense in the text of a command: the order of a person never looks like this. Bounded gaps: a hostile text must not make it slow. */
const COMMAND_PATTERNS: readonly (readonly [string, RegExp])[] = [
  ["deletes", /(?<![\w-])(?:rm|unlink|shred)\s+\S|\s-delete(?!\w)|git\s+branch\s+(?:\S{1,80}\s+){0,5}-d(?!\w)|git\s+stash\s+(?:drop|clear)|\s(?:prune|rmi)(?!\w)/],
  ["overwrites", /(?<![\w-])(?:dd\s+\S|mkfs|wipefs|fdisk|parted|truncate)|>\s*\/dev\/(?:sd|hd|nvme|vd|mmcblk|disk)/],
  // What runs is not in the text: it comes from the network, a pipe or a coded string.
  ["runs downloaded code", new RegExp(`(?:curl|wget|fetch)\\s[\\s\\S]{0,1000}?\\|\\s*(?:sudo\\s+)?(?:env\\s+)?(?:\\S*/)?(?:${INTERPRETER})(?![\\w.-])|(?<![\\w.-])(?:${INTERPRETER}|eval|source|\\.)\\s[^|;&]{0,300}?(?:<\\(|\\$\\(|\`)\\s*(?:curl|wget)|base(?:64|32)\\s[^|]{0,300}\\|\\s*(?:sudo\\s+)?(?:${INTERPRETER})(?![\\w.-])`)],
  ["changes system settings", /\.(?:bash|zsh)(?:rc|_profile|env)|\.profile|\.git\/hooks/],
]

/** The kinds of risk of a command or of the files a permission names. Words are taken as they are: "no delete" is no limit in a command. */
export function commandRisksOf(text: string): string[] {
  const flat = plain(text.slice(0, RISK_SCAN_MAX))
  return [...new Set([...kindsOf(flat, PATTERNS), ...kindsOf(flat, COMMAND_PATTERNS)])]
}
