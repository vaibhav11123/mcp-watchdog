# Schedule replay & minimization (`MCP-002`)

Each live seed records its barrier schedule:
`reports/raw/live-codex-cat02-<version>-schedule-seed{1,2,3}.json`.

```bash
npm run reliability-bench -- --replay reports/raw/live-codex-cat02-0.174.0-schedule-seed1.json
```

Reach sequence: `wait(list_started)` → `signal(register)` → `signal(registered_ack)` → `signal(list_hold_release)`.
The fixture's `list_hold_released_ack` and `held_list_returned` acks are recorded in each seed's `serverEvents`.

No live seed fails under the current harness, so there is no live failing schedule to minimize.
`ddmin` (`packages/reliability-bench/src/minimizer/deltaMinimize.ts`) remains covered offline in
`test/unit/reliability-bench/discoveryAndMinimizer.test.ts`.
