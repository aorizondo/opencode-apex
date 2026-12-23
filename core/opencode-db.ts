/**
 * Where OpenCode's database is (the one rule, shared by the usage store and the env mirror).
 *
 * `usage.dbPath`: `auto` is `${XDG_DATA_HOME:-~/.local/share}/opencode/opencode.db`, a path may start with `~`. The daemon's
 * own `APEX_USAGE_DB` variable wins over the config (daemon/usage.ts serverDbPath), and so it does here.
 */
import { homedir } from "node:os"
import { join } from "node:path"

export function resolveOpencodeDb(dbPath: string, env: NodeJS.ProcessEnv = process.env, home = homedir()): string {
  if (dbPath === "~") return home
  if (dbPath.startsWith("~/")) return join(home, dbPath.slice(2))
  if (dbPath !== "auto") return dbPath
  const data = env.XDG_DATA_HOME && env.XDG_DATA_HOME.length > 0 ? env.XDG_DATA_HOME : join(home, ".local", "share")
  return join(data, "opencode", "opencode.db")
}

/** The database the plugin opens: `APEX_USAGE_DB`, else the configured `usage.dbPath`, resolved. */
export function opencodeDbPath(configured: string | undefined, env: NodeJS.ProcessEnv = process.env, home = homedir()): string {
  const fromEnv = env.APEX_USAGE_DB
  if (typeof fromEnv === "string" && fromEnv.length > 0) return fromEnv
  return resolveOpencodeDb(configured ?? "auto", env, home)
}
