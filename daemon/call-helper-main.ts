/** Entry of the call helper bundle (`dist/call-helper.mjs`): stdin and stdout of the process. See daemon/call-helper.ts. */
import { dirname, join } from "node:path"
import { helperLock, linesOf, runHelper } from "./call-helper.js"

// Told to go, or nobody reads any more: the same as a closed input, so the microphone and the echo cancellation are let go properly.
const leave = (): void => void process.stdin.destroy()
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(signal, leave)
process.stdout.on("error", leave)

const code = await runHelper({ input: linesOf(process.stdin), write: (text) => void process.stdout.write(text) }, { lock: () => helperLock(join(dirname(process.argv[1] ?? "."), "call-helper.lock")) })
// The audio programs are children: leave no wait on them.
process.exit(code)
