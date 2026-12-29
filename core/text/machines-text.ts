// What the machines module says to the person (English and Spanish). Read with personSay (core/speaking.ts).

export const EN = {
  destroyTitle: "Destroy {name}?",
  destroyHelp: "This deletes {name} on {provider}, its disk included. It cannot be undone. The agent asked for it.",
  keep: "Keep",
  destroy: "Destroy",
  notDestroyed: "{name} is kept: it was not destroyed.",
  noUi: "Not destroyed: there is no way to ask you.",
  flagOff: "Machines are off in OpenCode: set OPENCODE_FLAGS=machines or experimental.machines in your OpenCode config. Machines are experimental.",
  doorOff: "The door is off. Set machines.door.enabled to true in your global apex config: only you can turn it on, since the door hands join strings to machines that cannot reach this computer. Then start it again. To read its token, ask for apex_cred_show with the name apex-machines-door.",
} as const

export const ES = {
  destroyTitle: "¿Destruir {name}?",
  destroyHelp: "Esto borra {name} en {provider}, con su disco. No se puede deshacer. Lo ha pedido el agente.",
  keep: "Mantener",
  destroy: "Destruir",
  notDestroyed: "{name} se mantiene: no se ha destruido.",
  noUi: "No destruido: no hay forma de preguntarte.",
  flagOff: "Las máquinas están apagadas en OpenCode: pon OPENCODE_FLAGS=machines o experimental.machines en tu configuración de OpenCode. Son experimentales.",
  doorOff: "La puerta está apagada. Pon machines.door.enabled en true en tu configuración global de apex: solo lo puedes activar tú, porque la puerta entrega cadenas de unión a máquinas que no alcanzan este equipo. Luego vuelve a arrancarla. Para leer su token, pide apex_cred_show con el nombre apex-machines-door.",
} as const
