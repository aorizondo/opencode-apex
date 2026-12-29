/**
 * What the app makes for a call (gui/call-relay-policy.ts): reading and prompting sessions, never answering a permission or a form, never
 * deleting, nothing outside the session API, and the helper's own decider only touches its one session. Run: bun test/call-relay-policy.test.ts
 */
import { helperAllowed, relayAllowed } from "../gui/call-relay-policy"

let passed = 0
let failed = 0
const check = (name: string, ok: boolean, detail?: unknown) => {
  if (ok) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    console.log(`  ✗ ${name}`, detail ?? "")
  }
}

console.log("for the butler of another server")
for (const [m, p] of [["GET", "/api/session?limit=100&search=x"], ["GET", "/api/session/ses_1"], ["GET", "/api/session/ses_1/message?limit=30"], ["GET", "/api/session/ses_1/permission"], ["GET", "/api/permission/request"], ["GET", "/api/form"], ["GET", "/api/session/active"], ["POST", "/api/session/ses_1/prompt"], ["POST", "/api/session/ses_1/interrupt"], ["POST", "/api/session/ses_1/model"], ["POST", "/api/session/ses_1/agent"]] as const) check(`${m} ${p} is allowed`, relayAllowed(m, p))
for (const [m, p] of [
  ["POST", "/api/session/ses_1/permission/p1/reply"],
  ["POST", "/api/session/ses_1/form/f1/reply"],
  // A session is made with the permissions its request says: never for another server.
  ["POST", "/api/session"],
  ["DELETE", "/api/session/ses_1"],
  ["PATCH", "/api/session/ses_1"],
  ["POST", "/api/experimental/automation"],
  ["GET", "/api/experimental/automation"],
  ["POST", "/api/rpc/apex-ui/cred.claim"],
  ["GET", "/api/session/../../etc/passwd"],
  ["GET", "/api/session?location[directory]=/etc"],
  ["POST", "/api/session/ses_1/prompt/extra"],
  ["GET", "/api/sessionx"],
  ["GET", "/api/session/a b/message"],
  ["PUT", "/api/session"],
] as const) check(`${m} ${p} is refused`, !relayAllowed(m, p))

console.log("for the helper's own decider")
check("its session's prompt, messages and permissions list", helperAllowed("POST", "/api/session/ses_1/prompt", "ses_1") && helperAllowed("GET", "/api/session/ses_1/message?limit=40", "ses_1") && helperAllowed("GET", "/api/session/ses_1/permission", "ses_1"))
check("not another session, not the list, not an interrupt", !helperAllowed("POST", "/api/session/ses_2/prompt", "ses_1") && !helperAllowed("GET", "/api/session", "ses_1") && !helperAllowed("POST", "/api/session/ses_1/interrupt", "ses_1"))

console.log(`\n${passed} ✓ · ${failed} ✗`)
process.exit(failed === 0 ? 0 : 1)
