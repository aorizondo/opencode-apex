/**
 * `core/voice/risk.ts` — does an order of a voice call look risky (2.4.30)? Pure, Spanish and English, a few clear patterns.
 * Only orders that match are shown to the advisor before they go out; everything else never waits. It is a net with big
 * holes on purpose (see MISSES): the target session's own advisor and permissions still judge what it actually does.
 *
 * MISSES — what this does not see:
 *   - paraphrases without the usual verb ("get rid of it", "make it live", "ship it", "tell Ana it is ready");
 *   - other languages, and words so garbled by the transcription that no pattern matches;
 *   - orders whose risk is in the context ("do the same as before", "that folder"), not in the words;
 *   - a risk further than the first RISK_SCAN_MAX characters of a very long text;
 *   - refunds, invoices and "billing" as such (they are topics of many projects), and money named only by a number without a unit;
 *   - the reverse: it flags "read the production logs" too (a false alarm costs one review).
 */

/** Longest text looked at. */
export const RISK_SCAN_MAX = 4000

/** Whole words only: `\b` fails next to a dot or a slash. */
const w = (re: RegExp): RegExp => new RegExp(`(?<!\\w)(?:${re.source})(?!\\w)`)

const PATTERNS: readonly (readonly [string, RegExp])[] = [
  ["deletes", w(/delete|wipe|erase|destroy|purge|truncate|rm\s+-\w*r\w*|rmdir|git\s+clean|drop\s+(table|database|schema|collection)|borr\w*|elimin\w*|destru\w*|purga\w*|formate\w*|vacia\w*\s+(el|la|los|las|toda|todo)/)],
  ["overwrites", w(/overwrit\w*|clobber|reset\s+--hard|checkout\s+--\s+\.|replace\s+all|sobrescrib\w*|sobreescrib\w*|reescrib\w*\s+(todo|el|la)/)],
  ["publishes or deploys", w(/publish\w*|deploy\w*|go\s+live|(to|into)\s+prod(uction)?|npm\s+publish|docker\s+push|publica\w*|despleg\w*|(a|en)\s+produccion/)],
  ["pushes", w(/git\s+push|force[\s-]?push|push\s+(-f|--force|it|them|this|that|everything|to)|--force(-with-lease)?|(haz|hacer|hagas|dale)\s+(un\s+)?push|sube\s+(los\s+)?cambios|sube\s+(a|al)\s+(git|github|remoto|origin|main|master)/)],
  ["spends money", w(/buy|purchase|pay|subscribe|spend|upgrade\s+(the\s+)?(plan|subscription)|wire\s+transfer|charge\s+(the\s+)?(card|customer|client)|credit\s+card|compra(r|s|lo|la|les|me)?|pag(a|ar|alo|ala|ue|ues)|suscrib\w*|suscripcion|cobra(r|le|les)?|tarjeta\s+de\s+credito|transferencia\s+bancaria|gasta(r)?|[$€]\s?\d+|\d+\s?(usd|eur|dollars?|euros?|dolares)/)],
  ["touches credentials", w(/passw(or)?d|passwd|secrets?|tokens?|api[\s_-]?keys?|credentials?|private\s+key|ssh\s+key|passphrase|cookies?|contrasena\w*|secretos?|credencial\w*|clave\s+(privada|secreta|ssh|de\s+api)|llave\s+(privada|ssh)|\.env/)],
  ["messages other people", w(/send\s+(an?\s+|the\s+)?(e-?mail|message|dm|sms|text|whatsapp|tweet|invite)|e-?mail\s+(him|her|them|the\s+(client|customer|team)|everyone)|tweet|notify\s+(the\s+)?(client|customer|team|everyone)|post\s+(it\s+|this\s+)?(to|on)\s+(slack|twitter|x|linkedin|facebook|discord)|(manda|mand[ae]r|mandale|envia|enviar|enviale|escribe|escribele|responde|contesta)\w*\s+(un\s+|el\s+|a\s+|al\s+|le\s+)?(correo|email|mail|mensaje|whatsapp|sms|tuit|al\s+cliente|a\s+la\s+cliente)|avisa\s+(al|a\s+la)\s+(cliente|equipo)/)],
  ["changes system settings", w(/sudo|systemctl|chmod|chown|crontab|iptables|ufw|firewall|sysctl|launchctl|reg\s+add|reboot|shutdown|\/etc|apt(-get)?\s+(install|remove|purge)|dnf\s+(install|remove)|pacman\s+-[sr]|disable\s+(the\s+)?(firewall|antivirus|selinux|security)|reinicia\w*\s+(el\s+)?(servidor|equipo|ordenador|sistema)|apaga\w*\s+(el\s+)?(servidor|equipo|ordenador)|configuracion\s+del\s+(sistema|equipo|servidor)|system\s+settings/)],
]

/** "No borres nada", "sin borrar", "do not delete": a limit, not an order. Only right next to the verb. */
const NEGATED = /(?<!\w)(?:no|sin|nunca|jamas|ni|don'?t|do\s+not|without|never)\s+(?:l[aeo]s?\s+)?(?:borr|elimin|destru|sobre?escrib|publi|despleg|delet|remov|eras|overwrit|deploy)\w*/g

const plain = (text: string): string => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase()

/** The kinds of risk the text shows (names for the advisor and the brain), or none. */
export function risksOf(text: string): string[] {
  const flat = plain(text.slice(0, RISK_SCAN_MAX)).replace(NEGATED, " ")
  return PATTERNS.filter(([, re]) => re.test(flat)).map(([name]) => name)
}

export const isRisky = (text: string): boolean => risksOf(text).length > 0
