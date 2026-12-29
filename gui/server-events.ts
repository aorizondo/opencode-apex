/**
 * Server events for every part of the window (2.4.44). A plugin the app loads from its own computer may listen to every connected server
 * (`{ server: "*" }`). One that comes from a server the app connects to over HTTP (OpenCode Web always, Desktop with a remote server) is a
 * REMOTE plugin: the host refuses any server but its own by throwing at the subscription ("Remote plugin cannot subscribe to events from
 * another server"), and that stopped the whole part that asked. With no server named the host gives a remote plugin the events of its own.
 */
interface EventSource<S> {
  OnEvent(prefix: string, options?: { server?: string }): S
}

/** Events of every server this plugin may hear: all of them, or its own when it is a remote plugin. */
export function onServerEvents<S>(server: EventSource<S>, prefix: string): S {
  try {
    return server.OnEvent(prefix, { server: "*" })
  } catch {
    return server.OnEvent(prefix)
  }
}

/** Events of the app's own (local) server; undefined when this plugin may not hear it. */
export function onLocalEvents<S>(server: EventSource<S>, prefix: string): S | undefined {
  try {
    return server.OnEvent(prefix, { server: "local" })
  } catch {
    return undefined
  }
}
