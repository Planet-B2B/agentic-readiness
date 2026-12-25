#!/usr/bin/env bash
# Stops the session before work starts when a prerequisite is missing.
set -uo pipefail
fail() {
  local reason="$1"
  echo "preflight: ${reason}" >&2
  exit 2
}
command -v node >/dev/null || fail "node is not installed"
command -v gh >/dev/null || fail "gh is not installed"
[[ -d node_modules ]] || fail "dependencies are not installed; run npm ci"
[[ "$(git rev-parse --is-shallow-repository)" = "false" ]] || fail "clone is shallow"
