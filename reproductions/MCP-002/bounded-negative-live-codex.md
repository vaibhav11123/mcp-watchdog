# Observation surface progression — live Codex (`MCP-002`)

**Pre-M023:** Live observe unsupported → `INCONCLUSIVE` only.  
**M023–M025:** Status-catalog observe (`mcpServerStatus/list`) + Magma Reach landed.  
**Issue A vertical slice (2026-12-06):** Model-facing `ToolExposureSurface=direct` (`POST /v1/responses` via `ModelCaptureServer`) landed at zero API spend (`reports/raw/live-differential-model-facing.json`).

| Claim | Status |
| --- | --- |
| Thread-scoped status catalog under barrier Scenario B | **Measured** — `0.153.4` FAIL / `0.174.0` DEFAULT FAIL / `0.174.0 --enable` PASS |
| Model-facing / `ToolExposureSurface=direct` (`POST /v1/responses`) | **Measured** — `0.153.4` FAIL / `0.174.0` DEFAULT FAIL (`Guard 4-way PASS`) / `0.174.0 --enable` PASS |

Not a bounded negative: all three observation layers (`mcpServerStatus/list`, `POST /v1/responses`, wire JSON-RPC) now agree, and `MCP-003` extends direct model capture across Claude Code `2.1.139` and Gemini CLI `0.72.0`.
