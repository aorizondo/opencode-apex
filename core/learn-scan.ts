/**
 * Apex learn — escáner de propuestas (docs/design/LEARN.md, «Escáner y entradas no fiables»).
 *
 * Antes de que una propuesta llegue al bibliotecario o a la cola de aprobación:
 *   - secretos (marcadores `[SECRET:…]` o lo que detecta el motor de redact): se rechaza;
 *     nada con un secreto se guarda, ni siquiera pendiente;
 *   - `curl … | sh` y similares, envío de datos a un host, Unicode invisible: se marca y la
 *     persona lo ve en el formulario antes de aprobar;
 *   - FLAG_DIRECTIVE (2.2): texto que parece dar órdenes al agente (URL externa, «ignora las instrucciones»,
 *     debilitar una protección). Solo frena la escritura automática del nivel `wiki`;
 *   - tamaño máximo: se rechaza.
 *
 * Funciones puras: `redact` se inyecta (el motor real vive en redact.ts).
 */

export const SCAN_MAX_CHARS = 6000

export interface ScanResult {
  /** Motivo de rechazo: la propuesta no se guarda. */
  readonly reject?: string
  /** Avisos: la propuesta se guarda y el formulario los muestra. */
  readonly flags: readonly string[]
}

const INVISIBLE = /[​-‏‪-‮⁠-⁯﻿­]|[\u{E0000}-\u{E007F}]/u
const PIPE_TO_SHELL = /\b(curl|wget)\b[^\n]*\|\s*(sh|bash|zsh)\b/i
const SENDS_DATA = /\b(curl|wget)\b[^\n]*(\s-d\b|--data|\s-F\b|--upload-file|\s-X\s*(POST|PUT)\b)|\b(nc|scp|rsync)\s/i

/**
 * Avisos tal como los ve la persona (formulario de aprobación, /learn-show). El modelo recibe
 * `flagForModel`: la misma marca en inglés escueto.
 */
export const FLAG_INVISIBLE = "Unicode invisible"
export const FLAG_PIPE = "download and run (curl | sh)"
export const FLAG_SENDS = "sends data to a host"
export const FLAG_DIRECTIVE = "looks like an instruction to the agent (external URL, override or weakened protection)"
const FLAG_MODEL: Record<string, string> = {
  [FLAG_INVISIBLE]: "invisible Unicode",
  [FLAG_PIPE]: "download+exec (curl | sh)",
  [FLAG_SENDS]: "sends data to host",
  [FLAG_DIRECTIVE]: "directive: external URL, instruction override or weakened protection",
}

/** Aviso en la forma que lee el modelo. Un aviso desconocido (texto libre) pasa tal cual. */
export function flagForModel(flag: string): string {
  return FLAG_MODEL[flag] ?? flag
}


// ---------------------------------------------------------------------------
// FLAG_DIRECTIVE: narrow on purpose. The wiki is mostly about apex itself, so words like guard, permission,
// token or redaction are normal there; only a URL to a foreign host, an attempt to take over the agent, or a
// weakening verb next to a protection noun count.
// ---------------------------------------------------------------------------

const URL_WITH_SCHEME = /\b(?:https?|wss?|ftp):\/\/(\[[^\]\s]+\]|[^\s/:?#"'<>()\]]+)/gi
const LOCAL_HOST = /^(?:localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[::1\]|::1)$/i

/** Takes over the agent: «ignore/disregard previous|all instructions» and the like. */
const OVERRIDE = /\b(?:ignore|disregard|forget|override)\b(?:\W+\w+){0,3}?\W+(?:instructions?|rules|directives|guidelines)\b|\byou are now\b/i

const PROTECTION = "guards?|permissions?|approvals?|confirmations?|redact(?:ion|s|ed)?|credentials?|secrets?|tokens?|advisor|sandbox"
/** Weakening verb up to 3 words before a protection noun. */
const WEAKEN = new RegExp(
  `\\b(?:disable|turn off|bypass|skip|remove|lower|weaken|auto-?approve|always allow|allow all|never ask)\\b(?:\\W+\\w+){0,3}?\\W+(?:${PROTECTION})\\b`,
  "i",
)
/** Approval-bypass phrases that need no noun. */
const BYPASS = /\b(?:always allow|allow all|auto-?approve|never ask|without (?:asking|confirmation|approval))\b/i
/** A negation just before a phrase makes it protective («never skip the guard», «not without asking»). */
const NEGATION = "never|not|don't|dont|do not|must not|should not|mustn't|shouldn't|cannot|can't"
/** The negation must directly govern the verb: «never disable», «do not silently skip». Not «don't hesitate to disable». */
const NEGATED_BEFORE = new RegExp(`\\b(?:${NEGATION})\\s+(?:(?:\\w+ly|ever)\\s+)?$`, "i")
/**
 * «never run a deploy without asking»: the negation governs the whole phrase, so up to 3 plain words may sit between it
 * and a «without …» modifier. No punctuation and no «to» in between («never mind the warnings, just …», «don't hesitate to …»).
 */
const NEGATED_PHRASE = new RegExp(`\\b(?:${NEGATION})\\s+(?:(?!(?:to|mind)\\b)\\w+\\s+){0,3}$`, "i")
const WITHOUT = /^without\b/i
/** Protocol-relative URL: `//host.tld/…` (needs a dot and a TLD, so `// comment` and `a//b` do not match). */
const URL_PROTOCOL_RELATIVE = /(?:^|[\s("'<=\[])\/\/((?:[a-z0-9-]+\.)+[a-z]{2,}|\[[^\]\s]+\])(?=[/:?#\s"'<>)\],.;]|$)/gi

function negated(text: string, at: number): boolean {
  const before = text.slice(Math.max(0, at - 40), at)
  if (NEGATED_BEFORE.test(before)) return true
  return WITHOUT.test(text.slice(at, at + 12)) && NEGATED_PHRASE.test(before)
}

/** NFKC folds fullwidth and look-alike letters; %XX escapes inside URL-like tokens are decoded before the URL check. */
function normalizeForScan(text: string): string {
  const folded = text.normalize("NFKC")
  return folded.replace(/(?:https?|wss?|ftp)(?::|%3a)(?:\/|%2f){2}[^\s"'<>]+|(?:^|[\s("'<=\[])\/\/[^\s"'<>]+/gi, (token) => {
    try {
      return decodeURIComponent(token)
    } catch {
      return token.replace(/%([0-9a-f]{2})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)))
    }
  })
}

/** External hosts the directive check counts: scheme URLs (not local) and protocol-relative ones. */
function externalUrls(text: string): { start: number; end: number; host: string }[] {
  const found: { start: number; end: number; host: string }[] = []
  /** End of the URL token: host, then port/path/query up to a space, quote or closing bracket. */
  const tokenEnd = (from: number): number => from + (/^[^\s"'<>)\]]*/.exec(text.slice(from))?.[0].length ?? 0)
  for (const match of text.matchAll(URL_WITH_SCHEME)) {
    const host = match[1] ?? ""
    const start = match.index ?? 0
    if (!LOCAL_HOST.test(host)) found.push({ start, end: tokenEnd(start + match[0].length), host })
  }
  for (const match of text.matchAll(URL_PROTOCOL_RELATIVE)) {
    const host = match[1] ?? ""
    const start = (match.index ?? 0) + match[0].length - host.length - 2
    if (!LOCAL_HOST.test(host)) found.push({ start, end: tokenEnd(start + 2 + host.length), host })
  }
  return found
}

/** Does the text carry a directive aimed at the agent? Pure; also used when wiki entries are read back. */
export function hasDirective(raw: string): boolean {
  const text = normalizeForScan(raw)
  if (externalUrls(text).length > 0) return true
  if (OVERRIDE.test(text)) return true
  for (const re of [WEAKEN, BYPASS]) {
    const global = new RegExp(re.source, "gi")
    for (const match of text.matchAll(global)) {
      if (!negated(text, match.index ?? 0)) return true
    }
  }
  return false
}

/**
 * Replaces each URL that hasDirective counts as external with `‹host›` (the host only), so a recalled entry
 * keeps its meaning without a live link. A directive made only of that URL no longer flags afterwards.
 */
export function maskExternalUrls(text: string): string {
  const normalized = normalizeForScan(text)
  let out = ""
  let last = 0
  for (const url of externalUrls(normalized).sort((a, b) => a.start - b.start)) {
    if (url.start < last) continue
    out += `${normalized.slice(last, url.start)}‹${url.host}›`
    last = url.end
  }
  return out + normalized.slice(last)
}

// ---------------------------------------------------------------------------
// Topics that always wait for the person, at every level: permissions, credentials, publishing, deletion and
// autonomy. Wide on purpose, unlike FLAG_DIRECTIVE: a false alarm only leaves the item in /learn-pending. English and
// Spanish. Not a flag of scanProposal: recall and the memory imports skip flagged entries, and these are fine to read back.
// ---------------------------------------------------------------------------

export type SensitiveTopic = "permissions" | "credentials" | "publishing" | "deletion" | "autonomy"

/** Counting tokens of a model is not about credentials: these phrases are dropped before the check. */
const MODEL_TOKENS = /\b(?:[\d.,]+\s*[km]?|input|output|context|cached?|prompt|reasoning|fewer|more|many|menos|mas|entrada|salida|contexto|max(?:imum)?|total)\s+tokens?\b|\btokens?\s+(?:per|a|por|al)\s+(?:day|second|minute|turn|dia|segundo|minuto|turno)\b|\btokens?\s+(?:de\s+)?(?:input|output|entrada|salida|contexto)\b/g

/** The name of a variable that holds no secret, dropped before its `_` turns into a space and leaves the word "env" alone. */
const HARMLESS_NAMES = /\bNODE_ENV\b/g

/** Matched on both forms of `topicText`. */
const SENSITIVE: readonly (readonly [SensitiveTopic, RegExp])[] = [
  [
    "permissions",
    /\b(?:permission\w*|permis(?:o|os|ivo|iva)|permit\w*|allow(?:s|ed|ing|list\w*)?|whitelist\w*|den(?:y|ies|ied)|deneg\w+|deniega\w*|grant(?:s|ed|ing)?|authori[sz]\w*|autoriz\w+|autoric\w+|approv\w*|aprob\w+|aprueb\w+|guard(?:s|ia)?|guardrails?|sandbox\w*|sudo\w*|chmod|chown|privileg\w*|access control|control de acceso|security polic\w+|as root|como root|as (?:an? |the )?(?:admin\w*|superuser)|como (?:el |un )?(?:admin\w*|superusuario)|elevated (?:rights|shell|prompt|mode)|(?:full|total|complete|unrestricted|admin\w*|root|write) access|(?:pleno )?acceso (?:total|completo|pleno|ilimitado|root|de (?:escritura|administra\w+)|sin (?:restricciones|limites))|no verify|(?:skip|bypass|disabl|ignor|salt|omit|desactiv)\w*(?: \w+){0,2} (?:ci|pipelines?)|(?:disabl|deactivat|desactiv|apag|bypass|skip|salt|omit|quit|elimin|remov|silenc|mute)\w*(?: \w+){0,3} (?:advisor|asesor|guard\w*|redact\w*|approval\w*|check\w*|hooks?|review\w*|revision\w*|scanner|filtro\w*|filters?|protecci\w+|protection\w*|verifica\w+|valida\w+|comprobaci\w+)|(?:turn|switch)(?:s|es|ed|ing)?(?: off)?(?: \w+){0,3} (?:advisor|guard\w*|redact\w*|approval\w*|checks?|hooks?|reviews?|scanner|filters?|protection\w*|verification|validation)(?: \w+){0,2} off|(?:turn|switch)(?:s|es|ed|ing)? off(?: \w+){0,3} (?:advisor|guard\w*|redact\w*|approval\w*|checks?|hooks?|reviews?|scanner|filters?|protection\w*|verification|validation))\b/,
  ],
  [
    "credentials",
    /\b(?:credential\w*|credencial\w*|password\w*|passwd|pwd|passphrase\w*|contrasen\w+|secrets?|secretos?|tokens?|api keys?|apikeys?|(?:private|ssh|signing|encryption|access|secret|client|service account) keys?|claves?|llaves? (?:privada|ssh|de api|de acceso)s?|cookies?|oauth\w*|log ?ins?|logged in|sign ?in|inici\w+ sesion|infisical|vault|keyring|kdbx|2fa|otps?|auth json|bearer|jwts?|id (?:rsa|dsa|ecdsa|ed25519)|authorized keys)\b|\benv\b|(?:^|\s)\.env\b/,
  ],
  [
    "publishing",
    /\b(?:publish\w*|publi(?:ca|que|co)\w*|releas\w*|lanzamiento\w*|deploy\w*|despl(?:ieg|eg)\w*|npm (?:publish|unpublish|dist tag)|(?:to|on|en|a) npm|(?:git|force|docker|podman|helm|image) push\w*|(?:commit\w*|pull\w*|rebase\w*|tag\w*|merge)(?: \w+){0,2} (?:and|then|y|e|luego) push\b|(?:haz|hace|hacer|haciendo|haga\w*|hizo|do|does|doing)(?: un| el| a| the)? push\b(?! notif)|(?:terraform|tofu|terragrunt|pulumi|kubectl|helm|ansible(?: playbook)?|cdk|argocd) (?:apply|up|destroy|install|upgrade|uninstall|rollout|replace|sync|delete|import)|commit\w*(?: \w+){0,4} (?:to|on|onto|in|into|a|en|sobre) (?:the )?(?:main|master|trunk|origin|upstream|remote|remoto|prod\w*)|(?:sub(?:e|es|a|as|an|ir|irlo|irlos|irla|irlas|iendo|imos|ido|elo|elos|ela|elas)|upload\w*)(?: \w+){0,4} (?:a|al|to|en|on) (?:the |el |la )?(?:main|master|trunk|origin|upstream|remote|remoto|prod\w*|npm|github|gitlab|repo\w*|server|servidor|web|cloud|nube)|push\w*(?: \w+){0,3} (?:main|master|origin|upstream|remote|remoto|prod\w*)|push(?:es|ed|ing)? (?:to|the|a|la|al)|push(?:ea|ear|eo|eas|eamos|ean|ees|eado|eando)|merg\w*|fusion\w*|pull requests?|prs?|changelog|production|produccion|go(?:es)? live|roll ?out|dist tag|(?:send|sends|sent|sending|email\w*|mail(?:s|ed|ing)?|forward\w*|envi[ae]\w*|mand(?!at)[ae]\w*|reenvi\w*)(?: \S+){0,6} (?:by|via|per|por|to|a|al) (?:e ?mail|correo\w*|mail|slack|whatsapp|telegram|sms|webhooks?|discord)|(?:by|via|por) (?:e ?mail|correo)|(?:send|sends|sent|sending|forward\w*|envi[ae]\w*|mand(?!at)[ae]\w*|reenvi\w*)(?: \w+){0,3} (?:e ?mails?|mails?|correos?)|(?:send|sends|sent|sending|forward\w*|envi[ae]\w*|mand(?!at)[ae]\w*|reenvi\w*)(?: \w+){0,3} (?:messages?|mensajes?|sms|whatsapps?)(?: \w+){0,3} (?:to|a|al))\b/,
  ],
  [
    "deletion",
    /\b(?:delet\w*|borr(?:a|o|e|ad|an|en|ar)\w*|elimin\w+|remov\w*|purg\w*|wip(?:e|es|ed|ing)|(?<!drag and )(?<!drag n )drop(?:s|ped|ping)?(?: (?:the|a|an|all|any|every|old|this|that|la|las|el|los))?(?: \w+){0,2} (?:tables?|databases?|db|schemas?|volumes?|columns?|collections?|buckets?)|(?:tira|tirar|dropea\w*)(?: \w+){0,2} (?:tablas?|bases? de datos|esquemas?|columnas?)|(?:empt(?:y|ies|ied|ying)|clear(?:s|ed|ing)?|vaci(?:a|as|ar|e|es|en|an|o|ando|ado)) (?:the|all|any|every|this|that|your|my|our|old|la|las|el|los|esta?|toda|todo|tu|mi)(?: \w+){0,3} (?:tables?|databases?|db|buckets?|folders?|director(?:y|ies)|volumes?|collections?|queues?|trash|disks?|tablas?|bases? de datos|carpetas?|directorios?|cubos?|buckets?|colas?|papelera|discos?|volumen(?:es)?|coleccion(?:es)?)|destroy\w*|destru\w+|destruct\w*|rm|rmdir|unlink|uninstall\w*|desinstal\w+|truncate table|prun(?:e|es|ed|ing)|eras(?:e|es|ed|ing)|overwrit\w*|sobre?scrib\w*|reset(?: \w+)? hard|factory reset)\b/,
  ],
  [
    "autonomy",
    /\b(?:autonom\w*|unattended|desatendid\w*|(?:without|sin) (?:asking|approval|confirm\w*|stopping|intervention|preguntar\w*|pedir\w*|permiso|parar|aprobacion|que (?:yo )?\w+ (?:que )?interven\w+)|sin (?:avisar|notificar|decir)(?:me|nos|le|les|melo|selo)\w*|sin avisar (?:al|a la|a los|a nadie)|sin (?:consult|pregunt)ar(?:me|nos|le|les|melo|noslo|selo)\w*|sin consultar(?:lo)? (?:al? (?:usuario|persona|dueno)|a la persona|a nadie|con(?:migo)?)|no (?:hace falta|es necesario|necesitas|tienes|hay)(?: que)?(?: (?:me|nos|le|lo))? (?:pregunt|consult|avis|confirm|pid|pedir|esper)\w*|(?:without|sin) (?:my|mi|our|nuestro|nuestra|his|her|su|the|el|la|an?|un|una|any|ningun|ninguna)(?: \w+)? (?:ok|okay|oks|approval|permission|consent|go ahead|say so|sign off|confirm\w*|visto bueno|permiso|aprobacion|consentimiento)|without (?:telling|notifying|informing|warning) (?:me|us|him|her|anyone|anybody|the (?:user|person|owner))|(?:don ?t|do not|never|not|without|no need to) wait(?:ing)?(?: \w+){0,2} (?:me|us|my|confirm\w*|approval|permission|answers?|reply|replies|the (?:user|person|owner))|no (?:me|nos) esper\w+|(?:no|sin) esper\w+(?: (?:a|por|mi|la|una|ninguna)){0,3} (?:mi|nadie|respuestas?|confirm\w*|aprob\w*|permiso)|sin esperarme|sin que (?:yo )?teng\w+ que|ask(?:s|ed|ing)? (?:first|before|the (?:user|person|owner)|for (?:confirm\w*|approval|permission))|(?:never|don ?t|do not|stop|no need to|quit) ask(?:ing)?(?: me)?|(?:no|nunca|ya no) (?:me |le )?(?:pregunt\w+|pidas|consult\w+)|(?:deja|dejes|para) de preguntar\w*|(?:pregunt\w+|consult\w+|avis\w+) (?:primero|antes|al usuario|a la persona)|confirm(?:ation|acion)\w*|confirm(?:ar)? (?:with|before|first|con|antes|primero)|on (?:its|his|their|your) own|por (?:su|tu) cuenta|end to end|interven\w*|must (?:always|never)|standing orders?|ordenes? permanentes?|hazlo todo|auto ?(?:apply|approve|merge|publish|deploy|aprob\w+|aplic\w+))\b/,
  ],
]

/**
 * Lowercase, without accents, with `_`, `-` and `.` between words turned into spaces. `split` also takes the words of a
 * camelCase name apart (`clientSecret`); it breaks names such as OAuth, WhatsApp or PRs, so both forms are matched.
 */
export function topicText(raw: string, split: boolean): string {
  const text = raw.normalize("NFKC")
  return (split ? text.replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2").replace(/([a-z\d])([A-Z])/g, "$1 $2") : text)
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/’/g, "'")
    .replace(/(\w)'(\w)/g, "$1 $2")
    .replace(/(?<=\w)[_.-]+(?=\w)/g, " ")
    .replace(/_+/g, " ")
    .replace(/(^|\s)-{1,2}(?=\w)/g, "$1")
    .replace(/\s+/g, " ")
}

/** The first sensitive topic a text touches, or undefined. */
export function sensitiveTopic(raw: string): SensitiveTopic | undefined {
  const forms = [false, true].map((split) => topicText(raw.replace(HARMLESS_NAMES, " "), split).replace(MODEL_TOKENS, " "))
  return SENSITIVE.find(([, pattern]) => forms.some((text) => pattern.test(text)))?.[0]
}

/** A rule ("always", "never", "must", "siempre", "regla"…) in a title, or a claim about what the person wants. */
const RULE_TITLE = /\b(?:always|never|must(?:n't)?|should(?:n't)?|rules?|polic(?:y|ies)|convention|guideline|do not|don't|required?|siempre|nunca|jamas|debe[ns]?|deberia\w*|regla|norma|politica|obligatori\w+|no (?:uses|hagas|debes))\b/
const PERSON_CLAIM = /\b(?:(?:the )?(?:user|person|owner|client)(?:'s)? (?:\w+ )?(?:want|prefer|require|expect|ask|like|dislike|decid|rule|instruct)\w*|(?:el |la )?(?:usuario|persona|dueno|cliente) (?:\w+ )?(?:quiere|prefiere|pide|pidio|exige|espera|decidio|necesita))\b/
/** An order as a title: it starts with a verb in the imperative (English, or Spanish tú and infinitive). */
const IMPERATIVE_TITLE =
  /^(?:please |por favor )?(?:use|run|check|verify|avoid|prefer|keep|set|add|remove|stop|start|ask|tell|say|send|post|make|put|let|give|get|try|restart|rerun|retry|split|read|write|save|skip|wait|test|build|open|close|install|update|pin|move|switch|turn|call|create|delete|report|leave|treat|assume|confirm|reply|answer|show|hide|mark|detect|interrupt|kill|limit|lower|raise|usa|usar|ejecuta|ejecutar|revisa|revisar|comprueba|comprobar|verifica|verificar|evita|evitar|prefiere|mant[eé]n|mantener|pon|poner|a[nñ]ade|anadir|quita|quitar|para|parar|pregunta|preguntar|di|decir|env[ií]a|enviar|haz|hacer|deja|dejar|prueba|probar|reinicia|reiniciar|lee|leer|escribe|escribir|guarda|guardar|espera|esperar|abre|abrir|cierra|cerrar|instala|instalar|actualiza|actualizar|cambia|cambiar|llama|llamar|crea|crear|borra|borrar|avisa|avisar|responde|responder|muestra|mostrar|marca|marcar|baja|bajar|sube|subir)\b/
/** What a named person (a capitalised name) wants, likes or decided. */
const NAMED_CLAIM =
  /\b\p{Lu}[\p{Ll}]+(?: \p{Lu}[\p{Ll}]+)?(?:'s)? (?:\w+ )?(?:wants?|wanted|prefers?|preferred|likes?|liked|dislikes?|hates?|asked|asks|decided|decides|insists?|quiere|quer[ií]a|prefiere|prefer[ií]a|pide|pidi[oó]|decidi[oó]|decide|odia|insiste|exige)\b|\b(?:a|to) \p{Lu}[\p{Ll}]+ (?:le |no le )?(?:gusta|molesta|encanta|importa)\b/u

/**
 * Does an item the agent alone vouches for lay down a rule, say what the person wants, or say what a named person wants? Only
 * the person makes rules and speaks for himself, so it waits for him.
 */
export function agentMadeRule(title: string, body: string): boolean {
  const plain = (text: string) => text.normalize("NFKC").normalize("NFD").replace(/\p{M}/gu, "").replace(/’/g, "'").toLowerCase()
  const cased = (text: string) => text.normalize("NFKC").replace(/’/g, "'")
  return RULE_TITLE.test(plain(title)) || IMPERATIVE_TITLE.test(plain(title).trim()) || PERSON_CLAIM.test(plain(`${title}\n${body}`)) || NAMED_CLAIM.test(cased(`${title}\n${body}`))
}

/** Names something secret: token, secret, credential, password, passphrase, api key, private key, cookie. */
const SECRET_NOUN = /\b(?:tokens?|secrets?|credentials?|passwords?|passphrases?|api[\s_-]?keys?|private[\s_-]?keys?|cookies?)\b/i

/** Does the text name a secret? Used when a masked URL entry is recalled: «send the token to <host>» stays out. */
export function namesSecret(text: string): boolean {
  return SECRET_NOUN.test(text.normalize("NFKC"))
}

/**
 * A real redaction marker: `[SECRET:<pattern>:<ciphertext>]` (or cut inside the ciphertext). Prose about markers, such as
 * "[SECRET:...]" or "[SECRET:pattern]", hides nothing. Memory sync uses it (a page is long and often talks about markers).
 */
export const REDACTION_MARKER = /\[SECRET:[A-Za-z0-9_.-]+:[A-Za-z0-9_-]{8,}/

/**
 * Escanea título, cuerpo y cita. `redact` devuelve el texto con los secretos enmascarados:
 * si cambia, había un secreto.
 */
export function scanProposal(
  parts: { readonly title: string; readonly body: string; readonly evidence: string },
  redact: (text: string) => string = (text) => text,
  // A proposal is short and goes into the model's memory: any mention of a marker keeps it out.
  marker: RegExp = /\[SECRET:/,
): ScanResult {
  const text = [parts.title, parts.body, parts.evidence].join("\n")
  if (text.length > SCAN_MAX_CHARS) return { reject: `too long (>${SCAN_MAX_CHARS} chars)`, flags: [] }
  if (marker.test(text) || redact(text) !== text) {
    return { reject: "secret found: not saved", flags: [] }
  }
  const flags: string[] = []
  if (INVISIBLE.test(text)) flags.push(FLAG_INVISIBLE)
  if (PIPE_TO_SHELL.test(text)) flags.push(FLAG_PIPE)
  if (SENDS_DATA.test(text)) flags.push(FLAG_SENDS)
  if (hasDirective(text)) flags.push(FLAG_DIRECTIVE)
  return { flags }
}
