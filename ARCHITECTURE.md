# Architecture — MCP Watchdog

C4-style overview for maintainers. Visual tokens: [`docs/engineering/diagram-style.md`](./docs/engineering/diagram-style.md). Walkthrough: [`WALKTHROUGH.md`](./WALKTHROUGH.md).

---

## D4 — Context

```mermaid
flowchart TB
  Dev[Developer] --> IDE[VS Code / Cursor]
  Dev --> CLI[Watchdog CLI]
  IDE --> WD[MCP Watchdog extension]
  CLI --> Core[probe-core]
  WD --> Core
  Core --> MCP[MCP server processes]
  WD --> Host[Host MCP status]
  note1[Dual-truth: host vs probe may disagree]
```

---

## D5 — Containers

```mermaid
flowchart LR
  Ext[extension host] --> Mon[monitor]
  Ext --> Trust[trust / config]
  Ext --> UI[webview Doctor]
  Ext --> GuardHost[catalogGuardHost]
  GuardHost --> Guard[probe-core guard]
  Mon --> PC[probe-core]
  CLI[cli guard / doctor / fix] --> PC
  CLI --> Guard
  PC --> Diag[classify diagnose evidence]
  PC --> Schema[schema witness]
  Bench[reliability-bench] --> Diag
```

---

## D6 — Probe state machine (conceptual)

```mermaid
stateDiagram-v2
  [*] --> idle
  idle --> connecting: start
  connecting --> probing: connected
  connecting --> failed: connect fail
  probing --> healthy: discovery AND execution success
  probing --> degraded: discovery or execution fail
  probing --> cancelled: user cancel
  healthy --> probing: refresh
  degraded --> probing: refresh
  cancelled --> idle: reset
  failed --> idle: reset
```

`healthy` is never entered on connect alone.

---

## D7 — Evidence data flow

```mermaid
flowchart TB
  Probe[Probe I/O] --> Gen{generation match?}
  Gen -->|stale| Drop[ignore]
  Gen -->|current| ER[EvidenceResult]
  ER --> Derive[deriveState]
  Derive --> Obs[Observation]
  Obs --> Surfaces[UI / CLI / traces]
```

---

## D8 — Trust boundary

```mermaid
flowchart TB
  Cfg[mcp.json / settings] --> Trust[trust.ts]
  Trust -->|allowed| Spawn[spawn probe]
  Trust -->|denied| Block[no spawn]
  Spawn --> Sandbox[child process stdio]
```

Secrets must never appear in traces, walkthrough JSON, or toast copy.

---

## D9 — Dual repo

```mermaid
flowchart LR
  Pub[mcp-watchdog public] -->|product code docs stubs| GH[GitHub]
  Ops[mcp-watchdog-ops private] -->|STATUS SIGN-OFF GTM| Cloud[Cloud Agent docs/ops]
  Pub -.->|symlink cloud-install| Ops
```

Public stubs stay free of private process; ops STATUS is SoT for release trains.

---

## D10 — Qualify → release path

```mermaid
flowchart TB
  Code[Code + tests] --> Local[lint unit compile build host]
  Local --> Walk[verify-walkthrough]
  Walk --> CI[GitHub Actions job CI]
  CI --> Notes[CHANGELOG + ops STATUS]
  Notes --> Rel[Maintainer version / cadence]
  Rel --> Ann[Announce — gated HOLD unless approved]
```

Marketing and public announce remain **HOLD** until explicit GTM approval. Engineering docs + CHANGELOG update with the train.
