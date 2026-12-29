// The library API of the machines: remote execution environments that an OpenCode server runs its agents on.
// Unofficial: not affiliated with or supported by OpenCode.
//
//   const config = loadMachinesConfig(file)
//   const manager = createManager({ config, root: path.dirname(file), workerPath })
//   await manager.up("build1", { provider: "ssh-vm" })
//
// Nothing here writes to the console: progress goes to `logger`, and errors are MachinesError values with a `code`.

export { checkMachineName, createManager, loadMachinesConfig } from "./manager"
export type {
  EnvironmentRow,
  Entry,
  Operation,
  ServerSettings,
  MachineInfo,
  MachinesConfig,
  Manager,
  ManagerOptions,
  Phase,
  Provider,
  UpResult,
} from "./manager"
export { MachinesError, type MachinesErrorCode } from "./errors"
export type { Action, Binding, ExecAction, ExecResult, ExecRunner, HttpAction, Steps, StepContext } from "./actions"
export { DEFAULT_STEP_TIMEOUT_MS, SAFE_VALUE, render, runCommand, runSteps } from "./actions"