import type { SpeechMeta } from "../../daemon/call.js"

/**
 * What a line to say is, when it is a question of a permission or an order: which question, its essentials and what to
 * repeat. One reader for the three ways a line gets to a call (the daemon's route, the app's bridge and its helper): a
 * mark lost on the way would leave the person's yes without the question it answers.
 */
export function speechMetaOf(body: Record<string, unknown>): SpeechMeta | undefined {
  const field = (name: string, max: number): Record<string, string> => (typeof body[name] === "string" && body[name] !== "" ? { [name]: (body[name] as string).slice(0, max) } : {})
  const meta: SpeechMeta = { ...field("tag", 40), ...field("ask", 200), ...field("essential", 1200), ...field("again", 1800) }
  return Object.keys(meta).length > 0 ? meta : undefined
}
