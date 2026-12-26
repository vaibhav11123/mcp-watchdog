# ADR 0003 — Swarm Observatory

## Status

Accepted (protocol freeze, M002)

## Context

Watchdog already detects whether an MCP server is operational, investigates whether tools are correctly exposed to models, reproduces reliability failures across real agent hosts, and studies real MCP servers empirically. Multi-agent hosts add three problems that those surfaces do not yet score from captured evidence: reliability, efficiency, and external-state isolation.

Issue A factory discipline stays on `reports/factory/`. Swarm work needs its own board, a frozen protocol, and an unmeasured claim ledger before any packet is collected.

## Decision

Add Swarm Observatory as a capability inside MCP Watchdog. Do not create a separate product, website, or repository.

Freeze the protocol before measurement in `docs/engineering/swarm-study/PROTOCOL.md`. The freeze names reliability, efficiency, and isolation; Investigations A, B, and C; the six contracts; the revised metric formulas; and the failure-witness schema.

Keep `reports/swarm-study/claims.json` unmeasured for `SWARM-001` through `SWARM-013` until a packet, a replay or confirmation where required, and a generator script support the claim.

Reuse the existing capture server, adapters, schedule recorder, ddmin, provenance, and catalog-race gates. Add swarm scoring beside them. Do not rewrite those components.

Write the swarm board under `reports/swarm-study/factory/`. Leave `reports/factory/` unchanged.

## Consequences

- No public claim ships from this freeze. Surfaces say awaiting measurement until verify passes.
- A fixture is never labelled as a native runtime. A simulation finding stays a simulation finding.
- Documented sharing, and one process per worker, are not defects by themselves.
- Packets from different machines stay in separate series.
- Package version stays `0.6.1`. Health states stay unchanged. Presentation libraries stay out of the VSIX.
- M020 publish remains outside factory completion and waits for an explicit publish decision.
