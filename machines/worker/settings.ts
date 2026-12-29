// The worker's own settings: APEX_MACHINE_* and their older REE_* names. main.ts reads them once, at start, and removes
// them from its environment. Every command the worker starts, and the restarted worker, is given the environment this
// module builds, so none of them can read those settings. Unofficial: not affiliated with or supported by OpenCode.

/** Whether an environment variable name is one of the worker's own settings. */
export const isWorkerSetting = (name: string) => /^(APEX_MACHINE_|REE_)/.test(name)

/** This process's environment without the worker's own settings: the base of every environment the worker builds. */
export const commandEnvironment = (): NodeJS.ProcessEnv =>
  Object.fromEntries(Object.entries(process.env).filter(([name]) => !isWorkerSetting(name)))
