#!/usr/bin/env bun
// Unofficial test double: not affiliated with or supported by OpenCode. The same mock hosts as host.ts, behind an HTTP API shaped like a cloud provider's: a bearer token, a create call that
// answers an id, and start, stop and delete calls on that id. It exists to exercise providers configured with `http`
// actions without calling a real service.
//
//   POST   /hosts                 { "name", "join" }   -> { "id", "dir" }
//   POST   /hosts/<id>/start      { "join"? }
//   POST   /hosts/<id>/stop
//   DELETE /hosts/<id>

import { connect, create, destroy, suspend } from "./host"

export const startMockApi = (options: { readonly port: number; readonly token: string }) =>
  Bun.serve({
    hostname: "127.0.0.1",
    port: options.port,
    async fetch(request) {
      if (request.headers.get("authorization") !== `Bearer ${options.token}`)
        return Response.json({ error: "unauthorized" }, { status: 401 })
      const { pathname } = new URL(request.url)
      const body = async () => {
        const text = await request.text()
        return (text ? JSON.parse(text) : {}) as { name?: string; join?: string }
      }
      try {
        if (request.method === "POST" && pathname === "/hosts") {
          const input = await body()
          if (!input.name) return Response.json({ error: "name is required" }, { status: 400 })
          const made = create(input.name, input.join || undefined)
          return Response.json({ id: input.name, dir: made.dir }, { status: 201 })
        }
        const match = /^\/hosts\/([a-z][a-z0-9-]{1,62})(\/start|\/stop)?$/.exec(pathname)
        if (!match) return Response.json({ error: "not found" }, { status: 404 })
        const [, id, action] = match
        if (request.method === "POST" && action === "/start") {
          await connect(id!, (await body()).join || undefined)
          return Response.json({ id, state: "running" })
        }
        if (request.method === "POST" && action === "/stop") {
          await suspend(id!)
          return Response.json({ id, state: "stopped" })
        }
        if (request.method === "DELETE" && action === undefined) {
          await destroy(id!)
          return new Response(null, { status: 204 })
        }
        return Response.json({ error: "not found" }, { status: 404 })
      } catch (cause) {
        return Response.json({ error: cause instanceof Error ? cause.message : String(cause) }, { status: 500 })
      }
    },
  })

if (import.meta.main) {
  const port = Number(process.env.APEX_MOCK_PORT ?? 47612)
  const token = process.env.APEX_MOCK_TOKEN
  if (!token) {
    process.stderr.write("REE_MOCK_TOKEN is required\n")
    process.exit(1)
  }
  startMockApi({ port, token })
  process.stderr.write(`mock provider API on http://127.0.0.1:${port}\n`)
}
