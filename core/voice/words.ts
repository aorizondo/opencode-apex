/**
 * Words as the vocabulary of a call compares them (core/voice/vocab.ts, core/voice/known-terms.ts), and the everyday words of Spanish and
 * English that are never a name. Pure: no files, no clock.
 */

/** Words as compared: lower case, no punctuation. Accents are kept here and ignored by `bare`. */
export function words(text: string): string[] {
  return text.normalize("NFC").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []
}

const bare = (word: string): string => word.normalize("NFD").replace(/\p{M}/gu, "")

/** The words of a text as one comparable key: no case, accents or punctuation. */
export const keyOf = (text: string): string => words(text).map(bare).join(" ")

const STOP_WORDS = `a al algo ante antes aqui asi aunque bien cada como con contra cual cuando de del desde donde dos el ella ellas ello ellos en entre
era eran es esa esas ese eso esos esta estan estar estas este esto estos fue ha han hay la las le les lo los mas me mi mis mucho muy nada ni no nos
nosotros o os otra otro para pero poco por porque que quien se ser si sin sobre su sus tambien tan te tengo tiene todo tu tus un una uno unos unas y ya yo
ahora algun alguna casi cosa cosas dia dias dice digo dime entonces estoy fin hace hacer hasta hoy ir mal mejor mismo nuevo nunca parte pues quiero sea
siempre sigue solo son tengo tener tiempo todos veces ver vez voy
a about after all also am an and any are as at back be because been but by can could did do does done for from get got had has have he her here him his how
i if in into is it its just like make me more my new no not now of on one only or our out over she so some than that the their them then there these
they this to up us use was way we well were what when where which who will with would you your`.split(/\s+/)

/** A project or a tool is never called just this. */
const ORDINARY: ReadonlySet<string> = new Set(STOP_WORDS.map(bare))

export const isOrdinary = (word: string): boolean => ORDINARY.has(bare(word))
