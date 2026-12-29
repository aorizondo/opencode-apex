/**
 * The processes whose command line holds a marker (a suite's temporary folder, where its fake recorders live). A suite that starts fake
 * recorders ends them, and checks at its end that none is left: a fake that outlives its test runs for hours (2.4.44 left five behind).
 * Uses pgrep, which Linux and macOS have; without it (Windows) nothing is found.
 */
import { spawnSync } from "node:child_process"
import { readFileSync } from "node:fs"

export function processesWith(marker: string): number[] {
  const out = spawnSync("pgrep", ["-f", marker], { encoding: "utf8" })
  if (out.error || out.status !== 0) return []
  return out.stdout
    .split("\n")
    .map((line) => Number(line.trim()))
    .filter((pid) => Number.isInteger(pid) && pid > 0 && pid !== process.pid)
}

/** Ends what is left with that marker (SIGKILL, the whole group is not known here); returns how many there were. */
export function endLeftover(marker: string): number {
  const pids = processesWith(marker)
  for (const pid of pids) {
    try {
      process.kill(pid, "SIGKILL")
    } catch {
      // gone meanwhile
    }
  }
  return pids.length
}

/** A process that is running, or waiting to be reaped by its parent, is not gone; a zombie is. */
export function isAlive(pid: number): boolean {
  try {
    const state = readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1]?.[0]
    return state !== undefined && state !== "Z" && state !== "X"
  } catch {
    // no /proc (macOS): signal 0 tells
    try {
      process.kill(pid, 0)
      return true
    } catch {
      return false
    }
  }
}
