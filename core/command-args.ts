/**
 * Arguments of a slash command. OpenCode 2.4.5 passes only the arguments in `prompt.text`
 * (`/learn-approve abc` arrives as `abc`); a client that sends the whole line still works because
 * the first token is dropped only when it is exactly `/<name>`.
 */
export function commandArgument(prompt: unknown, name: string): string {
  const raw = typeof prompt === "string" ? prompt : (prompt as { text?: unknown } | undefined)?.text
  if (typeof raw !== "string") return ""
  const words = raw.trim().split(/\s+/).filter(Boolean)
  if (words[0] === `/${name}`) words.shift()
  return words.join(" ")
}
