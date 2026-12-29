// The argument list and environment of the restarted worker, built by the hand-over (main.ts). Kept apart from main.ts so
// a test can check what the new process is given without running a worker. The update source, its token and the other
// settings the new worker reads go through the environment, never the command line. Unofficial: not affiliated with or
// supported by OpenCode.

import { commandEnvironment, isWorkerSetting } from "./settings"

export interface HandOverOptions {
  readonly idleSeconds?: number
  readonly updateSource?: string
  readonly updateToken?: string
  /** Other settings for the new worker, under their APEX_MACHINE_ names. Names that are not worker settings are ignored. */
  readonly settings?: Readonly<Record<string, string>>
  readonly refuseUpdates: boolean
  readonly autoUpdate: boolean
  readonly updateQuietSeconds: number
}

export const handOverCommand = (script: string, dir: string, options: HandOverOptions) => {
  // `run`, never `up <join>`: the join secret is spent, and the state already holds this machine's key.
  const args = [
    script,
    "run",
    "--state",
    dir,
    ...(options.idleSeconds === undefined ? [] : ["--idle-exit", String(options.idleSeconds)]),
    ...(options.refuseUpdates ? ["--refuse-updates"] : []),
    ...(options.autoUpdate ? ["--auto-update"] : []),
    "--update-quiet",
    String(options.updateQuietSeconds),
  ]
  // This process's environment has no worker settings (main.ts removed them), so only the values given here reach the new one.
  const settings = Object.fromEntries(Object.entries(options.settings ?? {}).filter(([name]) => isWorkerSetting(name)))
  const env: NodeJS.ProcessEnv = {
    ...commandEnvironment(),
    ...settings,
    ...(options.updateSource === undefined ? {} : { APEX_MACHINE_UPDATE_URL: options.updateSource }),
    ...(options.updateToken === undefined ? {} : { APEX_MACHINE_UPDATE_TOKEN: options.updateToken }),
  }
  return { args, env }
}
