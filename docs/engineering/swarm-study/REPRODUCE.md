# Reproduce the Swarm Observatory protocol

Status: frozen at M002. This file describes how a later packet is reproduced. M002 itself runs no swarm measurement.

## Freeze check

On the Cloud VM, from the repository root:

```bash
npm run swarm:gate -- --id M002
```

Exit 0 means the protocol documents, the unmeasured claim ledger, and ADR 0003 exist, and the protocol names reliability, efficiency, and isolation.

Predecessor gate:

```bash
npm run swarm:gate -- --id M001
```

## What a later measured run must record

Each run writes `reproductions/swarm-study/runs/<run-id>/` with:

- `manifest.json`
- `environment.json`
- `events.jsonl`
- `process-samples.jsonl`
- `mcp-transcript.jsonl`
- `model-metadata.json`
- `schedule.json`
- `metrics.json`
- `verdict.json`
- `trace.json`
- `provenance.json`
- `gates.json`

`provenance.json` embeds existing `RunProvenance` fields and adds CPU count, memory bytes, machine id, and pinned server versions. Environment records names of relevant variables, never their values.

Every packet records the machine that ran it. Packets from different machines stay in separate series. Cloud packets do not copy laptop inventory.

## Commands reserved for later work orders

These commands are part of the frozen protocol. They are not invoked by M002.

- `npm run swarm:preflight`
- `npm run swarm:bench`
- `npm run swarm:discover`
- `npm run swarm:replay`
- `npm run swarm:verify`
- `npm run swarm:compare -- --baseline baseline.json --candidate candidate.json`
- `npm run swarm:report`
- `npm run swarm:investigate`
- `npm run swarm:gate -- --id <work-order>`
- `npm run swarm:gate -- --all`

## Replay rules

- Discovery campaigns and confirmation runs use separate seeds. A search seed never becomes the confirmation seed.
- A found violation must minimize with the existing ddmin, confirm on a fresh seed, and replay. The minimized schedule must preserve the failure fingerprint.
- If the search finds none, the packet records the budget, the seed, and the negative result.
- A witness that no longer reproduces is `drifted`.
- Scripted clients calibrate the instrument. Native runtimes enter discovery only after qualification shows the host can express the operation.
- `npm run swarm:verify` fails closed unless protocol transcripts, comparable workloads, isolation controls, process identity, replay, confirmation seed, statistics, provenance, secrets, existing unit tests, and single-machine series all pass.

## What this freeze does not reproduce

There is no captured swarm run, no Chrome trace, and no supported claim. A visitor who asks for a finding receives awaiting measurement.
