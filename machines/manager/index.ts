// The library API of the machines: remote execution environments that an OpenCode server runs its agents on.
// Unofficial: not affiliated with or supported by OpenCode.
//
//   const config = machinesConfigOf(apexConfig.machines)          // the `machines` block of apex's configuration
//   const workerPath = (await resolveWorkerSource(config.worker, options)).path
//   const manager = createManager({ config, root: configFolder, workerPath, stateDir, credential })
//   await manager.up("build1", { provider: "ssh-vm" })
//
// Nothing here writes to the console: progress goes to `logger`, and errors are MachinesError values with a `code`.

export { checkMachineName, createManager, machinesConfigOf } from "./manager"
export { resolveWorkerSource, defaultWorkerProbe } from "./worker-source"
export type { WorkerConfig, WorkerManifest, WorkerSource, WorkerSourceOptions } from "./worker-source"
export type {
  EnvironmentRow,
  Entry,
  Operation,
  ServerSettings,
  MachineInfo,
  MachineSnapshot,
  MachinesConfig,
  Manager,
  ManagerOptions,
  Phase,
  Provider,
  UpResult,
  WorkerUpdate,
  WorkerUpdateOptions,
} from "./manager"
export { MachinesError, type MachinesErrorCode } from "./errors"
export type { Action, Binding, CredentialResolver, ExecAction, ExecResult, ExecRunner, HttpAction, Steps, StepContext } from "./actions"
export { DEFAULT_STEP_TIMEOUT_MS, SAFE_VALUE, render, runCommand, runSteps } from "./actions"