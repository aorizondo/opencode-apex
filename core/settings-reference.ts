/**
 * Reference forms a secret setting may hold instead of a literal. Pure and dependency-free: the backend
 * (core/settings.ts) and the Desktop page (client/settings-model.ts) share this one pattern.
 *
 * Forms: `env:NAME`, `{env:NAME}`, `${NAME}`, `file:PATH` and `{file:PATH}`, optionally after an auth scheme
 * (`Bearer `, `Basic `, `Token `). The loader expands `${NAME}` in trusted layers only.
 */

const NAME = "[A-Za-z_][A-Za-z0-9_]*"

export const REFERENCE_FORMS: readonly RegExp[] = [
  new RegExp(`^env:${NAME}$`),
  new RegExp(`^\\{env:${NAME}\\}$`),
  new RegExp(`^\\$\\{${NAME}\\}$`),
  /^file:\S.*$/,
  /^\{file:[^{}]+\}$/,
]

const SCHEME = /^(Bearer|Basic|Token) /

/** True for a reference, optionally after an auth scheme (`Bearer ${TOKEN}`, `Basic {env:PASS}`). */
export function isReferenceText(value: string): boolean {
  const bare = value.replace(SCHEME, "")
  return REFERENCE_FORMS.some((form) => form.test(bare))
}
