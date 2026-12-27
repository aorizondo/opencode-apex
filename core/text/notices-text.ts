/** Notices a person gets without asking, and the lines around the tour. */
export const EN = {
  automationsOff:
    'apex: you have OpenCode automations on the "apex" server, but modules.automations is off, so they never fire. Turn it on in the apex settings (Automations) or set { "modules": { "automations": true } } in your global apex config.',
}

export const ES: Record<keyof typeof EN, string> = {
  automationsOff:
    'apex: tienes automatizaciones de OpenCode en el servidor «apex», pero modules.automations está apagado y nunca se ejecutan. Enciéndelo en los ajustes de apex (Automatizaciones) o pon { "modules": { "automations": true } } en tu configuración global de apex.',
}
