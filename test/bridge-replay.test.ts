/**
 * What the `apex` bridge never loses, and what it says when it does (daemon/bridge.ts, mcp/events-core.ts, mcp/feed.ts), with the real
 * callback store (daemon/callbacks.ts), the official MCP client and a fake OpenCode server:
 *  - a callback reaches its automation after a daemon restart whatever stream comes back first, and a burst is paced, not cut;
 *  - `callback.received` filters by name; a store that was reset; the stdio fallback, with the daemon's SSE route;
 *  - the loop guard after a restart in the middle of a turn;
 *  - a session that does not answer holds only its own events;
 *  - `truncated: true` reaches every stream that may have missed something.
 */

import { createServer } from "node:http"
import { mkdtempSync, rmSync } from "node:fs"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client"
import { z } from "zod"

const APEX = new URL("..", import.meta.url).pathname.replace(/\/$/, "")
const { createBridge } = await import(`${APEX}/daemon/bridge.ts`)
const { bridgeEntryParts } = await import(`${APEX}/daemon/bridge-id.ts`)
const { CallbackStore, openStream } = await import(`${APEX}/daemon/callbacks.ts`)
const { createEvents, CALLBACK_QUEUE_CAP } = await import(`${APEX}/mcp/events-core.ts`)
const { createCallbackFeed } = await import(`${APEX}/mcp/feed.ts`)
const { lookupTurnVia } = await import(`${APEX}/mcp/opencode-io.ts`)

let passed = 0
let failed = 0
const check = (name: string, ok: boolean, detail?: unknown) => {
  if (ok) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.log(`  ✗ ${name}${detail === undefined ? "" : ` — ${JSON.stringify(detail)}`}`)
  }
}
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const until = async (ok: () => boolean, ms = 4000) => {
  for (let waited = 0; waited < ms && !ok(); waited += 20) await sleep(20)
  return ok()
}

const EVENTS = "io.modelcontextprotocol/events"
const SUB = "io.modelcontextprotocol/subscriptionId"
const KEY = "k".repeat(64)
const DIR = "/proj/a"
const OTHER = "/proj/b"

// --- Fake OpenCode server: feed, redaction, session lookup and message list -------------------------------------
const feeds = new Set<ReadableStreamDefaultController<Uint8Array>>()
const sessions = new Map<string, string>()
const messages = new Map<string, unknown[]>()
const hanging = new Set<string>()
const lookups: string[] = []
const messageQueries: string[] = []
const openCode = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  idleTimeout: 0,
  async fetch(request) {
    const url = new URL(request.url)
    if (url.pathname === "/api/event") {
      let own!: ReadableStreamDefaultController<Uint8Array>
      return new Response(new ReadableStream<Uint8Array>({ start: (c) => void feeds.add((own = c)), cancel: () => void feeds.delete(own) }), { headers: { "content-type": "text/event-stream" } })
    }
    if (url.pathname === "/api/rpc/apex/redact") {
      const { input } = (await request.json()) as { input: { events: Array<{ id: string; data: unknown }> } }
      return Response.json({ output: { events: input.events.map((item) => ({ id: item.id, data: item.data, truncated: false })) } })
    }
    const list = /^\/api\/session\/([^/]+)\/message$/.exec(url.pathname)
    if (list) {
      messageQueries.push(list[1]!)
      return messages.has(list[1]!) ? Response.json({ data: messages.get(list[1]!) }) : new Response("{}", { status: 500 })
    }
    const session = /^\/api\/session\/([^/]+)$/.exec(url.pathname)
    if (session) {
      lookups.push(session[1]!)
      if (hanging.has(session[1]!)) {
        await sleep(1500)
        return new Response("{}", { status: 500 })
      }
      const directory = sessions.get(session[1]!)
      return directory ? Response.json({ data: { location: { directory } } }) : new Response("{}", { status: 404 })
    }
    return new Response("not found", { status: 404 })
  },
})
const base = `http://127.0.0.1:${openCode.port}`
const emit = (event: unknown) => {
  for (const controller of feeds) controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`))
}

const home = mkdtempSync(join(tmpdir(), "apex-replay-"))
const freshStore = (name: string) => {
  const store = new CallbackStore(join(home, name))
  store.load()
  return store
}
const receive = (store: any, record: any, text: string) =>
  store.accept(record, { method: "POST", headers: {}, query: new URLSearchParams(), body: Buffer.from(text) })

/** A daemon with one bridge; `restart` drops it (and every connection) and makes another on the same store and port. */
function daemonOf(store: any) {
  const make = () => createBridge({ version: "test", key: KEY, callbacks: store, headersFor: () => ({}), graceMs: 200, heartbeatMs: 100 })
  let bridge = make()
  let http = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 0, fetch: (request) => bridge.fetch(request) })
  const port = http.port
  return {
    port,
    restart: async () => {
      await bridge.close()
      await http.stop(true)
      bridge = make()
      http = Bun.serve({ hostname: "127.0.0.1", port, idleTimeout: 0, fetch: (request) => bridge.fetch(request) })
    },
    stop: async () => {
      await bridge.close()
      await http.stop(true)
    },
  }
}

async function connect(port: number | undefined, directory = DIR) {
  const { path, secret } = bridgeEntryParts(KEY, { directory, server: base, sources: "opencode,external" })
  const client = new Client({ name: "test", version: "1" }, { capabilities: { extensions: { [EVENTS]: {} } }, versionNegotiation: { mode: { pin: "2026-07-28" } } } as never)
  const notes: Array<{ method: string; params: Record<string, any> }> = []
  client.fallbackNotificationHandler = async (note) => void notes.push(note as never)
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}${path}`), { requestInit: { headers: { authorization: `Bearer ${secret}` } } }))
  const known = new Set<unknown>()
  const open = async (name: string, args: Record<string, unknown>, cursor?: string) => {
    const controller = new AbortController()
    void client.request({ method: "events/stream", params: { name, arguments: args, cursor: cursor ?? null } } as never, z.any() as never, { signal: controller.signal, timeout: 1e9 } as never).catch(() => undefined)
    const fresh = () => notes.find((note) => note.method === "notifications/events/active" && !known.has(note.params._meta[SUB]))
    await until(() => fresh() !== undefined)
    const active = fresh()!
    const id = active.params._meta[SUB]
    known.add(id)
    const mine = () => notes.filter((note) => note.params?._meta?.[SUB] === id)
    const events = () => mine().filter((note) => note.method === "notifications/events/event").map((note) => note.params)
    return { active: active.params, events, ids: () => events().map((e) => e.data.messageID as string), cursor: () => mine().at(-1)!.params.cursor as string, close: () => controller.abort() }
  }
  return { open, close: () => client.close().catch(() => undefined) }
}

const turn = (type: string, sessionID: string, data: Record<string, unknown> = {}) => ({ type, data: { sessionID, ...data } })
const located = (type: string, data: Record<string, unknown>, directory = DIR) => ({ type, data, location: { directory } })

async function restartOrder() {
  console.log("\n1. Callbacks after a daemon restart, whatever stream opens first (P1, P7)")
  const store = freshStore("one")
  const daemon = daemonOf(store)
  const first = store.create({ directory: DIR, name: "builds", verify: "none" }, () => "")
  const second = store.create({ directory: DIR, name: "deploys", verify: "none" }, () => "")
  const pendingIDs = () => store.messages(DIR, { limit: 100 }).map((m: any) => m.messageID)
  let client = await connect(daemon.port)
  const feed = await client.open("opencode.event", { type: "custom.tick" })
  const all = await client.open("callback.received", {})
  const named = await client.open("callback.received", { callback: "deploys" })
  receive(store, first, "0")
  receive(store, second, "1")
  check("live: the unfiltered stream gets both", await until(() => all.ids().length === 2), all.ids())
  check("a filter by the callback's NAME matches, and the event carries it", (await until(() => named.ids().length === 1)) && named.events()[0]?.data.name === "deploys", named.events())
  check("an event's id is the message's own (OpenCode skips a repeated one)", all.events()[0]?.eventId === all.events()[0]?.data.messageID, all.events()[0])
  await until(() => all.cursor().endsWith(".c2"))
  const cursors = { feed: feed.cursor(), all: all.cursor(), named: named.cursor() }
  await client.close()
  await daemon.restart()
  receive(store, first, "2") // while OpenCode is still reconnecting
  receive(store, second, "3")
  client = await connect(daemon.port)
  await client.open("opencode.event", { type: "custom.tick" }, cursors.feed)
  await sleep(150)
  receive(store, second, "4") // another stream is open, the callback ones are not back yet
  const allAgain = await client.open("callback.received", {}, cursors.all)
  await sleep(150)
  const namedAgain = await client.open("callback.received", { callback: "deploys" }, cursors.named)
  receive(store, first, "5")
  const ids = pendingIDs()
  check("nothing lost, in order, nothing repeated", (await until(() => allAgain.ids().length === 4)) && allAgain.ids().join() === ids.slice(2).join(), { got: allAgain.ids(), want: ids.slice(2) })
  check("the second callback stream, opened later, gets its own too", (await until(() => namedAgain.ids().length === 2)) && namedAgain.ids().join() === [ids[3], ids[4]].join(), namedAgain.ids())
  check("the stream does not claim a gap it does not have", allAgain.active.truncated === undefined && allAgain.events().every((e) => e.data.truncated === undefined))
  const legacy = await client.open("callback.received", {}, "oldrun.12")
  check("a cursor from before 2.4.42 (no callback counter): every unread one", (await until(() => legacy.ids().length === 6)) && legacy.ids().join() === ids.join(), legacy.ids())
  store.ack(DIR, ids.slice(0, 5))
  const fresh = await client.open("callback.received", {})
  check("a new stream gets only what is unread", (await until(() => fresh.ids().length === 1)) && fresh.ids()[0] === ids[5], fresh.ids())
  const ahead = await client.open("callback.received", {}, "x.1.c999")
  check("a cursor ahead of the store (it was reset): what is unread, not silence", (await until(() => ahead.ids().length === 1)) && ahead.ids()[0] === ids[5], ahead.ids())
  await client.close()

  console.log("\n2. A burst of callbacks is paced, never cut (P2)")
  await daemon.restart()
  const many = store.create({ directory: OTHER, name: "many", verify: "none" }, () => "")
  for (let i = 0; i < 13; i++) receive(store, many, String(i))
  client = await connect(daemon.port, OTHER)
  const burst = await client.open("callback.received", {})
  await sleep(300)
  check("ten at once", burst.ids().length === 10, burst.ids().length)
  receive(store, many, "live")
  check("the rest, and one that came meanwhile, about one per second and in order", (await until(() => burst.ids().length === 14, 7000)) && burst.ids().join() === store.messages(OTHER, { limit: 100 }).map((m: any) => m.messageID).join(), burst.ids().length)
  check("no `dropped`", burst.events().every((e) => e.data.dropped === undefined))
  await client.close()
  await daemon.stop()
}

async function overflow() {
  console.log("\n3. More pending than the queue of a stream")
  const total = CALLBACK_QUEUE_CAP * 2 + 5
  const all = Array.from({ length: total }, (_, i) => ({ seq: i + 1, callback: "cb", messageID: `m${i + 1}`, method: "POST", size: 1, receivedAt: 1 }))
  const got: string[] = []
  let clock = 0
  const events = createEvents({
    directory: DIR,
    heartbeatMs: 0,
    now: () => (clock += 1000),
    redact: async () => ({ events: [] }),
    openCallbacks: (after: number) => ({ after, items: all.filter((item) => item.seq > after) }),
    send: (message: any) => message.method === "notifications/events/event" && got.push(message.params.eventId),
  })
  events.handle({ id: 1, method: "events/stream", params: { name: "callback.received", arguments: {}, cursor: null } })
  check(`${total} pending: all, once, in order`, got.length === total && got.every((id, i) => id === `m${i + 1}`), got.length)
  events.close()
}

async function stdioFallback() {
  console.log("\n4. The stdio fallback: the same, through the daemon's SSE route")
  const store = freshStore("stdio")
  const record = store.create({ directory: DIR, name: "builds", verify: "none" }, () => "")
  for (let i = 0; i < 3; i++) receive(store, record, String(i))
  const http = createServer((request, response) => openStream(request, response, store, DIR, new URL(request.url!, "http://x").searchParams.get("after")))
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve))
  const port = (http.address() as AddressInfo).port
  const got = new Map<unknown, string[]>()
  let events: any
  const feed = createCallbackFeed({
    target: (after: number | null) => ({ url: `http://127.0.0.1:${port}/?${after === null ? "" : `after=${after}`}`, headers: {} }),
    onCallback: (data: any) => events.ingestCallback(data),
    onHead: (seq: number) => events.callbacksHead(seq),
    log: () => undefined,
  })
  events = createEvents({
    directory: DIR,
    heartbeatMs: 0,
    redact: async () => ({ events: [] }),
    openCallbacks: (after: number) => ({ after: feed.rewind(after), items: [] }),
    send: (message: any) => {
      if (message.method !== "notifications/events/event") return
      const id = message.params._meta[SUB]
      got.set(id, [...(got.get(id) ?? []), message.params.eventId])
    },
  })
  const open = (id: number, cursor: string | null) => events.handle({ id, method: "events/stream", params: { name: "callback.received", arguments: {}, cursor } })
  const abort = new AbortController()
  const ids = () => store.messages(DIR, { limit: 100 }).map((m: any) => m.messageID)
  void feed.start(abort.signal) // another kind of stream opened the connections: nobody takes these three
  await sleep(200)
  open(1, "old.1.c1")
  check("a callback stream that opens later gets what it had not seen", (await until(() => got.get(1)?.length === 2)) && got.get(1)!.join() === ids().slice(1).join(), got.get(1))
  open(2, null)
  check("another one, new: every unread callback", (await until(() => got.get(2)?.length === 3)) && got.get(2)!.join() === ids().join(), got.get(2))
  receive(store, record, "live")
  check("a live one reaches both, and the first got nothing twice", (await until(() => got.get(1)?.length === 3 && got.get(2)?.length === 4)) && new Set(got.get(1)).size === 3, [...got])
  open(3, "old.1.c500")
  check("a cursor ahead of the store: what is unread", (await until(() => got.get(3)?.length === 4)) && got.get(3)!.join() === ids().join(), got.get(3))
  abort.abort()
  events.close()
  http.closeAllConnections()
  http.close()
}

async function loopGuard() {
  console.log("\n5. The loop guard when the daemon comes back in the middle of a turn (P4)")
  const daemon = daemonOf(freshStore("turns"))
  const client = await connect(daemon.port)
  const ends = await client.open("opencode.event", { type: "session.execution.succeeded" })
  await until(() => feeds.size === 1)
  for (const id of ["aut", "meta", "human", "unknown"]) sessions.set(id, DIR)
  messages.set("aut", [{ type: "idle", id: "i" }, { type: "assistant", id: "a" }, { type: "user", id: "msg_aut_x_1" }, { type: "user", id: "msg_0" }])
  messages.set("meta", [{ type: "assistant", id: "a" }, { type: "user", id: "msg_1", metadata: { automation: { id: "aut_1" } } }])
  messages.set("human", [{ type: "assistant", id: "a" }, { type: "user", id: "msg_2" }, { type: "user", id: "msg_aut_x_0" }])
  for (const id of ["aut", "meta", "human", "unknown"]) emit(turn("session.execution.succeeded", id))
  const seen = () => ends.events().map((e) => e.data.data.sessionID).sort().join()
  await until(() => ends.events().length >= 2)
  await sleep(300)
  check("the end of a turn an automation started before the restart does not fire it; a person's does, and so does one OpenCode cannot tell", seen() === "human,unknown", seen())
  emit(located("session.inbox.enqueued", { sessionID: "human", item: { type: "user", id: "msg_3" } }))
  emit(turn("session.execution.succeeded", "human"))
  await until(() => ends.events().length === 3)
  check("OpenCode is asked once per session, and not at all for a turn seen from its start", messageQueries.filter((id) => id === "human").length === 1 && ends.events().length === 3, messageQueries)
  await client.close()
  await daemon.stop()
  const failing = await lookupTurnVia({ baseUrl: base, sessionID: "nope", headers: {} }).then(() => "ok", () => "threw")
  check("a failed query throws (the caller delivers the event)", failing === "threw")
}

async function slowSession() {
  console.log("\n6. A session that does not answer holds only its own events (P5)")
  const daemon = daemonOf(freshStore("slow"))
  const a = await connect(daemon.port)
  const b = await connect(daemon.port, OTHER)
  const mine = await a.open("opencode.event", { type: "session.execution.succeeded" })
  const theirs = await b.open("opencode.event", { type: "custom.tick" })
  const ends = await b.open("opencode.event", { type: "session.execution.succeeded" })
  await until(() => feeds.size === 1)
  hanging.add("stuck")
  sessions.set("fine", OTHER)
  sessions.set("later", DIR)
  const at = Date.now()
  for (let i = 0; i < 5; i++) emit(turn("session.execution.succeeded", "stuck"))
  emit(located("custom.tick", { n: 1 }, OTHER))
  emit(turn("session.execution.succeeded", "fine"))
  await until(() => theirs.events().length === 1 && ends.events().length === 1, 5000)
  check("another project's events pass at once", theirs.events().length === 1 && ends.events().length === 1 && Date.now() - at < 1000, Date.now() - at)
  await sleep(1700)
  check("its five events share one query", lookups.filter((id) => id === "stuck").length === 1, lookups.filter((id) => id === "stuck").length)
  hanging.clear()
  sessions.set("stuck", DIR)
  emit(turn("session.execution.succeeded", "stuck"))
  check("once OpenCode answers, that session's events arrive again", await until(() => mine.events().length === 1), mine.events())
  await a.close()
  await b.close()
  await daemon.stop()
}

async function truncatedPerStream() {
  console.log("\n7. `truncated` reaches every stream that may have missed something (P6)")
  const out: any[] = []
  const events = createEvents({
    directory: DIR,
    epoch: "E",
    heartbeatMs: 0,
    redact: async (items: any[]) => ({ events: items.map((item) => ({ id: item.id, data: item.data, truncated: false })) }),
    send: (message: any) => out.push(message),
  })
  const open = (id: number, args: object, cursor: string | null = null) => events.handle({ id, method: "events/stream", params: { name: "opencode.event", arguments: args, cursor } })
  const of = (id: number) => out.filter((m) => m.method === "notifications/events/event" && m.params._meta[SUB] === id).map((m) => m.params.data)
  const say = async (type: string) => {
    events.ingestOpenCode(located(type, {}))
    await sleep(5)
  }
  open(1, { type: "build.done" })
  open(2, { type: "test.done" })
  events.markGap()
  await say("file.edited")
  await say("build.done")
  await say("build.done")
  await say("test.done")
  check("an event nobody wanted does not use up the mark", of(1)[0]?.truncated === true, of(1))
  check("only the first after the gap carries it", of(1)[1]?.truncated === undefined)
  check("and the other stream gets its own", of(2)[0]?.truncated === true, of(2))
  open(3, { type: "build.done" }, "OTHER-RUN.5")
  open(4, { type: "build.done" })
  await say("build.done")
  check("a stream resumed from another run (a daemon restart): its next event says it", of(3)[0]?.truncated === true, of(3))
  check("a new stream missed nothing", of(4)[0]?.truncated === undefined && of(4).length === 1, of(4))
  events.close()
}

for (const section of [restartOrder, overflow, stdioFallback, loopGuard, slowSession, truncatedPerStream]) {
  try {
    await section()
  } catch (error) {
    check(`${section.name}: no exceptions: ${String((error as Error).stack ?? error)}`, false)
  }
}
openCode.stop(true)
rmSync(home, { recursive: true, force: true })
console.log(`\n${passed} ok, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
