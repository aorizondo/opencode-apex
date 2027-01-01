/** The permission prompt of a risk class (core/risk-classes.ts) and `/apex-risk` (core/risk-report.ts). */
export const EN = {
  prompt: "[apex · risk {id}] {why}",
  "why.destructive-shell": "this command destroys or stops something",
  "why.remote-code": "this runs a download as code",
  "why.outside-project": "this path is outside the project",
  "why.mcp-write": "this tool changes something in another service",
  "why.mcp-unknown": "apex cannot tell what this tool does",
  "why.publish-push": "this publishes or pushes",
  "why.deploy": "this changes a running environment",
  "why.upload-exfil": "this sends data out of your computer",
  "why.credentials": "this reads secrets",
  "why.external-messaging": "this writes to other people",
  "why.opaque-shell": "OpenCode could not parse this command",
  "why.failed": "the risk check failed, so it asks",


  head: "[apex · risk] What the risk classes in report mode would have asked. Nothing was blocked.",
  modes: "Modes: {list}",
  none: "{id}: nothing seen",
  count: "{id}: {n} since {since} (another class already asked for {asked})",
  more: "and {n} more kinds",
  unknown: "No risk class '{name}'. Classes: {list}",
  how: "To make a class ask, set risk.classes.<class> to \"advisor\" or \"person\" in your global config; \"off\" stops it.",
}

export const ES: Record<keyof typeof EN, string> = {
  prompt: "[apex · riesgo {id}] {why}",
  "why.destructive-shell": "esta orden destruye o detiene algo",
  "why.remote-code": "esto ejecuta una descarga como código",
  "why.outside-project": "esta ruta está fuera del proyecto",
  "why.mcp-write": "esta herramienta cambia algo en otro servicio",
  "why.mcp-unknown": "apex no sabe qué hace esta herramienta",
  "why.publish-push": "esto publica o sube cambios",
  "why.deploy": "esto cambia un entorno en marcha",
  "why.upload-exfil": "esto envía datos fuera de tu equipo",
  "why.credentials": "esto lee secretos",
  "why.external-messaging": "esto escribe a otras personas",
  "why.opaque-shell": "OpenCode no pudo analizar esta orden",
  "why.failed": "falló la comprobación de riesgo, así que pregunta",

  head: "[apex · riesgo] Lo que habrían preguntado las clases de riesgo en modo informe. No se bloqueó nada.",
  modes: "Modos: {list}",
  none: "{id}: nada visto",
  count: "{id}: {n} desde {since} (otra clase ya preguntó en {asked})",
  more: "y {n} tipos más",
  unknown: "No existe la clase de riesgo '{name}'. Clases: {list}",
  how: "Para que una clase pregunte, pon risk.classes.<clase> en \"advisor\" o \"person\" en tu configuración global; con \"off\" deja de mirar.",
}
