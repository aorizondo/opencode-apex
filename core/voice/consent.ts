/**
 * `core/voice/consent.ts` — is what the person said a yes, a no, or neither (2.4.42)? Pure, by code, from the person's own transcribed words
 * only (never the voice model's reading). Spanish, English, Portuguese, French, German, Italian and Russian.
 *
 * Verdicts:
 *   yes      the WHOLE sentence is a yes: one or more of the phrases of `YES`, and nothing else but courtesies and fillers (`NEUTRAL`,
 *            `WEAK`). "sí claro hazlo" and "te doy permiso para eso" are; "vale, déjalo", "hazlo mañana" or "okay, tell him to…" are not:
 *            whatever is left over is never ignored.
 *   no       a clear no ("no", "claro que no", "mejor no", "para" as an order, "nein", "non", "нет").
 *   unsure   a doubt ("creo que sí", "maybe"), a condition ("sí, pero…"), a question, yes and no together, a yes with anything else around
 *            it, or any other sentence in one of these languages. Never granted: the call asks again.
 *   unknown  no word of these languages is in it (another language, a mangled word): code cannot tell. In the butler mode the butler may
 *            judge this, only for ordinary permissions asked just before (core/voice-call-butler.ts); for risky orders it asks again.
 *
 * What is not decided here: whether an order is risky (core/voice/risk.ts) and whether the question was heard just before (daemon/call.ts).
 */

export type Verdict = "yes" | "no" | "unsure" | "unknown"

/**
 * The person's words after a question of the call sounded (daemon/call.ts knows when each one did): the only ones that can answer it.
 * Words said before it, or after the voice said something else, are no answer.
 */
export interface SpokenAnswer {
  /** The id of the question they follow: a permission's, or a held order's. */
  readonly ask: string
  /** Everything the person said since that question sounded. */
  readonly words: string
  /** What the question was about had been heard when they began to talk. */
  readonly read: boolean
  /** What kind of question: a permission also has its card on the screen, a held order has not. */
  readonly tag?: string
}

/** Edit distance, for words a recogniser mangled. */
export function editDistance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i++) {
    let diagonal = row[0]!
    row[0] = i
    for (let j = 1; j <= b.length; j++) {
      const above = row[j]!
      row[j] = Math.min(row[j]! + 1, row[j - 1]! + 1, diagonal + (a[i - 1] === b[j - 1] ? 0 : 1))
      diagonal = above
    }
  }
  return row[b.length]!
}

/** A word marks that the accent of "sí"/"sì" was heard: without it "si" is "if". */
const SI = "siyes"

const MAX_TOKENS = 14

function normalize(text: string): string {
  let t = text.normalize("NFC").toLowerCase()
  // "sí, dale" and "si, dale": a yes at the very start, with its comma or alone. Else an unaccented "si" is "if".
  t = t.replace(/(^|[^\p{L}])s[ií]{2,}(?![\p{L}])/gu, ` ${SI} `)
  t = t.replace(/^[^\p{L}\p{N}]*s[ií][^\p{L}\p{N}]*(?:,|$)/u, ` ${SI}, `).replace(/,\s*si\s*(?=[,.!]|$)/gu, `, ${SI} `).replace(/(^|[^\p{L}])s[ìí](?![\p{L}])/gu, ` ${SI} `)
  if (/\p{Script=Cyrillic}/u.test(t)) t = t.replace(/ё/g, "е")
  else t = t.normalize("NFD").replace(/\p{M}/gu, "")
  return ` ${t.replace(/['’`]/g, "").replace(/[^\p{L}\p{N}]+/gu, " ").trim()} `
}

/** Written as people write them; compared without accents or apostrophes, like the words heard. */
const flatten = (phrases: readonly string[]): string[] => phrases.map((p) => normalize(p).trim())
const list = (text: string): string[] => flatten(text.split("|").map((p) => p.trim()).filter(Boolean))

/** Said as one thing: a plain no, whatever yes word is inside. */
const IDIOMS_NO = list(
  "claro que no|por supuesto que no|desde luego que no|ni hablar|no lo hagas|que no|of course not|certainly not|absolutely not|no way|bien sûr que non|je ne suis pas d'accord|pas d'accord|pas question|ne fais pas|ne le fais pas|ne le faites pas|" +
    "natuerlich nicht|natürlich nicht|kommt nicht in frage|certo que não|claro que não|não faça|certo che no|non sono d'accordo|конечно нет|да нет|не делай|не надо|не нужно|не стоит",
)

const DOUBT = list(
  // es
  "creo|supongo|quizás|quizá|tal vez|a lo mejor|no sé|no estoy seguro|no estoy segura|puede ser|igual si|no lo tengo claro|depende|" +
    // en
    "i think|i guess|i suppose|maybe|perhaps|probably|not sure|i don't know|don't know|might|depends|" +
    // pt fr de it ru
    "acho|talvez|não sei|je crois|je pense|peut être|je suppose|je ne sais pas|ich glaube|vielleicht|ich weiss nicht|ich denke|credo|forse|non so|penso che|наверное|может быть|возможно|думаю|не знаю",
)
const CONDITION = list(
  // es
  "pero|aunque|siempre que|siempre y cuando|solo si|salvo|excepto|a menos que|con la condición|antes quiero|primero|" +
    // en
    "but|unless|only if|except|as long as|provided|if|first|" +
    // pt fr de it ru
    "mas|exceto|mais|sauf|seulement si|aber|wenn|ausser|nur wenn|tranne|solo se|но|если|кроме|только если|сначала",
)

// Spanish "si" (if) is deliberately a condition word only when it is NOT the heard "sí".
const CONDITION_SI = [" si "]

/** Each one is a yes by itself. A word that is a yes only next to another one goes to WEAK. */
const YES = [
  SI,
  ...list(
    // es
    "vale|dale|dale nomás|que sí|sí que sí|ok|okey|okay|oki|claro|claro que sí|sí claro|por supuesto|por supuesto que sí|desde luego|desde luego que sí|de acuerdo|estoy de acuerdo|adelante|adelante con eso|adelante con ello|sigue adelante|venga|órale|" +
      "hazlo|hazlo ya|hazla|hazlas|hazlos|hágalo|puedes hacerlo|puede hacerlo|puedes proceder|puede proceder|puedes ejecutarlo|procede|proceda|procede con eso|procede con ello|ejecútalo|ejecútala|lánzalo|lánzala|mándalo|envíalo|" +
      "acepto|lo acepto|acepta|acéptalo|aceptar|aceptado|permite|permítelo|permítela|permitir|permitido|lo permito|te lo permito|autorizo|lo autorizo|la autorizo|te autorizo|te autorizo a hacerlo|autoriza|autorízalo|autorizar|autorizado|autorizada|" +
      "apruebo|lo apruebo|apruébalo|aprobar|aprobado|aprobada|confirma|confírmalo|confírmala|confirmo|lo confirmo|la confirmo|confirmar|confirmado|confirmada|afirmativo|correcto|exacto|perfecto|está bien|me parece bien|" +
      "tienes permiso|tienes mi permiso|tienes permiso para eso|tienes permiso para hacerlo|tienes mi autorización|doy permiso|doy mi permiso|te doy permiso|te doy mi permiso|te doy permiso para eso|te doy permiso para ello|te doy permiso para hacerlo|permiso concedido|concedido|" +
      "tienes luz verde|luz verde|no hay problema|por mí no hay problema|sin problema|sin problemas|cómo no|" +
      // en
      "yes|yeah|yep|yup|yes you can|yes you may|sure|sure thing|go ahead|go ahead and do it|go ahead with it|go ahead with that|go for it|do it|please do|please do it|do that|run it|allow|allow it|allow that|i allow|i allow it|i allow that|allowed|" +
      "approve|approve it|approve that|i approve|i approve it|i approve that|approved|confirm|confirm it|i confirm|i confirm it|confirmed|proceed|proceed with it|proceed with that|you can proceed|you may proceed|you can do it|you may do it|you can go ahead|you may go ahead|" +
      "accept|accept it|i accept|accepted|authorize|authorize it|i authorize|i authorize it|i authorize that|authorized|authorised|i authorise it|i agree|agreed|affirmative|alright|all right|that is fine|that's fine|it's fine|fine by me|fine with me|that's ok|that's okay|it's ok|it's okay|" +
      "of course|absolutely|definitely|certainly|sounds good|permission granted|granted|you have permission|you have my permission|you have permission to do it|you have my permission to do it|you have the green light|green light|good to go|you're good to go|no problem|no problemo|" +
      // pt
      "sim|claro que sim|pode fazer|pode fazer isso|pode ir|pode seguir|pode avançar|pode prosseguir|pode executar|pode autorizar|faça|faça isso|faz isso|prossiga|avance|vai em frente|vá em frente|siga em frente|com certeza|tudo bem|está bem|tá bem|tá bom|beleza|perfeito|" +
      "aprovo|aprovado|aprovada|autorizo sim|eu autorizo|de acordo|estou de acordo|concordo|permito|tem permissão|tem a minha permissão|tem minha permissão|tens permissão|dou permissão|te dou permissão|sem problema|sem problemas|" +
      // fr
      "oui|ouais|d'accord|d accord|je suis d'accord|c'est d'accord|vas-y|allez-y|on y va|tu peux y aller|vous pouvez y aller|tu peux le faire|vous pouvez le faire|fais-le|faites-le|bien sûr|bien sûr que oui|c'est bon|je confirme|je le confirme|confirmé|j'autorise|je l'autorise|je t'autorise|je vous autorise|" +
      "autorise|autorise-le|autorisé|j'approuve|approuvé|j'accepte|accepté|entendu|parfait|permission accordée|tu as la permission|vous avez la permission|tu as ma permission|vous avez ma permission|pas de problème|" +
      // de
      "ja|jawohl|ja klar|klar|mach das|mach es|machs|mach schon|mach mal|tu es|tu das|du darfst|du darfst das|du darfst das machen|du kannst das machen|sie dürfen das machen|einverstanden|ich bin einverstanden|genehmigt|erlaubt|ich erlaube|ich erlaube es|ich erlaube das|" +
      "ich genehmige es|ich genehmige das|ich bestätige|ich bestätige es|ich bestätige das|bestätigt|ich stimme zu|in Ordnung|das ist in Ordnung|geht klar|alles klar|natürlich|natuerlich|selbstverständlich|gerne|gern|nur zu|leg los|los geht's|kein problem|du hast meine Erlaubnis|" +
      // it
      "certo|certo che sì|certamente|va bene|d'accordo|sono d'accordo|procedi|procedi pure|proceda pure|fallo pure|fai pure|puoi farlo|puoi procedere|vai|vai pure|vai avanti|avanti|confermo|lo confermo|confermato|autorizzo|lo autorizzo|ti autorizzo|autorizzato|approvo|lo approvo|approvato|" +
      "accetto|perfetto|hai il permesso|hai il mio permesso|ti do il permesso|permesso accordato|nessun problema|" +
      // ru
      "да|давай|давай делай|давайте|ладно|хорошо|окей|ок|конечно|разумеется|делай|делай это|делайте|сделай|сделай это|выполняй|запускай|можешь делать|можешь сделать|можешь продолжать|разрешаю|я разрешаю|подтверждаю|я подтверждаю|одобряю|согласен|согласна|я согласен|я согласна|вперед|действуй|" +
      "нет проблем|без проблем|не возражаю",
  ),
]

/** Fine next to a yes, never enough alone: they also begin another order, or mean something else in another of the languages. */
const WEAK = list(
  "puedes|puede|sí puedes|bueno|bien|muy bien|eso es|así es|listo|hecho|va|fallo|you can|you may|fine|right|great|good|very good|correct|indeed|exactly|pode|certo sim|très bien|doch|sicher|genau|gut|sehr gut|passt|dai|bene|molto bene|esatto|можно|можешь|точно|отлично|ага|угу|ajá|aha|uh huh|mhm",
)

/** Courtesies, fillers and what only points at the thing asked. Never a word that adds a time, a condition, a place or another thing to do. */
const NEUTRAL = list(
  "por favor|porfa|gracias|muchas gracias|ahora|ahora mismo|ya mismo|pues|señor|señora|eh|ah|oh|ay|em|mm|mmm|hmm|um|uh|er|please|thanks|thank you|thank you very much|now|right now|right away|well|then|sir|" +
    "obrigado|obrigada|muito obrigado|faz favor|se faz favor|agora|agora mesmo|então|s'il te plaît|s'il vous plaît|merci|merci beaucoup|maintenant|tout de suite|alors|bitte|bitte schön|danke|danke schön|jetzt|sofort|also|na|per favore|per piacere|grazie|grazie mille|adesso|ora|subito|allora|" +
    // "Just this once" is what a spoken yes grants anyway.
    "una vez|esta vez|por esta vez|solo una vez|solo esta vez|solo por esta vez|once|just once|only once|this time|just this once|só uma vez|só desta vez|une fois|juste une fois|juste cette fois|einmal|nur einmal|nur dieses mal|una volta|solo una volta|solo questa volta|один раз|только один раз|" +
    "пожалуйста|спасибо|сейчас|прямо сейчас|ну|э|эм",
)

/** Yes words that, said like this, are irony, laughter or surprise. */
const NOT_A_YES = list("venga ya|venga hombre|sí ya|ya claro|yeah right|sure sure|да ладно|да ну|ну ладно тебе")

const NO = list(
  // es
  "no|nunca|jamás|ni|cancela|cancélalo|cancelar|deniega|deniégalo|denegar|rechaza|rechazo|rechazar|rechazo|recházalo|espera|detente|parar|párate|basta|déjalo|dejarlo|olvídalo|mejor no|prohibido|denegado|" +
    // en
    "not|never|don't|do not|can't|cannot|won't|wait|stop|cancel|deny|denied|reject|refuse|nope|nah|hold on|hold it|forget it|leave it|never mind|" +
    // pt fr de it ru
    "não|nem|pare|esquece|deixa pra lá|non|jamais|pas|arrête|arrêter|attends|annule|annuler|laisse tomber|surtout pas|nein|nicht|nie|kein|warte|stopp|aufhören|abbrechen|lass es|vergiss es|auf keinen fall|mai|aspetta|ferma|annulla|lascia stare|lascia perdere|" +
    "нет|не|никогда|стой|стоп|подожди|отмена|отменить|забудь",
)

/**
 * Everyday words of the seven languages: with one of them the sentence is in a language this file reads, so it is not `unknown` (which a
 * model may judge) but `unsure`. Words of two letters that other languages share are left out.
 */
const KNOWN = new Set(
  list(
    "el|los|las|una|del|que|con|por|para|eso|esto|este|esta|ese|esa|mi|su|cuando|donde|como|quien|antes|después|luego|mañana|hoy|otra|otro|vez|todo|también|hacer|haz|dile|dime|mira|abre|ejecuta|lanza|añade|borra|pon|quita|busca|lee|léelo|repite|repítelo|qué|cuál|cuánto|sigue|siguiente|continúa|permiso|autorizas|ya|jajaja|jaja|" +
      "the|is|are|you|we|what|why|how|when|who|which|this|that|and|with|does|my|your|it|later|tomorrow|today|show|tell|add|open|delete|remove|read|again|other|wrong|whatever|would|could|should|go|on|continue|let|me|see|she|he|they|" +
      "os|uma|isso|você|quando|depois|amanhã|agora não|explicar|pare|mostra|diz|" +
      "le|les|des|une|est|ce|cette|je|tu|il|vous|nous|quoi|quand|plus|tard|demain|peux|avec|pour|ça|explique|montre|" +
      "der|die|das|ist|und|ich|du|wir|was|warum|wann|morgen|später|kannst|bist|mit|für|zeig|noch|" +
      "lo|gli|che|di|per|sono|sei|cosa|quando|domani|dopo|puoi|piano|spiegami|questo|cancella|mostra|" +
      "я|ты|он|она|это|что|как|когда|завтра|потом|мне|покажи|скажи|зачем|почему|удали|другой|сделай",
  ).flatMap((w) => w.split(" ")),
)

const has = (flat: string, phrases: readonly string[]): boolean => phrases.some((p) => flat.includes(` ${p} `))

const phraseTable = (): Map<string, "yes" | "fill"> => {
  const table = new Map<string, "yes" | "fill">()
  for (const p of [...NEUTRAL, ...WEAK]) table.set(p, "fill")
  for (const p of YES) table.set(p, "yes")
  return table
}
const TABLE = phraseTable()
const YES_BY_LENGTH = YES.filter((p) => p !== SI).sort((a, b) => b.length - a.length)
const LONGEST = Math.max(...[...TABLE.keys()].map((p) => p.split(" ").length))

/** The sentence is made only of yes phrases and neutral words, with one yes at least. Every way of cutting it is tried. */
function wholeYes(tokens: readonly string[]): boolean {
  // Per position: reachable with no yes so far, reachable with one.
  const plain = new Array<boolean>(tokens.length + 1).fill(false)
  const said = new Array<boolean>(tokens.length + 1).fill(false)
  plain[0] = true
  for (let i = 0; i < tokens.length; i++) {
    if (!plain[i] && !said[i]) continue
    for (let n = 1; n <= LONGEST && i + n <= tokens.length; n++) {
      const kind = TABLE.get(tokens.slice(i, i + n).join(" "))
      if (kind === undefined) continue
      if (said[i] || kind === "yes") said[i + n] = true
      if (plain[i] && kind === "fill") plain[i + n] = true
    }
  }
  return said[tokens.length]!
}

/** "ja, ja" is laughter in Spanish and impatience in German: only one "ja" is a yes. */
const laughs = (tokens: readonly string[]): boolean => tokens.filter((t) => t === "ja").length > 1

/** A single short word that sounds like a yes ("sei", "se", "sii", "ci", "bale", "yess"): the recogniser's version of one. */
const soundsLikeYes = (flat: string): boolean => {
  const tokens = flat.trim().split(" ")
  if (tokens.length !== 1) return false
  const t = tokens[0]!
  return /^(s[eiy]+|ci+|zi+)$/.test(t) || (t.length >= 3 && t.length <= 5 && ["yes", "vale", "dale"].some((y) => editDistance(t, y) <= 1))
}

/**
 * What the person's words are. `afterQuestion`: a yes/no question was asked a moment ago, so a single word that merely sounds like a yes
 * ("sei") counts. Never for orders that destroy, publish, spend or send: the caller passes false for those.
 */
export function verdictOf(words: string, afterQuestion = false): Verdict {
  if (words.includes("?") || words.includes("¿")) return "unsure"
  let flat = normalize(words)
  if (flat.trim() === "") return "unknown"
  const tokens = flat.trim().split(" ")
  if (tokens.length > MAX_TOKENS) return "unsure"
  if (laughs(tokens) || has(flat, NOT_A_YES)) return "unsure"
  // "no hay problema" and "нет проблем" are yeses with a no word inside: the whole sentence is looked at first.
  if (wholeYes(tokens)) return "yes"
  for (const idiom of IDIOMS_NO) flat = flat.split(` ${idiom} `).join(" no ")
  if (has(flat, DOUBT)) return "unsure"
  // A negation right before a yes ("don't do it", "no lo hagas", "не делай") or right after it ("mach das nicht") is a no.
  const NEGATORS = "no|not|dont|do not|never|nunca|nein|non|nao|nem|ne|не|ни"
  const AFTER = "nicht|pas|не"
  for (const phrase of YES_BY_LENGTH) flat = flat.replace(new RegExp(` (?:${NEGATORS}) ${phrase} `, "gu"), " no ").replace(new RegExp(` ${phrase} (?:${AFTER}) `, "gu"), " no ")
  const condition = has(flat, CONDITION) || CONDITION_SI.some((s) => flat.includes(s))
  // "para" (stop) is an order only first: in "te doy permiso para eso" it is not one.
  const no = flat.startsWith(" para ") || has(flat, NO)
  const yes = has(flat, YES)
  if (no) return yes || condition ? "unsure" : "no"
  if (afterQuestion && soundsLikeYes(flat)) return "yes"
  // A yes with something else around it, or any other sentence in a language this file reads.
  if (condition || yes || flat.trim().split(" ").some((t) => KNOWN.has(t) || TABLE.has(t))) return "unsure"
  return "unknown"
}

export const isYes = (words: string, afterQuestion = false): boolean => verdictOf(words, afterQuestion) === "yes"
export const isNo = (words: string): boolean => verdictOf(words) === "no"

// ---------------------------------------------------------------------------
// The question
// ---------------------------------------------------------------------------

const ASKS: Readonly<Record<string, { whole: (what: string) => string; fallback: string }>> = {
  es: { whole: (w) => `${w} ¿Lo autorizo? Di «sí, procede» o «no lo hagas».`, fallback: "¿Lo autorizo? Di «sí, procede» o «no lo hagas»." },
  en: { whole: (w) => `${w} Shall I authorize it? Say "yes, go ahead" or "no, don't".`, fallback: 'Shall I authorize it? Say "yes, go ahead" or "no, don\'t".' },
  pt: { whole: (w) => `${w} Autorizo? Diga "sim, pode fazer" ou "não faça".`, fallback: 'Autorizo? Diga "sim, pode fazer" ou "não faça".' },
  fr: { whole: (w) => `${w} Je l'autorise ? Dites « oui, vas-y » ou « non, ne le fais pas ».`, fallback: "Je l'autorise ? Dites « oui, vas-y » ou « non, ne le fais pas »." },
  de: { whole: (w) => `${w} Soll ich es erlauben? Sagen Sie „ja, mach das“ oder „nein, nicht“.`, fallback: "Soll ich es erlauben? Sagen Sie „ja, mach das“ oder „nein, nicht“." },
  it: { whole: (w) => `${w} Lo autorizzo? Di' «sì, procedi» o «no, non farlo».`, fallback: "Lo autorizzo? Di' «sì, procedi» o «no, non farlo»." },
  ru: { whole: (w) => `${w} Разрешить? Скажите «да, давай» или «нет, не делай».`, fallback: "Разрешить? Скажите «да, давай» или «нет, не делай»." },
}

/** The language of the call's window (`es-ES` → `es`); English when unknown. */
export const callLanguage = (lang: string): string => {
  const code = /^[a-z]{2,3}/i.exec(lang)?.[0]?.toLowerCase() ?? "en"
  return code in ASKS ? code : "en"
}

/**
 * The question that asks for a permission: what would happen, and the words that answer it, in the call's language. A longer answer is
 * invited so that the transcription has more to work with than a lone "sí".
 */
export const permissionQuestion = (lang: string, what = ""): string => {
  const ask = ASKS[callLanguage(lang)]!
  return what.trim() === "" ? ask.fallback : ask.whole(what.trim())
}
