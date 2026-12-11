/**
 * Herramientas NATIVAS de OpenCode 2.4.5 (las que registra el propio host, no apex, ni MCP, ni plugins).
 * Lista de `ctx.tool.list()` en una instancia aislada, sin plugins de terceros. Se usa para el modo
 * `zen-safe` (core/hidden-agent.ts): cada una queda como `ask` y el hook decide. Si OpenCode cambia la
 * lista, `drift` lo avisa en el log (core/hidden-agent.ts, syncHiddenAgent).
 */
export const NATIVE_TOOLS: readonly string[] = [
  "patch",
  "edit",
  "glob",
  "grep",
  "generate_image",
  "generate_video",
  "opencode_session_rename",
  "opencode_session_move",
  "opencode_worktree_create",
  "opencode_worktree_list",
  "opencode_worktree_remove",
  "opencode_models",
  "opencode_list_mcp_events",
  "opencode_list_mcp_resources",
  "opencode_read_mcp_resource",
  "question",
  "read",
  "automation_create",
  "automation_list",
  "automation_pause",
  "automation_resume",
  "automation_delete",
  "shell",
  "skill",
  "subagent",
  "webfetch",
  "websearch",
  "write",
]

/** Reglas `ask` para cada herramienta nativa: el hook de core/hidden-agent.ts decide cada una. */
export function nativeAsks(): { action: string; resource: string; effect: "ask" }[] {
  return NATIVE_TOOLS.map((action) => ({ action, resource: "*", effect: "ask" as const }))
}

/** Herramientas nativas que OpenCode listó y que la constante ya no tiene (o al revés). */
export function nativeDrift(listed: readonly string[]): { missingFromOpenCode: string[]; unknownToApex: string[] } {
  const known = new Set(NATIVE_TOOLS)
  const seen = new Set(listed)
  return {
    missingFromOpenCode: NATIVE_TOOLS.filter((name) => !seen.has(name)),
    // Solo las que no son de apex ni de MCP: un nombre nuevo sin prefijo conocido puede ser nativo.
    unknownToApex: listed.filter((name) => !known.has(name) && !name.startsWith("apex_") && !name.includes("_mcp_") && !name.includes("-")),
  }
}
