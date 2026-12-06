# System Walkthrough — MCP Watchdog

**Audience:** engineers and elite technical hirers who want *how it actually works*, not a feature brochure.  
**Motto:** OBSERVE → PROVE → SHIP.  
**Depths:** skim (this page) → deep links → source + CodeTour.

Companion: [`ARCHITECTURE.md`](./ARCHITECTURE.md) · [`docs/engineering/EVIDENCE.md`](./docs/engineering/EVIDENCE.md) · style [`docs/engineering/diagram-style.md`](./docs/engineering/diagram-style.md)

---

## Skim — what ships

MCP Watchdog is a **VS Code / Cursor extension** plus **CLI** that probes configured MCP servers, classifies failures, diagnoses with **abstention** when evidence is thin, and surfaces dual-truth (host vs probe) without inventing green health.

| Surface | Entry |
|---------|--------|
| Extension activate | `src/extension.ts` |
| Live probe / cancel | `src/monitor.ts` |
| Trust / config | `src/trust.ts` |
| Opt-in Catalog Guard host & backups | `src/catalogGuardHost.ts`, `src/guardConfigEdit.ts` |
| Generation-fenced Catalog Guard core | `packages/probe-core/src/guard/catalogGuard.ts` |
| Status → observation | `src/observationFromStatus.ts` |
| Classify / diagnose / evidence | `packages/probe-core/src/diagnostics/*` |
| CLI (`doctor`, `fix`, `guard`) | `src/cli/main.ts`, `bin/mcp-watchdog.mjs` |

```mermaid
flowchart TB
  User[User / Host] --> Ext[extension.ts]
  Ext --> Mon[monitor.ts]
  Ext --> GuardHost[catalogGuardHost.ts]
  GuardHost -->|opt-in stdio wrap / provider| GuardCore[catalogGuard.ts]
  Mon --> Core[probe-core diagnostics]
  Core --> Ev[EvidenceResult]
  Ev --> Obs[observationFromStatus]
  Obs --> UI[Doctor UI / CLI]
  Mon -->|probeGeneration| Ev
```

---

## Deep — probe lifecycle (D1)

```mermaid
sequenceDiagram
  participant U as User
  participant M as monitor
  participant P as MCP process
  participant E as evidence
  U->>M: start / refresh
  M->>M: bump probeGeneration
  M->>P: connect
  Note over M: state connecting — not healthy
  P-->>M: connected
  M->>P: listTools
  alt listTools ok
    M->>E: discovery success
    M->>P: auth / ping
    alt ping ok
      M->>E: execution success
      M->>M: deriveState healthy AND
    else ping fail
      M->>E: execution failure
      M->>M: degraded
    end
  else listTools fail
    M->>E: discovery failure
    M->>M: degraded
  end
  opt cancel
    U->>M: cancel
    M->>E: cancelled not failure
  end
```

**Invariants (must hold):** connect ≠ healthy; cancel ≠ fail; stale generation ignored; recovery needs postcondition. Spec + tests: `docs/engineering/EVIDENCE.md`, `test/unit/evidence.invariants.test.ts` (`EVIDENCE_INVARIANTS`).

---

## Deep — diagnosis abstention (D2)

```mermaid
flowchart LR
  Sig[Signal bundle] --> Cl[classify]
  Cl -->|spawn closed| D1[spawn.closed]
  Cl -->|auth| D2[auth.*]
  Cl -->|bare retry only| Ab[abstain generic low]
  Ab --> UI2[Show unknown / retry UI]
```

Bare “retry” without structural signals must **not** become `spawn.closed`.

---

## Deep — recovery verify (D3)

```mermaid
sequenceDiagram
  participant D as diagnose
  participant A as recovery act
  participant V as verifyRecovery
  participant O as observation
  D->>A: propose act
  A->>O: run / user applies
  V->>O: require after-observation green
  alt before-only green
    V-->>D: reject not_tested / fail postcondition
  else after green
    V-->>D: recovered
  end
```

---

## Interactive — run scenarios

```bash
node scripts/run-walkthrough.mjs --scenario discovery-failure --out-dir /tmp/wd-traces
node scripts/run-walkthrough.mjs --scenario auth-failure --out-dir /tmp/wd-traces
node scripts/run-walkthrough.mjs --scenario recovery-verify --out-dir /tmp/wd-traces
node scripts/run-walkthrough.mjs --scenario retry-abstain --out-dir /tmp/wd-traces
npm run verify-walkthrough
```

`npm run verify-walkthrough` executes all scenarios into `os.tmpdir()` (read-only on tracked files) and checks required docs (`WALKTHROUGH.md`, `ARCHITECTURE.md`, `SUPPORT-MATRIX.md`, `docs/validation/E2E-JOURNEYS.md`) and Mermaid fences. Sanitized baseline traces live under `docs/engineering/benchmarks/traces/` with `source_revision`. CI gate: `verify-walkthrough` job must be in the aggregate **CI** `needs`.

---

## Source map (interview / onboarding)

| Question | Read first |
|----------|------------|
| When is a server “healthy”? | `deriveState` + Evidence AND rule |
| How does Catalog Guard prevent stale overwrites? | `packages/probe-core/src/guard/catalogGuard.ts` |
| How is Guard opt-in config wrap reversible? | `src/guardConfigEdit.ts` + `src/catalogGuardHost.ts` |
| Why didn’t retry map to spawn.closed? | `classify.ts` abstention |
| How does cancel appear? | `monitor.ts` + `cancelled` evidence |
| Why is Doctor not inventing success? | `observationFromStatus.ts` |
| Schema break proof + `ajv` oracle? | `packages/probe-core/src/schema/witness.ts` + `test/unit/reliability-bench/schema-witness-oracle.test.ts` |

More: `docs/engineering/internals/`, `docs/engineering/SUPPORT-MATRIX.md`, `docs/validation/E2E-JOURNEYS.md`, `docs/engineering/adrs/`, `.tours/` when present.

---

## FailureBench (experiment)

`packages/reliability-bench/` scores classify/diagnose honesty on held-out fixtures. Not a marketing SLA — an engineering honesty meter. Traces are sanitized; no secrets.
