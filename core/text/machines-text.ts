// What the machines module says to the person (English and Spanish). Read with personSay (core/speaking.ts).

export const EN = {
  destroyTitle: "Destroy {name}?",
  destroyHelp: "This deletes {name} on {provider}, its disk included. It cannot be undone. The agent asked for it.",
  keep: "Keep",
  destroy: "Destroy",
  notDestroyed: "{name} is kept: it was not destroyed.",
  noUi: "Not destroyed: there is no way to ask you.",
  flagOff: "Machines are off in OpenCode: set OPENCODE_FLAGS=machines or experimental.machines in your OpenCode config. Machines are experimental.",
} as const

export const ES = {
  destroyTitle: "¿Destruir {name}?",
  destroyHelp: "Esto borra {name} en {provider}, con su disco. No se puede deshacer. Lo ha pedido el agente.",
  keep: "Mantener",
  destroy: "Destruir",
  notDestroyed: "{name} se mantiene: no se ha destruido.",
  noUi: "No destruido: no hay forma de preguntarte.",
  flagOff: "Las máquinas están apagadas en OpenCode: pon OPENCODE_FLAGS=machines o experimental.machines en tu configuración de OpenCode. Son experimentales.",
} as const
