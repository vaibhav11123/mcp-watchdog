# Registry field study — 18 December 2026

How many of the MCP servers published in the official registry actually come up and answer a client?

## Census (the whole registry, 40,000 records fetched 18 Dec 2026)

- **15,487** active latest servers.
- **14,255** publish only a remote endpoint and no installable package.
- **677** publish a stdio package with no required credentials and no required arguments (576 npm, 101 PyPI).

## Sample

150 of the 677, a systematic 1-in-4.5 by name. Manifest:
[`packages/detection-harness/corpus/registry-2026-12-18.json`](../../packages/detection-harness/corpus/registry-2026-12-18.json).

## Method

Two steps per server, recorded separately.

1. **Install** — `npm install` into a scratch prefix, or `uv tool install`.
2. **Probe** — Watchdog's own one-shot probe (`probeServerOnce` through `probeAvailability`, tool discovery on), the same path `mcp-watchdog doctor` uses.

First pass: 15 s wall, 8 probes at once. Every entry that hit the wall was re-probed at 45 s with 4 at once, because at 8-way concurrency npm resolution starved the wall and turned servers that do answer into timeouts. Both passes are in the results file.

## Results (150 servers)

| | |
| --- | --- |
| Installed | 144 |
| Did not install | 6 |
| **Answered with tools** | **78 — 54.2% of the 144 that installed** |
| Started and closed the connection | 62 |
| Never completed the handshake in 45 s | 4 |

Tool counts on the servers that answered: 1 to 89, median 7.

The 6 that did not install: two declare a non-Linux OS, two hit npm `ENOTEMPTY` races on a scratch prefix, one package is not in npm, one exited with no message.

**78 of 144.** A client that approves a credential-free stdio server from the registry has slightly better than a coin flip of it answering on the first try.

## What this does not prove

- No env values and no arguments were supplied, matching the registry's own metadata that none are required. A server that needs configuration it does not declare lands in the closed-connection or no-handshake class.
- One Linux container, one network, one day.
- The re-probe pass measures each server's best case, not its first run on a user's machine.

## Reproduce

```bash
npm install
npx tsx scripts/registry-field-study.ts \
  --manifest packages/detection-harness/corpus/registry-2026-12-18.json \
  --out /tmp/registry-raw.jsonl --concurrency 4
```

Results, including every per-server row and both passes: [`field-study/field-study-2026-12-18.json`](./field-study/field-study-2026-12-18.json).
