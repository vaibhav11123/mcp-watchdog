# EXP-CAT-02 adoption packet (draft — local)

**Do not post upstream / open PR unless Vaibhav asks.**

## Claim (exact wording)

Under Magma FS-barrier Scenario B (hold initial `tools/list` → register `gamma` + emit `notifications/tools/list_changed` → release held `[alpha, beta]`):

1. **Codex `0.153.4` (historical):** fails on BOTH `mcpServerStatus/list` (`['alpha', 'beta']`) AND actual model-facing `POST /v1/responses` Turn 1 & Turn 2 `body.tools` (`['alpha', 'beta']` — `gamma` absent).
2. **Codex `0.174.0` WITH `--enable mcp_tool_list_changed`:** refreshes cleanly on both surfaces (`['alpha', 'beta', 'gamma']` — **PASS**).
3. **Codex `0.174.0` DEFAULT (no flag):** still fails on both surfaces (`['alpha', 'beta']`) because `mcp_tool_list_changed` remains off by default (documented further with cross-client results in `reproductions/MCP-003/`).
4. **Watchdog Catalog Guard (`CatalogGuardProxy`):** 4-way verified on `0.174.0` DEFAULT — Turn 2 `POST /v1/responses` exposes `['alpha', 'beta', 'gamma']` with Guard ON and reverts to `['alpha', 'beta']` when Guard is removed.

## Reproduce

```bash
npm install --prefix .tools/codex-pin-hist @openai/codex@0.153.4
npm install --prefix .tools/codex-pin @openai/codex@0.174.0

# Status-catalog compare:
CODEX_BIN="$PWD/.tools/codex-pin-hist/node_modules/@openai/codex/bin/codex.js" \
  npm run reliability-bench -- --live-codex EXP-CAT-02-stale-overwrite
CODEX_BIN="$PWD/.tools/codex-pin/node_modules/@openai/codex/bin/codex.js" \
  npm run reliability-bench -- --live-codex EXP-CAT-02-stale-overwrite

# Zero-spend model-facing capture + 4-way guard verification:
npm run reliability-bench -- --differential
```

## Evidence paths

- `reports/raw/live-codex-cat02-FAIL-0.153.4.json`
- `reports/raw/live-codex-cat02-PASS.json`
- `reports/raw/live-codex-cat02-pin-compare.json`
- `reports/raw/live-differential-model-facing.json`
- `reproductions/MCP-002/schedule.live-hist-seed1.json`
- `reproductions/MCP-003/` (current multi-client model-facing divergence & 4-way Guard pack)

## Adoption success criteria

Maintainer reproduces historical/default FAIL, reviews root cause / regression schedule, and accepts test or default-flag remediation.
