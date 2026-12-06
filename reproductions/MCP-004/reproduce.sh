#!/usr/bin/env bash
# One-command reproduction for MCP-004 (status catalog and next model turn).
# Zero spend: isolated CODEX_HOME per seed, no model auth. The gated arms point
# Codex's model provider at a loopback socket, so they make no outbound calls.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"

# Fixture and grading controls (offline).
npx vitest run test/unit/reliability-bench/

bin=".tools/codex-pin/node_modules/@openai/codex/bin/codex.js"
if [ ! -f "$bin" ]; then
  npm install --no-save --prefix ".tools/codex-pin" "@openai/codex@0.174.0"
fi
export CODEX_BIN="$ROOT/$bin"

run() { npm run reliability-bench -- --live-codex-cat04 --codex-flag on "$@"; }

# Trigger: prewarm connect fails while the prewarm-owned tools/list is held.
run --prewarm fail_during_list2 --seeds "${SEEDS:-5}"
# Minimized: same, with no second registration (gamma only).
run --prewarm fail_during_list2 --no-delta --seeds "${SEEDS:-5}"
# Controls: prewarm never fails / fails only after status converged.
run --prewarm hold --seeds "${SEEDS:-5}"
run --prewarm fail_after_converge --seeds "${SEEDS:-5}"
# Next model turn (loopback capture): trigger vs control.
run --prewarm fail_during_list2 --model-turn --seeds "${SEEDS:-5}"
run --prewarm fail_after_converge --model-turn --seeds "${SEEDS:-5}"

echo "Per-seed traces: reports/raw/live-codex-cat04/0.174.0-flag-on-prewarm-*.json"
echo "Optional: RUST_LOG=debug RELIABILITY_BENCH_STDERR_DIR=/tmp/cat04 to keep full Codex stderr per seed"
