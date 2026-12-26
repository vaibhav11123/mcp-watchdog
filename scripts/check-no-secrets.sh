#!/usr/bin/env bash
# Pre-tag / pre-PR secret scan for tracked public mcp-watchdog files only.
# Fail if real-looking tokens appear outside known synthetic test fixtures.
# One `git grep` pass over the tracked files in the working tree; needs only git.
#
# Exit codes: 0 clean, 1 possible secret or repo-local .cursor/mcp.json, 2 scan error.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

# Real-looking values only (docs may mention the prefixes as warnings).
PATTERN='xox[bpa]-[0-9]+-[0-9]+-[A-Za-z0-9-]+|xoxb-[0-9]+-[0-9A-Za-z-]+|AKIA[0-9A-Z]{16}|sk-live-[A-Za-z0-9]{8,}|sk-proj-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|-----BEGIN (RSA |OPENSSH )?PRIVATE KEY-----'

ALLOW_PATHS=(
  'test/unit/secretRedact.test.ts'
  'scripts/check-no-secrets.sh'
)

# Home Cursor MCP must stay outside the repo (advisory)
if [[ -f "$ROOT/.cursor/mcp.json" ]]; then
  echo "check-no-secrets: FAIL — found $ROOT/.cursor/mcp.json (do not keep user MCP secrets in the repo tree)" >&2
  exit 1
fi

# The private ops submodule is never searched: git grep does not recurse into submodules.
pathspec=(.)
for allow in "${ALLOW_PATHS[@]}"; do
  pathspec+=(":(exclude,literal)$allow")
done

# Pin the output format and regex flavour against the caller's git config.
status=0
hits="$(git -c grep.lineNumber=true -c grep.column=false -c grep.fullName=false \
  grep --no-color -n -E -e "$PATTERN" -- "${pathspec[@]}")" || status=$?

case "$status" in
  0)
    echo "check-no-secrets: FAIL — possible secrets in tracked files:" >&2
    echo "$hits" >&2
    echo "Never commit ~/.cursor/mcp.json or paste xoxb-/AKIA/sk-live-/ghp_ into README/CHANGELOG/PRs." >&2
    exit 1
    ;;
  1)
    echo "check-no-secrets: OK"
    ;;
  *)
    echo "check-no-secrets: ERROR — git grep exited $status" >&2
    exit 2
    ;;
esac
