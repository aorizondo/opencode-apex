/**
 * Cierre de cada petición que apex manda a un advisor o a un bibliotecario.
 *
 * La última línea de la petición es la regla que el modelo tiene más cerca. Si detrás
 * va actividad (o una plantilla propia con texto largo), la regla queda enterrada y el
 * modelo acaba escribiendo un resumen. Por eso el cierre va siempre al final, una sola vez.
 *
 * Las frases viven aquí: los renderers y el ensamblado final del advisor las usan igual.
 */

/** Peticiones que piden actuar (decidir, responder, consolidar, proponer). */
export const REQUEST_CLOSE = "Last rule: act via your tool, then reply exactly: ok"

/** Revisiones de fondo: actuar es opcional (lo normal es no decir nada). */
export const REVIEW_CLOSE = "Last rule: act via your tools only if needed, then reply exactly: ok"

/** Todas las frases de cierre: se quitan antes de volver a poner una. */
export const CLOSE_LINES: readonly string[] = [REQUEST_CLOSE, REVIEW_CLOSE]

/**
 * Deja `close` como ÚLTIMA línea del texto. Quita antes cualquier cierre que ya estuviera
 * (de un renderer o de una plantilla propia), así no sale duplicado.
 */
export function closeRequest(text: string, close: string = REQUEST_CLOSE): string {
  const body = text
    .split("\n")
    .filter((line) => !CLOSE_LINES.includes(line.trim()))
    .join("\n")
    .replace(/\s+$/, "")
  return `${body}\n${close}`
}
