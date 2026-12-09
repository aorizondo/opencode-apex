// Tipos del import de CSS inline del módulo GUI (`import css from "./gui.css?inline"`): el string con las reglas.
declare module "*.css?inline" {
  const css: string
  export default css
}
