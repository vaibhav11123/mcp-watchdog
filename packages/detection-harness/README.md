# Detection harness

Runs MCP Watchdog's own probes over a labelled corpus of MCP servers and prints a detection rate and a
false-positive rate with the counts behind them. One command, no credentials, no other client installed.

```bash
npm install      # once, from the repo root
npm run harness  # ~20 s
```

The number this produces, and what it does not cover, is written up in the root
[README](../../README.md#detection-harness-one-command-one-number).

## What a run does

1. Loads [`corpus/manifest.json`](./corpus/manifest.json) and validates every entry. The manifest is
   untrusted input: a duplicate id, an unknown class, a healthy entry carrying a class, or a corpus
   with no denominator on either side fails the run with the entry id in the message.
2. Probes each entry, one at a time, with one of two probes:
   - **availability** — `probeServerOnce`, the same one-shot probe `mcp-watchdog doctor` uses. A
     probe that ends `failed`, `degraded` or `disconnected` is a flag.
   - **catalog** — drives a scheduled race against the barrier aggregator in
     `packages/reliability-bench/src/stdio/barrierAggregatorMain.ts` and compares the catalog the
     client is left holding with a fresh authoritative listing. The server's own `catalog.json` is
     the oracle; the watchdog does not control it. A race that never reaches its barriers is
     `inconclusive` and is scored as a miss, never as a detection.
3. Scores: a flagged faulty entry is a true positive, a flagged healthy entry is a false positive.
   Class accuracy (did `causeId` match the labelled class?) is reported but is not the gate.

## Corpus

31 entries ship. Twelve are healthy controls, including an empty catalog, a reordered catalog,
a paginated catalog, stderr noise, a 2.4 s answer, non-ASCII descriptions and a stable catalog.
Nineteen are faulty, covering the spawn, transport, auth, discovery and protocol families plus the
two upstream catalog reproductions
([`MCP-002`](../../reproductions/MCP-002/README.md) stale overwrite,
[`MCP-004`](../../reproductions/MCP-004/README.md) abandoned in-flight refresh).

To add an entry, add an object to `corpus/manifest.json`:

```json
{
  "id": "healthy-my-server",
  "label": "healthy",
  "probe": "availability",
  "server": { "type": "stdio", "command": "node", "args": ["servers/healthy-echo.js"] },
  "note": "what this entry is for"
}
```

Relative `args` are resolved against the corpus directory and `"command": "node"` becomes the running
Node binary, so a run does not depend on `PATH`. A faulty entry also needs `"class"` from the list in
[`src/types.ts`](./src/types.ts). A catalog entry replaces `server` with `"catalog"`, one of
`stable`, `stale_overwrite`, `aborted_refresh`. HTTP and SSE servers are valid `server` values; none
ship yet, because a fixed port makes a corpus run flaky.

## Flags and exit codes

| Flag | Meaning |
| --- | --- |
| `--json` | the same measurement as JSON, including the gate result |
| `--only <ids>` | probe only these comma-separated entry ids |
| `--manifest <path>` | use another corpus |
| `--min-detection <0..1>` | fail under this detection rate (default `0`) |
| `--max-fp-rate <0..1>` | fail above this false-positive rate (default `0`) |

`0` measured and inside the gate, `1` measured but outside it, `2` the corpus or arguments were
unusable. The default gate fails on any false positive: a false alarm is the failure that costs a
user trust, while a miss is a coverage gap the corpus is meant to grow.

## Limits worth knowing

- 31 entries still make a coarse rate: one entry is 5.3 points at 19 faulty entries. Counts are
  printed next to every rate.
- The catalog seeds replay the upstream *scenarios* against the fixture that produced the original
  evidence. They do not run Codex or Claude Code; those pins live under `reproductions/`.
- `probeServerOnce`'s connect wall is 8 s, so the hanging-server entry costs that even when the
  entry's own `timeoutMs` is shorter.
