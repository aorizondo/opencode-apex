#!/bin/sh
# Runs the standalone suites that `npm run test:suites` does not chain: test/wb-*.test.ts, test/quiet-sessions.test.ts
# and the EXTRA list below, one file at a time. Every file is a standalone script run as `bun test/<file>` (never
# `bun test`), with a 300 s timeout each. Prints one line per file and a total; exits non-zero when any file fails.
# `npm test` runs it after test:suites (scripts/test-isolated.sh), so prepublishOnly runs every suite.
# Usage: sh scripts/test-workbench.sh

cd "$(dirname "$0")/.." || exit 1

# Not run here, on purpose:
#   test/browser.test.ts  needs `bun test` and a Chromium for its CDP tests; CI installs no browser.

# Suites outside the wb-* glob that no npm script ran (cred-pages needs the 300 s timeout below).
EXTRA="test/cred-model.test.ts test/cred-pages.test.ts test/mcp-app.test.ts test/ui-presence.test.ts test/call-shortcut.test.ts test/apex-call-script.test.ts test/ui-text-scan.test.ts test/ui-text-existing.test.ts test/ui-text-tui.test.ts test/ui-text-live-plan-cred.test.ts test/ui-text-workbench.test.ts test/voice-names.test.ts"

files="$(ls test/wb-*.test.ts test/quiet-sessions.test.ts 2>/dev/null) $EXTRA"

passed=0
failed=0
for file in $files; do
  output="$(timeout 300 bun "$file" 2>&1)"
  code=$?
  last="$(printf '%s\n' "$output" | grep -v '^[[:space:]]*$' | tail -n 1)"
  if [ "$code" -eq 0 ]; then
    passed=$((passed + 1))
    printf 'PASS  %-34s %s\n' "$file" "$last"
  else
    failed=$((failed + 1))
    printf 'FAIL  %-34s exit %s: %s\n' "$file" "$code" "$last"
    printf '%s\n' "$output" | tail -n 20
  fi
done

echo "test-workbench: $passed passed, $failed failed"
[ "$failed" -eq 0 ]
