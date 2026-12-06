# MCP-002 — EXP-CAT-02 stale overwrite (Codex / fixtures)

**Card:** [`experiment-card.yaml`](./experiment-card.yaml)  
**Status:** Fixture gold + gates + pack ready. Live Codex observe still `unsupported` in this workspace (see `bounded-negative-live-codex.md`).

## Reproduce

```bash
bash reproductions/MCP-002/reproduce.sh
# or:
npm run reliability-bench -- --card EXP-CAT-02-stale-overwrite
npm run reliability-bench -- --host all
```

## What the pack proves (fixtures)

| Host | Expect | Gates |
| --- | --- | --- |
| `broken-overwrite-host` | FAIL | reach + trigger + detect |
| `refreshing-host` | no stale overwrite | trigger not_triggered |
| `stale-host` | miss via no refresh | invalidation path |

## Live Codex

`resolveCodexBinary()` + `hostFacingCatalog: unsupported` until a model-facing observe path lands. Missing observe ⇒ **INCONCLUSIVE**, never a free FAIL.

## Adoption

Maintainer path: run `reproduce.sh`, accept regression or fix. Outreach alone ≠ adoption.
