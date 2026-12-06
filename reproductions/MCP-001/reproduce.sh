#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"
npm run test:unit -- test/unit/reliability-bench/catalogRace.test.ts
npm run reliability-bench -- --host stale-host
echo "Wrote reproductions/MCP-001/last-run.json"
