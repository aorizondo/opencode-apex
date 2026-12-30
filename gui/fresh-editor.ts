/**
 * A window's text field that starts with the text it is made for. The host keeps a plugin's editors by creation order and
 * never drops them: after a reload the n-th `ctx.CreateEditor` of the new code gets back the n-th field of the old code,
 * with its old text, and ignores `initial`. A panel that makes its editors lazily (in draw order) would then show another
 * row's text. Call this once, where the editor is made; never on a later draw, or the person's typing is lost.
 * This file imports nothing: Desktop loads gui/ as it is.
 */

/** The part of a host editor this needs. */
interface TextField {
  Text(): string
  SetText(text: string): void
}

/** `ctx.CreateEditor(initial)`, then its text set to `initial` when the host handed back an old field holding other text. */
export function freshEditor<E extends TextField>(ctx: { CreateEditor(initial?: string): E }, initial = ""): E {
  const editor = ctx.CreateEditor(initial)
  if (editor.Text() !== initial) editor.SetText(initial)
  return editor
}
