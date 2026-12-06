# Schedule Replay & Delta Minimization (`MCP-002`)

**Status:** Verified (`replay: replayed`, `minimize: preserved`).

## 1. Barrier schedule replay (`schedule.live-hist-seed1.json`)

```bash
npm run reliability-bench -- --replay reproductions/MCP-002/schedule.live-hist-seed1.json
```

Output:
- `ok: true`
- `stepsRun: 5`, `notesSkipped: 0`
- Minimal Reach barrier steps: `wait(list_started)` → `signal(list_started)` → `signal(register)` → `signal(registered_ack)` → `signal(list_hold_release)`.

## 2. Automated ddmin minimization

`packages/reliability-bench/src/minimizer/deltaMinimize.ts` (`ddmin`) shrinks arbitrary failing protocol sequences while asserting exact `failure_fingerprint` preservation:

- Covered offline in `test/unit/reliability-bench/discoveryAndMinimizer.test.ts` (`ddmin delta minimizer`).
- Executed across all discovered catalog-race classes in `reports/raw/equal-budget-bakeoff.json`.
