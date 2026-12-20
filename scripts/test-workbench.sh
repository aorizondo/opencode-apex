#!/bin/sh
# Runs the workbench tests: test/wb-*.test.ts and test/quiet-sessions.test.ts, one file at a time.
# Every file is a standalone script run as `bun test/<file>` (never `bun test`), with a 300 s timeout each.
# Prints one line per file and a total; exits non-zero when any file fails.
# Usage: sh scripts/test-workbench.sh

cd "$(dirname "$0")/.." || exit 1

files="$(ls test/wb-*.test.ts test/quiet-sessions.test.ts 2>/dev/null)"
if [ -z "$files" ]; then
  echo "test-workbench: no workbench test files found"
  exit 0
fi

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
