#!/bin/sh
# Runs every suite (npm run test:suites, then scripts/test-workbench.sh) with apex's state, data, config and temp dirs in
# a throwaway folder. Without this, a test run on a machine with a live apex used the real dirs: a test could start a
# daemon in the live state dir (replacing the running one) and write registry, grants or tunnel files there.
# Exits non-zero when any suite fails; both chains always run, so one run reports every failure.
root=$(mktemp -d "${TMPDIR:-/tmp}/apex-test-XXXXXX") || exit 1
mkdir -p "$root/state" "$root/data" "$root/config" "$root/tmp"

XDG_STATE_HOME="$root/state" XDG_DATA_HOME="$root/data" XDG_CONFIG_HOME="$root/config" TMPDIR="$root/tmp" \
  npm run test:suites
suites=$?

XDG_STATE_HOME="$root/state" XDG_DATA_HOME="$root/data" XDG_CONFIG_HOME="$root/config" TMPDIR="$root/tmp" \
  sh scripts/test-workbench.sh
workbench=$?

code=0
if [ "$suites" -ne 0 ] || [ "$workbench" -ne 0 ]; then code=1; fi

# Daemons a suite left running from this root (their cwd is the isolated state dir): stop them.
if [ -d /proc ] && command -v pgrep >/dev/null 2>&1; then
  for pid in $(pgrep -f 'daemon/main.ts' 2>/dev/null); do
    case "$(readlink "/proc/$pid/cwd" 2>/dev/null)" in
      "$root"/*) kill "$pid" 2>/dev/null ;;
    esac
  done
fi

# Whatever a suite left with this root in its command line (fake recorders, helpers): ended before the folder goes; a leftover fails the run.
if [ -d /proc ] && command -v pgrep >/dev/null 2>&1; then
  pgrep -f "$root" >/dev/null 2>&1 && sleep 1
  for pid in $(pgrep -f "$root" 2>/dev/null); do kill -KILL "$pid" 2>/dev/null; done
  if pgrep -f "$root" >/dev/null 2>&1; then echo "test-isolated: processes left from $root" >&2; code=1; fi
fi

rm -rf "$root"
exit "$code"
