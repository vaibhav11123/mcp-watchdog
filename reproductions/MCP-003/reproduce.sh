#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"

echo "==> Running offline reliability-bench unit + 4-way guard + ddmin + model capture tests"
npm run test:unit -- test/unit/reliability-bench/

echo "==> Running equal-budget discovery bake-off (400 execs/method)"
npm run reliability-bench -- --discover --budget 400

echo "==> Running 4-way mitigation verification + 6-class real stdio matrix (TS SDK + invariant sweep)"
npm run reliability-bench -- --verify-four-way
npm run reliability-bench -- --all-classes-stdio

if command -v claude >/dev/null 2>&1 || [ -x ".tools/codex-pin/node_modules/@openai/codex/bin/codex.js" ] || [ -x ".tools/gemini-pin/node_modules/.bin/gemini" ]; then
  echo "==> Detected local client binaries; running live multi-client model-facing differential suite"
  npm run reliability-bench -- --differential
else
  echo "==> Skipping live external binary suite (install codex/claude/gemini to run --differential)"
fi
