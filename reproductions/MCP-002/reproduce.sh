#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"
npm run test:unit -- test/unit/reliability-bench/
npm run reliability-bench -- --card EXP-CAT-02-stale-overwrite
echo "Wrote reports/raw/gold-*.json and reproductions/MCP-001/last-run*.json"
echo "Card: reproductions/MCP-002/experiment-card.yaml"
