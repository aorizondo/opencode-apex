// The errors of the machines library. `code` is stable: callers branch on it, and the message holds no secret values.

export type MachinesErrorCode =
  | "config"
  | "state"
  | "state-locked"
  | "busy"
  | "invalid-name"
  | "no-provider"
  | "unknown-provider"
  | "provider-mismatch"
  | "not-found"
  | "password"
  | "step-failed"
  | "server"
  | "offline-timeout"
  | "incompatible"
  | "worker"
  | "invalid-version"
  | "refused"
  | "offline"

export class MachinesError extends Error {
  constructor(
    readonly code: MachinesErrorCode,
    message: string,
    /** The 1-based number of the step that failed, for `step-failed`. */
    readonly step?: number,
  ) {
    super(message)
    this.name = "MachinesError"
  }
}