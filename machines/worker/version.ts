// This worker's own release.

// Set by `bun build --define APEX_MACHINE_BUILD_VERSION='"x.y.z"'` (scripts/build-machine-worker.mjs takes the same
// variable from the environment) for a build that must report another version, such as the newer worker an update test
// serves. Left undefined everywhere else.
declare const APEX_MACHINE_BUILD_VERSION: string | undefined

/**
 * Reported to the home in the hello and compared there with the `opencode-worker` version the home recommends: a worker at or above it is up to date for a plain `opencode machine update`, so the home only asks
 * this worker to update when someone names a version with `--to`. Raise it with every release the update source
 * serves. 0.2.2 is this worker's first release under the apex name, one step above ree's 0.2.1, so ree hosts that run
 * with --auto-update move to this worker.
 */
export const WORKER_VERSION: string =
  typeof APEX_MACHINE_BUILD_VERSION === "string" ? APEX_MACHINE_BUILD_VERSION : "0.2.2"
