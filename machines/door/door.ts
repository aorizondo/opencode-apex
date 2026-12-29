// The provisioning door: the public address of the provisioning service. A host that starts with nothing but the door's
// URL and a token fetches a script from here that installs the worker and joins it to the OpenCode server as a machine.
// The worker then dials the server's machine link through this same door.
//
//   GET /ree/worker-id.sh?name=<prefix>[&fixed=1]   a script: install the worker, join as a machine    (needs the token)
//   GET /ree/join?name=<prefix>[&fixed=1]           the join string on its own                         (needs the token)
//   GET /ree/worker.mjs                             the worker itself                                  (no token)
//   GET /ree/worker.json                            its manifest: version, sha256, path (the update source) (no token)
//   GET /api/experimental/machine/link (upgrade)    the machine link: one checked WebSocket opening, then piped (openLink)
//
// Of the OpenCode server only the machine link is reachable, and only as one WebSocket opening: the door rebuilds the
// upgrade head itself, and bytes move between the two sides only after the server's 101. Any other request on the link
// path is a 400 and never reaches the server; any other path is a 404, never proxied.
//
// The worker and its manifest need no token: the bundle ships in the public npm package and the updater checks its
// SHA-256 (machines/worker/update.ts). A token presented to them, right or wrong, is ignored, never a 401: hosts set up
// earlier still send one. The token mints joins, so the two paths that do so keep requiring it. It is accepted as
// `Authorization: Bearer` always, and in the query (`?token=`) only while `tokenInQuery` is on. Logs carry a fingerprint
// of the token, never the token, a join string or a password. Unofficial: not affiliated with or supported by OpenCode.

import crypto from "node:crypto"
import fs from "node:fs"
import net from "node:net"
import type { Duplex } from "node:stream"
import tls from "node:tls"

export const LINK_PATH = "/api/experimental/machine/link"
export const WORKER_PATH = "/ree/worker.mjs"
/** Largest request head the door reads before it drops the connection. */
export const MAX_HEAD_BYTES = 8192
/** How long a connection may take to send its complete request head. */
export const HEAD_TIMEOUT_MS = 10_000
/** Connections still reading their request head, at once; the rest are dropped on arrival. A link leaves this count at its 101. */
export const MAX_CONNECTIONS = 64
/** Links still opening (no 101 from the server yet), at once; the rest are answered 503. */
export const MAX_LINKING = 16
/** Established links (after the server's 101) at once; a link beyond it is answered 503 before the server is dialled. */
export const MAX_LINKS = 512
/** How long a link may take to connect to the server and to get its 101 head. */
export const UPSTREAM_TIMEOUT_MS = 10_000
/** How long a caller may stay silent after its 101 before the link is closed. OpenCode gives a link ten seconds to finish its handshake. */
export const CALLER_SILENCE_MS = 10_000
/** Largest head the server's answer to a link may have before the door gives up on it. */
export const MAX_UPSTREAM_HEAD_BYTES = 8192
/** How long the answer to a connection that is not a link may take to be ready, after its head is read. */
export const ANSWER_READY_MS = 30_000
/** A reply that makes no progress for this long is cut: the client does not read. */
export const REPLY_STALL_MS = 10_000
/** Absolute cap, from accept, on a connection that is not an established link: a generous bound, not a short total. */
export const CONNECTION_MAX_MS = 300_000
/** Replies are written in chunks this size, so progress is seen at this granularity (a slow honest line keeps progress). */
const REPLY_CHUNK_BYTES = 1024

export interface DoorPolicy {
  readonly open: boolean
  /** `names`: only the names in `fixedNames`; `any`; `off`. Refused whatever the value when `open`. */
  readonly fixed: "names" | "any" | "off"
  readonly fixedNames: readonly string[]
  /** Names that receive secrets (cred.env.machines) or belong to a provider (machines.environments): never fixed, and a random name is redrawn when it collides. */
  readonly protectedNames: readonly string[]
}

export interface DoorWorker {
  /** The file a host receives. */
  readonly path: string
  readonly version: string
  readonly sha256: string
}

export interface DoorOptions {
  readonly port: number
  readonly host?: string
  /** The address hosts reach this door at (the tunnel's https URL). Used in the scripts. */
  readonly publicUrl: string
  /** What a host must present. Not needed when `policy.open`. */
  readonly token?: string
  /** Default true (machines.door.tokenInQuery). */
  readonly tokenInQuery?: boolean
  readonly policy: DoorPolicy
  readonly worker: DoorWorker
  /** The OpenCode server the machine link is passed to, as a plain TCP address. */
  readonly upstream: {
    readonly host: string
    readonly port: number
    /** https server: the link is carried over TLS (SNI = host, certificate checked). */
    readonly secure?: boolean
    /** Extra trust anchor for the upstream certificate. Tests only: the child never sets it. */
    readonly ca?: string
  }
  /** Creates the invite of a machine name on the server: the join string. */
  readonly invite: (name: string, replace: boolean) => Promise<string>
  /** Log lines: never a token, a join string or a password. */
  readonly log?: (message: string) => void
  /** Source of the random name suffix (3 random bytes as hex by default). */
  readonly random?: () => string
  readonly maxConnections?: number
  /** Default MAX_LINKS: established links, counted apart from the connections still reading their head. */
  readonly maxLinks?: number
  readonly headTimeoutMs?: number
  /** Default UPSTREAM_TIMEOUT_MS. */
  readonly upstreamTimeoutMs?: number
  /** Default CALLER_SILENCE_MS. */
  readonly callerSilenceMs?: number
  /** Default ANSWER_READY_MS. */
  readonly answerReadyMs?: number
  /** Default REPLY_STALL_MS. */
  readonly replyStallMs?: number
  /** Default CONNECTION_MAX_MS. */
  readonly connectionMaxMs?: number
}

export interface Door {
  readonly port: number
  readonly close: () => Promise<void>
}

export class DoorRefusal extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
  }
}

/** A machine name from whatever a host called itself: lowercase letters, digits and hyphens, starting with a letter. */
export const machineName = (prefix: string, suffix?: string) => {
  const tail = suffix ? `-${suffix}` : ""
  const cleaned = prefix.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^[^a-z]+/, "").replace(/-+$/, "")
  const head = (cleaned || "machine").slice(0, 63 - tail.length).replace(/-+$/, "")
  const name = head + tail
  return name.length < 2 ? `machine${tail || "-x"}` : name
}

/** Whether a host may take over the existing machine `name` with `fixed=1`, and why not. */
export const fixedAllowed = (name: string, policy: DoorPolicy): { readonly ok: boolean; readonly reason?: string } => {
  if (policy.open) return { ok: false, reason: "the door is open: fixed names are refused" }
  if (policy.protectedNames.includes(name)) return { ok: false, reason: "that machine receives secrets or is managed by a provider" }
  if (policy.fixed === "off") return { ok: false, reason: "fixed names are off (machines.door.fixed)" }
  if (policy.fixed === "any") return { ok: true }
  return policy.fixedNames.includes(name) ? { ok: true } : { ok: false, reason: "that name is not in machines.door.fixedNames" }
}

/** The machine name for a request: the fixed name when allowed, else a random suffix redrawn on collision. */
export const chooseName = (prefix: string, fixed: boolean, policy: DoorPolicy, random: () => string) => {
  if (fixed) {
    const name = machineName(prefix)
    const decision = fixedAllowed(name, policy)
    if (!decision.ok) throw new DoorRefusal(403, `fixed=1 is refused: ${decision.reason}
`)
    return name
  }
  for (let attempt = 0; attempt < 20; attempt++) {
    const name = machineName(prefix, random())
    if (!policy.protectedNames.includes(name)) return name
  }
  throw new DoorRefusal(503, "no free machine name; try again\n")
}

/** The first 8 hex digits of the token's SHA-256: what a log line may show of it. */
export const fingerprint = (token: string) => crypto.createHash("sha256").update(token).digest("hex").slice(0, 8)

const digest = (value: string) => crypto.createHash("sha256").update(value).digest()

/** Constant-time comparison; both sides are hashed first, so the length does not leak. */
export const tokenMatches = (presented: string | undefined, token: string) =>
  presented !== undefined && crypto.timingSafeEqual(digest(presented), digest(token))

/** The token a request presents: `Authorization: Bearer`, or the query when `tokenInQuery` is on. */
export const presentedToken = (url: URL, authorization: string | undefined, tokenInQuery: boolean): string | undefined => {
  const match = /^Bearer (.+)$/.exec(authorization ?? "")
  if (match) return match[1]
  return tokenInQuery ? (url.searchParams.get("token") ?? undefined) : undefined
}

/**
 * Where the worker is installed, in this order: APEX_MACHINE_HOME; REE_HOME (a host set up by ree); ~/.ree when that
 * folder already exists (the host keeps its identity); else ~/.apex-machine. Plain sh, as the script itself.
 */
export const HOME_SELECTION = [
  'if [ -n "${APEX_MACHINE_HOME:-}" ]; then :',
  'elif [ -n "${REE_HOME:-}" ]; then APEX_MACHINE_HOME="$REE_HOME"',
  'elif [ -d "$HOME/.ree" ]; then APEX_MACHINE_HOME="$HOME/.ree"',
  'else APEX_MACHINE_HOME="$HOME/.apex-machine"; fi',
]

/**
 * The runtime the worker runs on, chosen before anything is installed: APEX_MACHINE_RUNTIME when it is set (a node is
 * probed too); else node when it has a global WebSocket; else bun; else stop with one line naming what is required and
 * what was found. A node without WebSocket (Node 20, Debian's system node) would install a worker that can never
 * connect, so it is refused here, not left to fail silently. Plain sh, as the script itself.
 */
export const RUNTIME_SELECTION = [
  'NODE="$(command -v node || true)"',
  'BUN="$(command -v bun || true)"',
  'RUNTIME=""',
  'if [ -n "${APEX_MACHINE_RUNTIME:-}" ]; then',
  '  RUNTIME="$APEX_MACHINE_RUNTIME"',
  '  [ -x "$RUNTIME" ] || { echo "apex-machine: APEX_MACHINE_RUNTIME is not executable: $RUNTIME" >&2; exit 1; }',
  '  case "$RUNTIME" in node|*/node) "$RUNTIME" -e \'process.exit(typeof WebSocket === "function" ? 0 : 1)\' >/dev/null 2>&1 || { echo "apex-machine: APEX_MACHINE_RUNTIME $RUNTIME has no WebSocket: Node 22 or newer, or Bun, is required" >&2; exit 1; } ;; esac',
  'elif [ -n "$NODE" ] && "$NODE" -e \'process.exit(typeof WebSocket === "function" ? 0 : 1)\' >/dev/null 2>&1; then RUNTIME="$NODE"',
  'elif [ -n "$BUN" ]; then RUNTIME="$BUN"',
  'else',
  '  FOUND="no node"; [ -z "$NODE" ] || FOUND="node $("$NODE" -p process.version 2>/dev/null || echo unknown)"',
  '  echo "apex-machine: Node 22 or newer, or Bun, is required; found $FOUND" >&2; exit 1',
  'fi',
]

const quote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`

/**
 * The public URL of the door, as the hosts and the tunnel use it: http or https, the root path only, no query and no
 * fragment. The link and the downloads are built from it, so a path would make them disagree. Undefined when it is fine.
 */
export const publicUrlProblem = (value: string): string | undefined => {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return "publicUrl is not a URL"
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return `publicUrl must be http or https, not ${url.protocol}`
  if (url.username || url.password) return "publicUrl must have no user name or password: the door's address is written into every script"
  if (url.pathname !== "/") return "publicUrl must have no path: the door's routes start at the root"
  if (url.search) return "publicUrl must have no query"
  if (url.hash) return "publicUrl must have no fragment"
  return undefined
}

/**
 * The script a host runs. The join goes to the worker on stdin (`join -`), never on a command line. The worker and its
 * manifest need no token, so the script carries none: the update source is a plain URL in state/update-url, and no file
 * under the host's home holds the door's token.
 */
export const provisionScript = (input: { readonly base: string; readonly name: string; readonly join: string }) =>
  [
    "#!/bin/sh",
    "# Installs the apex machine worker under $APEX_MACHINE_HOME and joins this host to the OpenCode server.",
    "set -eu",
    // The runtime first: a refused host is left without even the folder. Then the folder, private from its creation.
    ...RUNTIME_SELECTION,
    ...HOME_SELECTION,
    "umask 077",
    'mkdir -p "$APEX_MACHINE_HOME/state"',
    `curl -fsSL ${quote(`${input.base}${WORKER_PATH}`)} -o "$APEX_MACHINE_HOME/apex-machine-worker.mjs"`,
    `printf '%s' ${quote(input.join)} | "$RUNTIME" "$APEX_MACHINE_HOME/apex-machine-worker.mjs" join - --state "$APEX_MACHINE_HOME/state"`,
    `printf '%s\\n' ${quote(`${input.base}/ree/worker.json`)} > "$APEX_MACHINE_HOME/state/update-url"`,
    `printf '%s\\n' ${quote(input.name)} > "$APEX_MACHINE_HOME/name"`,
    `echo ${quote(`apex-machine: joined as ${input.name}`)}`,
    "",
  ].join("\n")

/**
 * The Sec-WebSocket-Key of a request that is exactly one WebSocket opening of the machine link: GET, the exact path,
 * HTTP/1.1, `Connection` with the token upgrade, `Upgrade: websocket`, version 13, a 16-byte key and no body.
 * Anything else is undefined: the link takes nothing but a WebSocket opening.
 */
export const linkKey = (requestLine: string, headers: ReadonlyMap<string, string>): string | undefined => {
  if (requestLine !== `GET ${LINK_PATH} HTTP/1.1`) return undefined
  if (headers.has("content-length") || headers.has("transfer-encoding")) return undefined
  const tokens = (headers.get("connection") ?? "").split(",").map((token) => token.trim().toLowerCase())
  if (!tokens.includes("upgrade")) return undefined
  if ((headers.get("upgrade") ?? "").toLowerCase() !== "websocket") return undefined
  if (headers.get("sec-websocket-version") !== "13") return undefined
  const key = headers.get("sec-websocket-key") ?? ""
  if (!/^[A-Za-z0-9+/]{22}==$/.test(key) || Buffer.from(key, "base64").length !== 16) return undefined
  return key
}

/** Whether a host name or address is the loopback interface: localhost, 127.x.x.x or ::1 (brackets allowed). */
export const isLoopback = (host: string) => {
  const bare = host.replace(/^\[(.*)\]$/, "$1").toLowerCase()
  return bare === "localhost" || /^127\.\d+\.\d+\.\d+$/.test(bare) || bare === "::1"
}

/**
 * Writes a fixed answer, then closes the connection: the socket is destroyed once the answer has flushed, or when no
 * chunk of it has flushed for `stallMs`, whichever comes first. A client that never reads never holds its slot.
 */
const closeWith = (socket: net.Socket, bytes: Buffer, stallMs: number) => {
  let progressAt = Date.now()
  const watch = setInterval(() => {
    if (Date.now() - progressAt >= stallMs) socket.destroy()
  }, Math.max(1, Math.floor(stallMs / 4)))
  socket.once("close", () => clearInterval(watch))
  for (let at = 0; at < bytes.length; at += REPLY_CHUNK_BYTES) {
    socket.write(bytes.subarray(at, at + REPLY_CHUNK_BYTES), () => {
      progressAt = Date.now()
    })
  }
  socket.end(() => socket.destroy())
}

const reply = (status: number, type: string, body: string | Buffer) => {
  const bytes = typeof body === "string" ? Buffer.from(body) : body
  const text =
    status === 200 ? "OK" : status === 400 ? "Bad Request" : status === 404 ? "Not Found" : status === 401 ? "Unauthorized" : status === 403 ? "Forbidden" : status === 502 ? "Bad Gateway" : status === 503 ? "Service Unavailable" : "Error"
  return Buffer.concat([
    Buffer.from(`HTTP/1.1 ${status} ${text}\r\ncontent-type: ${type}\r\ncontent-length: ${bytes.length}\r\ncache-control: no-store\r\nconnection: close\r\n\r\n`),
    bytes,
  ])
}

/** Starts the door. Resolves with the port it listens on (0 asks for a free one) and a close function. */
export const startDoor = (options: DoorOptions): Promise<Door> => {
  const log = options.log ?? (() => {})
  const tokenInQuery = options.tokenInQuery ?? true
  const random = options.random ?? (() => crypto.randomBytes(3).toString("hex"))
  const maxConnections = options.maxConnections ?? MAX_CONNECTIONS
  const maxLinks = options.maxLinks ?? MAX_LINKS
  const headTimeoutMs = options.headTimeoutMs ?? HEAD_TIMEOUT_MS
  const upstreamTimeoutMs = options.upstreamTimeoutMs ?? UPSTREAM_TIMEOUT_MS
  const callerSilenceMs = options.callerSilenceMs ?? CALLER_SILENCE_MS
  const answerReadyMs = options.answerReadyMs ?? ANSWER_READY_MS
  const replyStallMs = options.replyStallMs ?? REPLY_STALL_MS
  const connectionMaxMs = options.connectionMaxMs ?? CONNECTION_MAX_MS
  /** Links still opening (no 101 yet), and established ones; the second counts apart from the connections of the first pool. */
  let linking = 0
  let links = 0
  if (!options.token && !options.policy.open) return Promise.reject(new Error("a token is required, or open: true to accept any host"))
  const problem = publicUrlProblem(options.publicUrl)
  if (problem) return Promise.reject(new Error(problem))
  if (options.policy.open) log("WARNING: the door is open: any host that knows its address can join this server")
  if (!isLoopback(options.host ?? "127.0.0.1")) log("WARNING: the door listens on a non-loopback address: its token and the machine link travel in clear text (the door has no TLS)")
  const publicUrl = new URL(options.publicUrl)
  if (publicUrl.protocol === "http:" && !isLoopback(publicUrl.hostname)) log("WARNING: publicUrl is http on a non-loopback host: the token and the machine link travel in clear text (the door has no TLS)")
  const base = publicUrl.origin
  // The worker is read once, here: the bytes served are the bytes whose SHA-256 the manifest gives.
  let workerBytes: Buffer
  try {
    workerBytes = fs.readFileSync(options.worker.path)
  } catch (cause) {
    return Promise.reject(new Error(`the worker file cannot be read: ${cause instanceof Error ? cause.message : String(cause)}`))
  }
  const served = crypto.createHash("sha256").update(workerBytes).digest("hex")
  if (served !== options.worker.sha256.toLowerCase()) return Promise.reject(new Error("the worker file does not match its SHA-256: refusing to start"))

  const authorized = (url: URL, authorization: string | undefined) => {
    if (options.policy.open) return true
    return tokenMatches(presentedToken(url, authorization, tokenInQuery), options.token!)
  }

  /** The log form of a request: the path, and the query with its token replaced by the fingerprint. */
  const shown = (url: URL) => {
    const copy = new URL(url.href)
    if (copy.searchParams.has("token")) copy.searchParams.set("token", `fp:${fingerprint(options.token ?? "")}`)
    return copy.pathname + copy.search
  }

  const answer = async (method: string, url: URL, authorization: string | undefined): Promise<Buffer> => {
    const known = ["/ree/worker-id.sh", "/ree/join", WORKER_PATH, "/ree/worker.json"].includes(url.pathname)
    if (method !== "GET" || !known) {
      log(`${method} ${shown(url)} 404`)
      return reply(404, "text/plain", "not found\n")
    }
    // The worker and its manifest are public (see the header): whatever is presented to them is not checked.
    const open = url.pathname === WORKER_PATH || url.pathname === "/ree/worker.json"
    if (!open && !authorized(url, authorization)) {
      log(`${method} ${shown(url)} 401`)
      return reply(401, "text/plain", "a valid token is required\n")
    }
    try {
      if (url.pathname === WORKER_PATH) {
        log(`${method} ${shown(url)} 200`)
        return reply(200, "text/javascript", workerBytes)
      }
      if (url.pathname === "/ree/worker.json") {
        log(`${method} ${shown(url)} 200`)
        const manifest = { version: options.worker.version, sha256: served, path: WORKER_PATH }
        return reply(200, "application/json", JSON.stringify(manifest) + "\n")
      }
      const fixed = url.searchParams.get("fixed") === "1"
      const name = chooseName(url.searchParams.get("name") ?? "machine", fixed, options.policy, random)
      const join = await options.invite(name, fixed)
      log(`invited ${name}`)
      log(`${method} ${shown(url)} 200`)
      if (url.pathname === "/ree/join") return reply(200, "text/plain", `${name} ${join}\n`)
      const script = provisionScript({ base, name, join })
      return reply(200, "text/x-shellscript", script)
    } catch (cause) {
      if (cause instanceof DoorRefusal) {
        log(`${method} ${shown(url)} ${cause.status}`)
        return reply(cause.status, "text/plain", cause.message)
      }
      log(`${method} ${shown(url)} 502: ${cause instanceof Error ? cause.message : "invite failed"}`)
      return reply(502, "text/plain", "the server could not provision this host\n")
    }
  }

  // Connections reading their head, counted against maxConnections. A link leaves this pool at its 101 (see onData).
  let reading = 0
  const sockets = new Set<net.Socket>()
  /** Links (the caller's socket and the server's connection) still opening or open: close() destroys them too. */
  const linked = new Set<net.Socket | Duplex>()
  const server = net.createServer((socket) => {
    if (reading >= maxConnections) return socket.destroy()
    reading++
    sockets.add(socket)
    let finished = false
    const done = () => {
      if (finished) return
      finished = true
      reading--
      sockets.delete(socket)
    }
    socket.on("close", done)
    socket.on("error", () => socket.destroy())
    // Every connection that is not an established link is cut within a bounded time, reply included (see closeWith).
    const cap = setTimeout(() => socket.destroy(), connectionMaxMs)
    let ready: ReturnType<typeof setTimeout> | undefined
    socket.once("close", () => {
      clearTimeout(cap)
      clearTimeout(ready)
    })
    let pending = Buffer.alloc(0)
    const timer = setTimeout(() => socket.destroy(), headTimeoutMs)
    const onData = (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk])
      const end = pending.indexOf("\r\n\r\n")
      if (end === -1) {
        if (pending.length > MAX_HEAD_BYTES) socket.destroy()
        return
      }
      if (end + 4 > MAX_HEAD_BYTES) return socket.destroy()
      clearTimeout(timer)
      socket.off("data", onData)
      const lines = pending.subarray(0, end).toString("latin1").split("\r\n")
      const rest = pending.subarray(end + 4)
      const [method = "", target = "/"] = (lines[0] ?? "").split(" ")
      const headers = new Map<string, string>()
      for (const line of lines.slice(1)) {
        const colon = line.indexOf(":")
        if (colon > 0) headers.set(line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim())
      }
      let url: URL
      try {
        url = new URL(target, base)
      } catch {
        return socket.destroy()
      }
      if (url.pathname === LINK_PATH) {
        const key = linkKey(lines[0] ?? "", headers)
        if (key === undefined || rest.length > 0) {
          log(`GET ${LINK_PATH} refused: not a bare WebSocket opening`)
          return closeWith(socket, reply(400, "text/plain", "a WebSocket upgrade of the machine link is required\n"), replyStallMs)
        }
        // The head slot is free from here: the link is counted in the link pool, not in the connections.
        done()
        return openLink(socket, key, () => clearTimeout(cap))
      }
      ready = setTimeout(() => socket.destroy(), answerReadyMs)
      void answer(method, url, headers.get("authorization")).then(
        (bytes) => {
          clearTimeout(ready)
          closeWith(socket, bytes, replyStallMs)
        },
        () => socket.destroy(),
      )
    }
    socket.on("data", onData)
  })

  /**
   * The machine link to the OpenCode server. The upstream request is built here from the validated key and the fixed
   * headers of a WebSocket client, so nothing else of the caller's head reaches the server. The server's answer is read
   * here: a 101 is written to the caller and the two sides are piped. Anything else, a timeout, a closed connection or a
   * byte the caller sends before the 101 ends both sockets: a fixed 502 when the answer failed, nothing for the bytes.
   * A link counts in the link pool from its 101 until either side is gone; a link over MAX_LINKS is refused before dialling.
   */
  const openLink = (socket: net.Socket, key: string, unbounded: () => void) => {
    if (linking >= MAX_LINKING) return closeWith(socket, reply(503, "text/plain", "too many links are opening; try again\n"), replyStallMs)
    if (links >= maxLinks) return closeWith(socket, reply(503, "text/plain", "too many links are open; try again\n"), replyStallMs)
    linking++
    linked.add(socket)
    socket.once("close", () => linked.delete(socket))
    const { host, port, secure, ca } = options.upstream
    let settled = false
    let established = false
    let counted = false
    let upstream: Duplex | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    let head = Buffer.alloc(0)
    /** The first call leaves the connecting state and returns true; later calls return false. */
    const settle = () => {
      if (settled) return false
      settled = true
      linking--
      clearTimeout(timer)
      return true
    }
    /** A link leaves the link pool once, when either side is gone. */
    const release = () => {
      if (!counted) return
      counted = false
      links--
    }
    const refuse = (note: string) => {
      if (!settle()) return
      upstream?.destroy()
      log(`GET ${LINK_PATH} refused: ${note}`)
      closeWith(socket, reply(502, "text/plain", "the server could not open this link\n"), replyStallMs)
    }
    const early = () => {
      settle()
      upstream?.destroy()
      socket.destroy()
    }
    socket.on("data", early)
    socket.once("close", () => {
      settle()
      release()
      upstream?.destroy()
    })
    const onConnected = () => {
      const hostHeader = net.isIPv6(host) ? `[${host}]:${port}` : `${host}:${port}`
      upstream?.write(
        `GET ${LINK_PATH} HTTP/1.1\r\nHost: ${hostHeader}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`,
      )
    }
    const connection: Duplex = secure
      ? tls.connect({ host, port, servername: net.isIP(host) ? undefined : host, ...(ca ? { ca } : {}), rejectUnauthorized: true }, onConnected)
      : net.connect(port, host, onConnected)
    upstream = connection
    linked.add(connection)
    connection.once("close", () => linked.delete(connection))
    timer = setTimeout(() => refuse("the server did not answer in time"), upstreamTimeoutMs)
    const onAnswer = (chunk: Buffer) => {
      head = Buffer.concat([head, chunk])
      const end = head.indexOf("\r\n\r\n")
      if (end === -1) {
        if (head.length > MAX_UPSTREAM_HEAD_BYTES) refuse("the server's answer head is too large")
        return
      }
      connection.off("data", onAnswer)
      if (end + 4 > MAX_UPSTREAM_HEAD_BYTES) return refuse("the server's answer head is too large")
      // The status line only: a status must be three digits, then a space or the end of the line.
      const statusLine = head.subarray(0, end).toString("latin1").split("\r\n")[0] ?? ""
      const status = /^HTTP\/1\.[01] (\d{3})(?: |$)/.exec(statusLine)?.[1]
      if (status !== "101") return refuse(`the server answered ${status ?? "without a status"}`)
      if (!settle()) return connection.destroy()
      established = true
      // An established link has no limit but callerSilenceMs: the connection cap no longer applies to it.
      unbounded()
      counted = true
      links++
      socket.off("data", early)
      // The 101 head, and whatever the server sent after it, go to the caller as they came.
      socket.write(head)
      connection.pipe(socket)
      socket.pipe(connection)
      // A link is long-lived; only a caller that never speaks is cut. A worker speaks at once.
      const silence = setTimeout(() => socket.destroy(), callerSilenceMs)
      socket.once("data", () => clearTimeout(silence))
      socket.once("close", () => clearTimeout(silence))
      log(`GET ${LINK_PATH} link`)
    }
    connection.on("data", onAnswer)
    connection.on("error", () => (established ? socket.destroy() : refuse("the server connection failed")))
    connection.on("close", () => (established ? socket.destroy() : refuse("the server closed before its answer")))
  }

  return new Promise<Door>((resolve, reject) => {
    server.once("error", reject)
    server.listen(options.port, options.host ?? "127.0.0.1", () => {
      const address = server.address()
      resolve({
        port: typeof address === "object" && address ? address.port : options.port,
        close: () =>
          new Promise<void>((finish) => {
            for (const socket of [...sockets, ...linked]) socket.destroy()
            server.close(() => finish())
          }),
      })
    })
  })
}
