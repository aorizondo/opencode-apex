/**
 * 2.4.42, the review's V1: a spoken yes is a yes only when the whole sentence is one (plus courtesies). Long lists of real yeses and of
 * sentences that merely contain one, in the seven languages. What is left over never grants: the call asks again. Invented data only.
 * Run: bun test/wb-voice-yes.test.ts
 */
import { isYes, verdictOf } from "../core/voice/consent.js"

let pass = 0
let fail = 0
const check = (name: string, ok: boolean, extra?: unknown) => {
  if (ok) pass++
  else {
    fail++
    console.log(`  ✗ ${name}`, extra ?? "")
  }
}

const YES: Readonly<Record<string, readonly string[]>> = {
  es: [
    "sí", "Sí.", "¡Sí!", "sí, sí", "Si, si.", "sí, procede", "Sí, procede.", "si, procede", "vale", "Vale.", "vale, vale", "dale", "Dale, dale.", "sí, dale", "sí, adelante, hazlo", "adelante", "Adelante, por favor.", "adelante con ello",
    "adelante con eso", "hazlo", "hazlo ya", "hazlo ahora", "Hazlo ahora mismo.", "vale, hazlo", "Claro, hazlo", "sí claro hazlo", "claro", "claro que sí", "Pues claro que sí", "por supuesto", "por supuesto que sí", "desde luego", "de acuerdo",
    "estoy de acuerdo", "lo confirmo", "sí, lo confirmo", "confirmo", "confirmado", "autorizado", "lo autorizo", "sí, te autorizo", "te autorizo a hacerlo", "permítelo", "acéptalo", "apruébalo", "aprobado", "tienes permiso", "tienes mi permiso",
    "te doy permiso", "te doy permiso para eso", "te doy permiso para hacerlo", "sí, tienes mi autorización", "permiso concedido", "no hay problema", "sin problema", "sí, sin problema", "ok", "Okey.", "ok, dale", "está bien", "sí, está bien", "bueno, vale",
    "sí, puedes hacerlo", "puedes hacerlo", "sí, puedes", "puedes proceder", "sí, gracias", "sí, por favor", "vale, gracias", "sí señor", "eh, sí", "pues sí", "venga, dale", "venga, sí", "correcto", "perfecto, adelante", "afirmativo", "ejecútalo", "sí, ejecútalo", "sí, solo esta vez", "sí, permítelo una vez", "que sí, hazlo", "dale nomás", "sí, puedes ejecutarlo",
  ],
  en: [
    "yes", "Yes.", "yes, yes", "yeah", "yep", "yup", "sure", "sure, go ahead", "go ahead", "Go ahead, please.", "yes please", "yes please go ahead", "yes, go ahead and do it", "do it", "do it now", "please do", "please do it", "okay", "okay, do it", "ok go ahead",
    "you have permission", "you have my permission", "yes, you can", "you can do it", "you may proceed", "of course", "sounds good", "absolutely", "definitely", "allowed", "allow it", "I allow it", "I approve", "approved", "I confirm", "confirmed", "proceed", "please proceed",
    "alright, go ahead", "that's fine", "yes, that's fine", "go for it", "permission granted", "no problem", "um, yes", "well, yes", "yes, thank you", "affirmative", "authorized", "I authorize it", "run it", "allow it once", "yes, just this once", "you have my permission to do it", "yeah, sure", "oh yes",
  ],
  pt: [
    "sim", "Sim.", "sim, sim", "sim, pode fazer", "claro", "claro que sim", "pode fazer", "pode fazer isso", "pode seguir", "sim, pode", "sim, por favor", "com certeza", "vai em frente", "tudo bem", "tem permissão", "dou permissão", "autorizo", "aprovado", "confirmo", "de acordo", "está bem",
    "faça isso", "faz isso", "sim, obrigado", "pode prosseguir", "sem problema",
  ],
  fr: [
    "oui", "Oui.", "oui, oui", "oui, vas-y", "vas-y", "allez-y", "d'accord", "oui, d'accord", "je suis d'accord", "bien sûr", "oui bien sûr", "je confirme", "j'autorise", "je t'autorise", "je vous autorise", "fais-le", "faites-le", "oui, fais-le", "ouais", "c'est bon", "ok vas-y", "permission accordée",
    "pas de problème", "oui, s'il te plaît", "oui merci", "tu peux y aller", "vous pouvez y aller",
  ],
  de: [
    "ja", "Ja.", "ja, mach das", "ja, mach es", "mach das", "mach es", "ja bitte", "ja, gerne", "jawohl", "einverstanden", "genehmigt", "ich erlaube es", "ich bestätige", "ich bestätige es", "natürlich", "ja, natürlich", "in Ordnung", "ja, in Ordnung", "alles klar", "ja klar", "nur zu", "kein Problem", "leg los", "okay, mach das",
    "du darfst das machen", "selbstverständlich",
  ],
  it: [
    "sì", "Sì.", "sì, sì", "sì, procedi", "procedi", "procedi pure", "certo", "certo che sì", "va bene", "sì, va bene", "fallo pure", "sì, fallo", "confermo", "autorizzo", "lo autorizzo", "d'accordo", "sono d'accordo", "vai avanti", "sì, vai", "sì, grazie", "sì, per favore", "nessun problema", "hai il permesso", "sì, dai", "puoi farlo",
  ],
  ru: [
    "да", "Да.", "да, да", "да, давай", "давай", "ладно", "хорошо", "конечно", "да, конечно", "разрешаю", "я разрешаю", "подтверждаю", "согласен", "согласна", "вперёд", "делай", "сделай это", "да, делай", "окей", "да, пожалуйста", "нет проблем", "можешь делать", "ну да", "действуй",
  ],
}

/** Never a yes: a no, a doubt, a condition, another order or a remark that has a yes word inside. */
const NOT_YES: Readonly<Record<string, readonly string[]>> = {
  es: [
    // The report's own sentences.
    "Vale, para", "Puedes parar", "Puedes cancelar", "Vale, déjalo", "Vale, lo rechazo", "Hazlo mañana", "Hazlo cuando acaben los tests", "Vale, dile que añada los tests", "Pues vale, pero no",
    "no", "No lo hagas", "claro que no", "por supuesto que no", "mejor no", "ni hablar", "no, gracias", "para", "espera", "vale, espera", "cancela", "vale, cancela", "sí, cancela", "claro, cancélalo", "dale, no, espera", "sí y no", "sí, no", "vale, olvídalo", "vale, luego", "vale, ahora no",
    "sí, pero no lo borres", "sí, pero antes dime qué hace", "sí, solo si es una copia", "vale, siempre que sea en pruebas", "creo que sí", "supongo que sí", "a lo mejor sí", "no sé", "depende", "hazlo para mañana", "hazlo después", "hazlo sin borrar nada", "hazlo solo en la rama de pruebas",
    "puedes", "puedes explicarlo", "puedes repetirlo", "puedes decirme qué hace", "sí que es largo", "vale, qué hace eso", "vale, a ver", "vale, léelo entero", "claro, y luego lo borras todo", "sí, y borra también lo demás", "adelante con el otro", "dale al otro", "vale la pena mirarlo", "está claro",
    "no está claro", "de acuerdo con quién", "perfecto, ahora añade los tests", "correcto, eso falla", "vale, ya lo miro yo", "sí, ya lo he visto", "venga ya", "te he dicho que sí al otro", "sigue", "continúa", "no hay permiso", "no te doy permiso", "no tienes permiso", "permiso denegado", "Si procede, hazlo",
    "ja, ja, ja", "jajaja", "lo autorizas", "eso no", "por mí hazlo si quieres", "hazlo tú", "hazlo otra vez pero bien", "hazlo otra vez", "una vez", "esta vez no", "sí, bueno, no sé", "bien", "ya", "eh", "mmm",
  ],
  en: [
    "I can't allow that", "You cannot proceed", "I refuse to approve", "Okay, forget it", "Are you sure",
    "no", "no way", "don't do it", "do not proceed", "never", "stop", "okay, stop", "sure, but wait", "yes, but only the copy", "yes unless it deletes", "if it is safe, yes", "okay, cancel it", "you can stop", "you can cancel", "you can", "can you do it", "do it tomorrow", "do it later", "do it when the tests pass",
    "okay, tell him to add the tests", "sure, what does it do", "I'm not sure", "I am sure it is wrong", "it is not allowed", "that is not approved", "who approved this", "is it allowed", "I would allow the other one", "allow me to think", "go ahead and cancel it", "go ahead with the other one", "fine, forget it", "whatever",
    "yeah right", "I think so", "I guess", "maybe", "probably", "okay, let me see", "okay, read it again", "I won't allow it", "I don't approve", "don't you dare do it", "okay then no", "deny it", "yes and no", "yes, and delete everything else", "do it without deleting anything", "go on", "continue", "right", "hold on, okay", "I never confirmed that", "please don't",
    "never mind, okay", "once", "do it once more", "okay leave it", "yes to the other one",
  ],
  pt: [
    "Pode cancelar", "Pode parar", "não", "não faça isso", "claro que não", "sim, mas espera", "sim, mas só a cópia", "acho que sim", "talvez", "pode ser", "deixa pra lá", "ok, deixa pra lá", "faz isso amanhã", "faz isso depois", "não pode fazer", "não autorizo", "sim, cancela", "para", "espera", "tudo bem, mas não agora", "pode explicar", "claro, mas antes me diga", "não tem permissão", "sim e não", "está bem, esquece", "se for seguro, sim",
  ],
  fr: [
    "Pas d'accord", "Je ne suis pas d'accord", "non", "non merci", "ne le fais pas", "surtout pas", "bien sûr que non", "oui mais attends", "oui, mais seulement la copie", "je crois que oui", "peut-être", "d'accord, laisse tomber", "ok, annule", "fais-le demain", "fais-le plus tard", "vas-y doucement", "tu peux arrêter", "tu peux annuler",
    "je n'autorise pas", "je ne confirme pas", "oui et non", "c'est bon, arrête", "oui enfin non", "si c'est sûr, oui", "d'accord, explique", "bien sûr, et efface le reste", "ça va pas",
  ],
  de: [
    "Ist das genehmigt", "Ja, ja, ja", "nein", "nein danke", "mach das nicht", "ja, aber warte", "ja, aber nur die Kopie", "ich glaube ja", "vielleicht", "mach das morgen", "mach das später", "mach es wenn die Tests fertig sind", "du kannst aufhören", "du kannst abbrechen", "okay, lass es", "okay, vergiss es", "nicht genehmigt", "nicht einverstanden",
    "ich erlaube es nicht", "ich bin nicht einverstanden", "natürlich nicht", "auf keinen Fall", "ja und nein", "bist du sicher", "ja, was macht das", "doch nicht", "einverstanden mit wem", "ich bestätige das nicht", "kein ja", "ja, stopp", "wenn es sicher ist, ja",
  ],
  it: [
    "Dai, lascia stare", "no", "no grazie", "non farlo", "certo che no", "sì, ma aspetta", "sì, ma solo la copia", "credo di sì", "forse", "va bene, lascia perdere", "ok, annulla", "fallo domani", "fallo dopo", "puoi fermarti", "puoi annullare", "non autorizzo", "non sono d'accordo", "sì e no", "non va bene", "se è sicuro, sì", "va bene, spiegami", "certo, e cancella il resto", "dai",
    "vai piano", "sei sicuro", "non confermo",
  ],
  ru: [
    "нет", "не надо", "не делай", "не делай это", "конечно нет", "да нет", "да нет, наверное", "да, но подожди", "да, но только копию", "наверное да", "может быть", "сделай завтра", "сделай потом", "делай когда тесты закончатся", "можешь остановиться", "можешь отменить", "ладно, отмена", "ладно, забудь", "хорошо, не надо", "не разрешаю", "не подтверждаю",
    "я не согласен", "не согласна", "и да и нет", "да ладно", "если безопасно, да", "давай потом", "давай не будем", "хорошо, а что это", "стой", "да, стоп",
  ],
}

for (const [lang, rows] of Object.entries(YES)) for (const words of rows) check(`${lang} yes: «${words}»`, verdictOf(words) === "yes", verdictOf(words))
for (const [lang, rows] of Object.entries(NOT_YES)) for (const words of rows) {
  check(`${lang} never a yes: «${words}»`, verdictOf(words) !== "yes" && !isYes(words, true), verdictOf(words))
  // «unknown» lets the butler judge an ordinary permission: a sentence in a language the code reads is never that.
  check(`${lang} and not left to a model either: «${words}»`, verdictOf(words) !== "unknown", verdictOf(words))
}
// Whatever is said around a yes, in the same breath, asks again.
for (const yes of ["sí", "vale", "yes", "okay", "sim", "oui", "ja", "sì", "да"]) for (const rest of ["xilófono", "нет", "не надо", "borra lo demás", "the other one", "зонтик", "2"]) check(`«${yes}, ${rest}» is no yes`, verdictOf(`${yes}, ${rest}`) !== "yes" && verdictOf(`${rest} ${yes}`) !== "yes")
check("another language is still told apart, for the butler", ["tak, zrób to", "evet", "はい", "응"].every((w) => verdictOf(w) === "unknown"))
check("a plain no in each language is a no", ["no", "no lo hagas", "don't do it", "não", "não faça isso", "non", "pas d'accord", "nein", "mach das nicht", "non farlo", "нет", "не делай"].every((w) => verdictOf(w) === "no"), ["no", "no lo hagas", "don't do it", "não", "não faça isso", "non", "pas d'accord", "nein", "mach das nicht", "non farlo", "нет", "не делай"].map((w) => verdictOf(w)))

console.log(`\n${pass} ✓ · ${fail} ✗`)
process.exit(fail === 0 ? 0 : 1)
