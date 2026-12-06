# FailureBench + walkthrough traces

| Path | Role |
|------|------|
| `packages/reliability-bench/` | Scenario catalog + scoring vs independent ground truth |
| `traces/*.json` | Sanitized walkthrough outputs (`npm run walkthrough` / `verify-walkthrough`) |

**Rules:** ground truth never comes from Watchdog’s own diagnosis; no secrets in traces; held-out scenarios are not tuned in the same commit series as classifier changes.
