/**
 * Puertos locales que el túnel nunca publica: los listeners del daemon, las páginas (show y
 * reveal, cuando existan) y cada proxy de credenciales. Registro en memoria del daemon; cada
 * puerto tiene un solo dueño, y su etiqueta dice cuál.
 */

const protectedPorts = new Map<number, string>()

function checkPort(port: number): void {
  if (!Number.isInteger(port) || port <= 0 || port > 65535) throw new RangeError("port must be 1-65535")
}

/** Un listener nuevo (p. ej. una página) se registra aquí antes de que el túnel pueda apuntarle. */
export function registerProtectedPort(port: number, label: string): void {
  checkPort(port)
  protectedPorts.set(port, label)
}

/** Al cerrar el listener, el puerto deja de estar protegido. */
export function unregisterProtectedPort(port: number): void {
  checkPort(port)
  protectedPorts.delete(port)
}

export function isProtectedPort(port: number): boolean {
  return protectedPorts.has(port)
}
