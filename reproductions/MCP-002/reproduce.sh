#!/usr/bin/env bash
# One-command reproduction for MCP-002 (thread-scoped status catalog only).
# Zero spend: Codex app-server runs with an isolated CODEX_HOME and no model auth.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"

# Fixture controls (offline): barrier aggregator, shared-truth oracle, gold hosts.
npx vitest run test/unit/reliability-bench/
npm run reliability-bench -- --card EXP-CAT-02-stale-overwrite

# Live Codex pins, 3 fresh-process seeds each.
for spec in "codex-pin-hist:0.153.4" "codex-pin:0.174.0"; do
  dir="${spec%%:*}"
  ver="${spec##*:}"
  bin=".tools/$dir/node_modules/@openai/codex/bin/codex.js"
  if [ ! -f "$bin" ]; then
    npm install --no-save --prefix ".tools/$dir" "@openai/codex@$ver"
  fi
  CODEX_BIN="$ROOT/$bin" npm run reliability-bench -- --live-codex EXP-CAT-02-stale-overwrite
done

npm run reliability-bench -- --live-codex-pin-compare
echo "Per-seed traces: reports/raw/live-codex-cat02-<version>.json"
echo "Summary: reproductions/MCP-002/pin-compare.json"
