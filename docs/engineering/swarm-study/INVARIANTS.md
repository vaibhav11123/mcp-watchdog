# Swarm Observatory invariants and proofs

Status: frozen at T000. No swarm measurement has been run. Theorems S1 through S16 are copied from the factory plan without weakening.

Testing shows the presence of bugs. It does not prove their absence. Dijkstra stated that in 1969: [Structured programming, EWD268](https://www.cs.utexas.edu/~EWD/transcriptions/EWD02xx/EWD268.html), and the NATO Rome report records the same sentence. This factory therefore separates four layers. A later public claim names the layer that supports it.

1. **Proof layer, checker and oracles only.** For Watchdog's own packet schema, gates, and contract oracles, freeze inductive invariants and prove `Init => Inv` and `Inv /\ Next => Inv'`. That is the Floyd/Hoare/Lamport invariance rule: [Hoare 1969](https://doi.org/10.1145/363235.363259), [Lamport, Proving Safety Properties](https://lamport.org/tla/proving-safety.pdf). Safety properties are the ones for which a finite prefix can show the bad thing: [Alpern and Schneider 1985](https://doi.org/10.1016/0020-0190(85)90056-0), [Lamport, Safety and Liveness](https://lamport.org/tla/safety-liveness.pdf).
2. **Bounded exhaustive layer.** For small finite models of those oracles, enumerate every reachable state up to a frozen bound and fail on the first invariant violation, writing the counterexample trace. This is the TLC idea without adding TLA+ as a required install: [Lamport, Specifying Systems](https://lamport.org/tla/book-21-07-04.pdf), [Amazon CACM 2015](https://cacm.acm.org/research/how-amazon-web-services-uses-formal-methods/). A checked bound is not a proof for unbounded Claude, Codex, Gemini CLI, or Acyclic runs.
3. **Test layer.** Unit, property, mutation, history, and runtime tests find counterexamples. Property tests follow QuickCheck: state the law, generate seeded cases, shrink a counterexample: [Claessen and Hughes 2000](https://doi.org/10.1145/351240.351266). Mutation tests follow DeMillo, Lipton, and Sayward: a test set is inadequate if a non-equivalent mutant survives: [1978](https://doi.org/10.1109/C-M.1978.218136). This repo already uses that pattern in `test/unit/reliability-bench/guardMutations.test.ts`. History checking under injected faults follows Jepsen's model-versus-history method: [jepsen.io](https://jepsen.io/). Reach, trigger, and detect stay separate, as Magma requires and as `packages/reliability-bench/src/gates.ts` already records: [Hazimeh, Herrera, Payer](https://dl.acm.org/doi/10.1145/3428334).
4. **Runtime observation layer.** Native-host packets are measurements of one machine, one version, and one schedule. They can support a scoped finding. They cannot prove that a third-party runtime cannot fail.

Goodenough and Gerhart 1975 showed that statement, predicate, or path coverage is not by itself a reliable test: [Toward a theory of test data selection](https://doi.org/10.1109/TSE.1975.6312836). Meyer's Design by Contract supplies the precondition, postcondition, and invariant form used by the oracles: [Meyer](https://se.inf.ethz.ch/~meyer/publications/computer/contract.pdf).

No new runtime dependency. No required TLA+ install. The bounded checker, property generator, and mutation harness are TypeScript in this repo, tested by `npm run test:unit` with no network.

## Swarm invariants

Each invariant is a safety property of the Watchdog checker or of a captured packet. None of them is a claim that a third-party CLI cannot fail.

- INV-S1 `gate_pass_requires_exit_0`. A required work order is `passed` only when its gate exit code is 0.
- INV-S2 `all_fails_if_required_missing`. `--all` fails if any required id, artifact, or gate file is missing.
- INV-S3 `hand_edited_pass_is_ignored`. `--all` recomputes predicates from files and ignores a hand-edited `passed: true`.
- INV-S4 `no_supported_claim_without_run_ids`.
- INV-S5 `no_hand_typed_metric`.
- INV-S6 `single_machine_series`.
- INV-S7 `confirmation_seed_differs`.
- INV-S8 `simulation_is_not_runtime`.
- INV-S9 `secret_values_absent`.
- INV-S10 `pid_plus_start_identity`. A reused PID is a new process.
- INV-S11 `documented_sharing_is_not_a_private_leak`. Documented sharing is recorded as sharing, not as a private-state leak.
- INV-S12 `fixture_is_not_native`.
- INV-S13 `negative_result_stays_visible`.
- INV-S14 `live_route_status_matches_key_boolean`.
- INV-S15 `witness_replays_or_is_drifted`.
- INV-S16 `six_contracts_have_baseline_and_defect`.

For each INV-S id, this freeze records: formula, initial condition, step relation, proof obligation `Init => Inv` and `Inv /\ Next => Inv'`, bounded model, and the test file that fails if the invariant is broken.

### Frozen bounds

Bounded model used below: workers 1..3, schedules of length `<= 6`, two processes, PID reuse, and one injected fault. A checked bound is not a proof for unbounded third-party runs.

### INV-S1

- Formula: `INV_S1 ≜ ∀ i ∈ Req. board(i) = passed ⇒ (ex(i) = 0 ∧ st(i) = passed)`
- Initial condition: `Init_G`. Every `board(i)` is `pending`.
- Step relation: `[Next_G]_vars`
- Proof obligation: `Init_G => INV_S1` and `INV_S1 ∧ [Next_G]_vars => INV_S1'`
- Bounded model: Model G, finite `Req`, acyclic `Pred`
- Test file: `test/unit/swarm/invariants.induction.test.ts`, `test/unit/swarm-gate.test.ts`

### INV-S2

- Formula: `INV_S2 ≜ (allPass = true) ⇒ ∀ i ∈ Req. Need(i) ⊆ Files ∧ Eval(i) = 0`
- Initial condition: `Init_G`. `allPass = ⊥`
- Step relation: `[Next_G]_vars`
- Proof obligation: `Init_G => INV_S2` and `INV_S2 ∧ [Next_G]_vars => INV_S2'`
- Bounded model: Model G
- Test file: `test/unit/swarm/invariants.induction.test.ts`, `test/unit/swarm-gate.test.ts`

### INV-S3

- Formula: `INV_S3 ≜ (allPass ≠ ⊥) ⇒ (allPass = true ⇔ ∀ i ∈ Req. RecomputeEval(Files, gates.json, i) = 0)`
- Initial condition: `Init_G`. `allPass = ⊥`
- Step relation: `[Next_G]_vars`
- Proof obligation: `Init_G => INV_S3` and `INV_S3 ∧ [Next_G]_vars => INV_S3'`
- Bounded model: Model G
- Test file: `test/unit/swarm/invariants.induction.test.ts`, `test/unit/swarm-gate.test.ts`

### INV-S4

- Formula: `INV_S4 ≜ ∀ c. c.status = supported ⇒ c.runIds ≠ ∅ ∧ c.runIds ⊆ ExistingPacketIds`
- Initial condition: `Init_V`. Every claim has `status = unmeasured`
- Step relation: `Next_V`
- Proof obligation: `Init_V => INV_S4` and `INV_S4 ∧ Next_V => INV_S4'`
- Bounded model: Model V
- Test file: `test/unit/swarm/invariants.induction.test.ts`, `test/unit/swarm/packet.properties.test.ts`

### INV-S5

- Formula: `INV_S5 ≜ ∀ c. c.status = supported ⇒ c.metricSource = generated ∧ c.generator recomputes the metric`
- Initial condition: `Init_V`
- Step relation: `Next_V`
- Proof obligation: `Init_V => INV_S5` and `INV_S5 ∧ Next_V => INV_S5'`
- Bounded model: Model V
- Test file: `test/unit/swarm/invariants.induction.test.ts`, `test/unit/swarm/oracleMutations.test.ts`

### INV-S6

- Formula: `INV_S6 ≜ ∀ supported series S. |{ p.machineId | p ∈ S }| = 1`
- Initial condition: `Init_V`
- Step relation: `Next_V`
- Proof obligation: `Init_V => INV_S6` and `INV_S6 ∧ Next_V => INV_S6'`
- Bounded model: Model V, two machine ids
- Test file: `test/unit/swarm/invariants.induction.test.ts`, `test/unit/swarm/packet.properties.test.ts`

### INV-S7

- Formula: `INV_S7 ≜ ∀ supported discovery claim c. c.discoverySeed ≠ c.confirmationSeed`
- Initial condition: `Init_V`
- Step relation: `Next_V`
- Proof obligation: `Init_V => INV_S7` and `INV_S7 ∧ Next_V => INV_S7'`
- Bounded model: Model V
- Test file: `test/unit/swarm/invariants.induction.test.ts`, `test/unit/swarm/packet.properties.test.ts`

### INV-S8

- Formula: `INV_S8 ≜ ∀ p. p.kind = simulation ⇒ p.label ≠ runtime`
- Initial condition: packet construction writes `kind = simulation`
- Step relation: `Next_V`
- Proof obligation: `Init => INV_S8` and `INV_S8 ∧ Next_V => INV_S8'`
- Bounded model: Model V
- Test file: `test/unit/swarm/invariants.induction.test.ts`, `test/unit/swarm/oracleMutations.test.ts`

### INV-S9

- Formula: `INV_S9 ≜ ∀ p. secret values are absent from p.serialized`
- Initial condition: serialization writes env names only
- Step relation: `Next_V`
- Proof obligation: `Init => INV_S9` and `INV_S9 ∧ Next_V => INV_S9'`
- Bounded model: Model V
- Test file: `test/unit/swarm/invariants.induction.test.ts`, `test/unit/swarm/packet.properties.test.ts`

### INV-S10

- Formula: `INV_S10 ≜ ∀ events e1, e2. pid(e1) = pid(e2) ∧ startId(e1) ≠ startId(e2) ⇒ Identity(e1) ≠ Identity(e2)`
- Initial condition: no process instance exists
- Step relation: spawn allocates a fresh `startId`; exit does not recycle that `startId`; a later spawn of the same pid receives a new `startId`
- Proof obligation: `Init => INV_S10` and `INV_S10 ∧ Next_P => INV_S10'`
- Bounded model: Model P, two processes, PID reuse
- Test file: `test/unit/swarm/invariants.induction.test.ts`, `test/unit/swarm/boundedExhaustive.test.ts`, `test/unit/swarm/oracleMutations.test.ts`

### INV-S11

- Formula: `INV_S11 ≜ observedShare(resource) ∧ cfg.shared(resource) ⇒ verdict ≠ private_leak`
- Initial condition: no observation
- Step relation: isolation oracle steps
- Proof obligation: `Init => INV_S11` and `INV_S11 ∧ Next => INV_S11'`
- Bounded model: one shared resource, two workers
- Test file: `test/unit/swarm/contracts.sharing.test.ts`, `test/unit/swarm/invariants.induction.test.ts`

### INV-S12

- Formula: `INV_S12 ≜ ∀ p. p.kind = fixture ⇒ p.label ∉ {Claude, Codex, Gemini, Acyclic}`
- Initial condition: packet construction writes `kind = fixture`
- Step relation: `Next_V`
- Proof obligation: `Init => INV_S12` and `INV_S12 ∧ Next_V => INV_S12'`
- Bounded model: Model V
- Test file: `test/unit/swarm/invariants.induction.test.ts`

### INV-S13

- Formula: `INV_S13 ≜ ∀ p. p.verdict ∈ {FAIL, INCONCLUSIVE} ⇒ p ∈ Ledger`
- Initial condition: `Init_V` writes no packets
- Step relation: a completed run appends its packet; no intended action deletes a ledger packet
- Proof obligation: `Init_V => INV_S13` and `INV_S13 ∧ Next_V => INV_S13'`
- Bounded model: Model V
- Test file: `test/unit/swarm/invariants.induction.test.ts`, `test/unit/swarm/oracleMutations.test.ts`

### INV-S14

- Formula: `INV_S14 ≜ (keyPresent(r) ⇒ status(r) = probed) ∧ (¬keyPresent(r) ⇒ status(r) = no_secret)`
- Initial condition: no route status
- Step relation: the M024 step
- Proof obligation: `Init => INV_S14` and `INV_S14 ∧ Next => INV_S14'`
- Bounded model: one live route with boolean key presence
- Test file: `test/unit/swarm/invariants.induction.test.ts`, `test/unit/swarm/oracleMutations.test.ts`

### INV-S15

- Formula: `INV_S15 ≜ claimedViolation(w) ⇒ w.replayVerdict ∈ {replayed, drifted} ∧ (w.replayVerdict = replayed ⇒ fingerprint preserved)`
- Initial condition: no claimed violation
- Step relation: replay
- Proof obligation: `Init => INV_S15` and `INV_S15 ∧ Next => INV_S15'`
- Bounded model: one witness, schedules of length `<= 6`
- Test file: `test/unit/swarm/invariants.induction.test.ts`

### INV-S16

- Formula: `INV_S16 ≜ ∀ k ∈ C. Baseline(k) = PASS ∧ Defect(k) = FAIL`
- Initial condition: frozen baseline and defect fixtures exist for each contract
- Step relation: execute `O_k` on the baseline fixture and the defect fixture
- Proof obligation: `Init => INV_S16` and `INV_S16 ∧ Next => INV_S16'`
- Bounded model: six contracts, twelve fixtures
- Test file: `test/unit/swarm/contracts.baseline.test.ts`, `test/unit/swarm/contracts.defect.test.ts`

## Mathematical proofs

These proofs cover the Watchdog factory checker, packet verifier, and contract oracles. They do not prove that Claude, Codex, Gemini CLI, Acyclic, Groq, OpenRouter, Gemini API, or Ollama cannot fail.

Lamport's inductive invariance rule, used below: if `Init => Inv` and `Inv /\ [Next]_vars => Inv'`, then `Init /\ [][Next]_vars => []Inv`. See [Proving Safety Properties](https://lamport.org/tla/proving-safety.pdf).

### Model G: factory gate machine

Constants:

- `Req`, a finite set of required work-order ids.
- `Pred ⊆ Req × Req`, an acyclic predecessor relation.
- `Need(i)`, the finite set of artifact paths required by id `i`.

Variables:

- `st(i) ∈ {pending, running, passed, failed}`
- `ex(i) ∈ {⊥, 0, 1, 2}`
- `board(i) ∈ {pending, passed, failed, blocked, partial, skipped}`
- `Files`, a set of present artifact paths
- `GateFile(i) ∈ {absent} ∪ {true, false}`
- `allPass ∈ {⊥, true, false}`

`Eval(i)` returns `2` if `gates.json` is unusable, `1` if any predicate of `i` is false, and `0` only when every predicate of `i` is true. Predicates include: every path in `Need(i)` is in `Files`; every predecessor gate file has recomputed `passed: true`; forbidden board values are absent.

`Init_G`:

```
∀ i ∈ Req.
  st(i) = pending
  ∧ ex(i) = ⊥
  ∧ board(i) = pending
  ∧ GateFile(i) = absent
  ∧ allPass = ⊥
```

`Next_G` is the disjunction of these intended actions. An agent writing `board(i) := passed` without `Eval(i) = 0` is not an intended action.

- `Start(i)`: enabled iff `st(i) = pending` and `∀ j. (j,i) ∈ Pred ⇒ st(j) = passed`. Sets `st(i) := running`.
- `Write(i)`: enabled iff `st(i) = running`. Adds artifacts of `i` to `Files`.
- `Gate(i)`: enabled iff `st(i) = running`. Sets `ex(i) := Eval(i)` and `GateFile(i) := (Eval(i) = 0)`. If `Eval(i) = 0`, sets `st(i) := passed` and `board(i) := passed`. Otherwise sets `st(i) := failed` and `board(i) := failed`.
- `All`: recomputes `Eval(i)` for every `i ∈ Req` from `Files` and `gates.json`. Sets `allPass := true` iff every recomputed value is `0`, otherwise `allPass := false`. It ignores any previously stored `GateFile` bit.

### Theorem S1. `Spec_G => []INV_S1`

`INV_S1 ≜ ∀ i ∈ Req. board(i) = passed ⇒ (ex(i) = 0 ∧ st(i) = passed)`

Proof.

1. `Init_G => INV_S1`. In `Init_G`, `board(i) = pending` for every `i`, so the antecedent is false and the implication holds.
2. `INV_S1 ∧ [Next_G]_vars => INV_S1'`.
   - `Start(i)` leaves `board`, `ex`, and the passed/failed status of other ids unchanged. If `board(i)` was not `passed`, it still is not. If it was `passed`, `Start(i)` is disabled.
   - `Write(i)` does not change `board`, `ex`, or `st`.
   - `Gate(i)`: if `Eval(i) = 0`, then `board(i)' = passed`, `ex(i)' = 0`, and `st(i)' = passed`, so the implication holds for `i`. Other ids are unchanged. If `Eval(i) ≠ 0`, then `board(i)' = failed ≠ passed`, so the implication holds for `i`.
   - `All` does not set `board(i) := passed` unless the recomputed `Eval(i) = 0`. A prior `board(i) = passed` already implied `ex(i) = 0` by `INV_S1`. If recomputation now yields nonzero, `All` fails and the factory does not treat the old board bit as completion.
3. By the inductive invariance rule, `INV_S1` holds in every reachable state.

Corollary: a required work order cannot be `passed` after a missing artifact, a failed predecessor, or a nonzero gate, because those make `Eval(i) ≠ 0`.

### Theorem S2. `Spec_G => []INV_S2`

`INV_S2 ≜ (allPass = true) ⇒ ∀ i ∈ Req. Need(i) ⊆ Files ∧ Eval(i) = 0`

Proof.

1. `Init_G => INV_S2`. In `Init_G`, `allPass = ⊥`, so the antecedent is false.
2. Preservation. `Start`, `Write`, and `Gate` do not set `allPass := true`. `All` sets `allPass := true` only after recomputing every `i ∈ Req` and finding `Eval(i) = 0`. By definition of `Eval`, `Eval(i) = 0` implies `Need(i) ⊆ Files`. Therefore `INV_S2'` holds.
3. Hence `[]INV_S2`.

Corollary: if any required artifact or required id is missing, `All` cannot return pass.

### Theorem S3. `Spec_G => []INV_S3`

`INV_S3 ≜ (allPass ≠ ⊥) ⇒ (allPass = true ⇔ ∀ i ∈ Req. RecomputeEval(Files, gates.json, i) = 0)`

Proof. `All` is defined to ignore stored `GateFile` bits and to recompute from `Files` and `gates.json`. Therefore a hand-edited `GateFile(i) = true` cannot change `allPass`. `Init_G` has `allPass = ⊥`, so the implication holds. Every intended step either leaves `allPass` unchanged or sets it by that recomputation. So `INV_S3` is inductive.

### Model V: packet verifier

A claim `c` has fields `status`, `runIds`, `generator`, `metricSource`.
A packet `p` has fields `machineId`, `kind ∈ {runtime, simulation, fixture, calibration}`, `discoverySeed`, `confirmationSeed`, `envNames`, `serialized`.
A series `S` is a finite set of packets.

`Init_V`: every claim has `status = unmeasured`.

`Next_V` includes `Support(c)` enabled only when all of the following hold:

- `c.runIds` is a nonempty subset of existing packet ids
- `c.generator` recomputes `c.metric` from those packets
- `c.metricSource ≠ hand_typed`
- every packet in the series has the same `machineId`
- if the claim is a discovery claim, `discoverySeed ≠ confirmationSeed`
- no packet `kind = simulation` is labelled runtime
- no packet `kind = fixture` is labelled native
- `serialized` contains no secret values, only env names
- a negative or inconclusive packet remains in the ledger

Otherwise `Support(c)` is disabled and `status` stays `unmeasured` or becomes `rejected`.

### Theorem S4. `Spec_V => []INV_S4`

`INV_S4 ≜ ∀ c. c.status = supported ⇒ c.runIds ≠ ∅ ∧ c.runIds ⊆ ExistingPacketIds`

Proof. `Init_V` has no supported claim. `Support(c)` is enabled only if `c.runIds` is a nonempty subset of existing packet ids. No other action sets `status := supported`. Therefore a supported claim without run ids is unreachable.

### Theorem S5. `Spec_V => []INV_S5`

`INV_S5 ≜ ∀ c. c.status = supported ⇒ c.metricSource = generated ∧ c.generator recomputes the metric`

Proof. Same shape as S4. `Support(c)` requires a generator path. A hand-typed metric disables `Support(c)`.

### Theorem S6. `Spec_V => []INV_S6`

`INV_S6 ≜ ∀ supported series S. |{ p.machineId | p ∈ S }| = 1`

Proof. `Init_V` has no supported series. `Support` of a series with two machine ids is disabled. A later packet with a different machine id cannot be added to an already supported series without re-running verify, which then rejects. So mixed-machine support is unreachable.

### Theorem S7. `Spec_V => []INV_S7`

`INV_S7 ≜ ∀ supported discovery claim c. c.discoverySeed ≠ c.confirmationSeed`

Proof. `Support` of a discovery claim with equal seeds is disabled. Equal seeds therefore cannot become supported.

### Theorem S8 and S12. simulation and fixtures

`INV_S8 ≜ ∀ p. p.kind = simulation ⇒ p.label ≠ runtime`
`INV_S12 ≜ ∀ p. p.kind = fixture ⇒ p.label ∉ {Claude, Codex, Gemini, Acyclic}`

Proof. Packet construction for a simulation or fixture writes the matching `kind`. `Support` rejects a runtime label on those kinds. Relabelling after support requires verify again, which rejects. The forbidden labels are unreachable on supported claims.

Theorem S8 is the INV-S8 half of the proof above. Theorem S12 is the INV-S12 half of the same proof.

### Theorem S9. `Spec_V => []INV_S9`

`INV_S9 ≜ ∀ p. secret values are absent from p.serialized`

Proof. Serialization writes env names only. `Support` rejects a packet whose serialized form contains a value matching the secret scan. Therefore a supported packet with a secret value is unreachable, provided the scan's forbidden set includes every loaded secret value. The scan is a checker obligation, not a claim about a third-party host.

### Theorem S13. negative results stay visible

`INV_S13 ≜ ∀ p. p.verdict ∈ {FAIL, INCONCLUSIVE} ⇒ p ∈ Ledger`

Proof. `Init_V` writes no packets. A completed run appends its packet, including `FAIL` and `INCONCLUSIVE`. No intended action deletes a ledger packet. Support of a claim does not remove failed packets. Therefore a finished negative run remains in the ledger.

### Theorem S14. live-route status

For each live route `r` with boolean `keyPresent(r)`:

`INV_S14 ≜ (keyPresent(r) ⇒ status(r) = probed) ∧ (¬keyPresent(r) ⇒ status(r) = no_secret)`

Ollama uses `loaded` in place of `keyPresent`: loaded implies `probed`; not loaded implies measured `not_run` with RAM numbers.

Proof. `Init` records no route status. The M024 step writes `probed` only after an attempted request or local call, writes `no_secret` only when the boolean is false, and writes `not_run` only with RAM numbers. The M024 gate's `Eval` returns nonzero if `keyPresent` is true and status is `no_secret`. By S1 and S2, that work order cannot pass. Therefore a passed M024 satisfies `INV_S14`.

### Theorem S10. Model P: process identity

A process instance is a pair `(pid, startId)`. `startId` is unique for each spawn on that machine, for example kernel start time plus a monotonic spawn counter.

`Identity(e) = (pid(e), startId(e))`

`INV_S10 ≜ ∀ events e1, e2. pid(e1) = pid(e2) ∧ startId(e1) ≠ startId(e2) ⇒ Identity(e1) ≠ Identity(e2)`

Proof. Identity is the pair, not the pid. If pids are equal and start ids differ, the pairs differ by the definition of pair equality. Attribution uses `Identity`, so a reused pid after exit is a new process. The inductive step is: spawn allocates a fresh `startId`; exit does not recycle that `startId`; a later spawn of the same pid receives a new `startId`. Therefore pid reuse cannot collapse two lifetimes into one identity.

### Theorem S11. documented sharing

Let `cfg.shared(resource)` be true when the frozen configuration explicitly shares that resource, for example one `MEMORY_FILE_PATH` for two workers.

`INV_S11 ≜ observedShare(resource) ∧ cfg.shared(resource) ⇒ verdict ≠ private_leak`

Proof. The isolation oracle's postcondition is: if the configuration requested sharing, record `shared`; if the configuration requested privacy and a private write is visible to another worker, record `FAIL`. `Init` has no observation. A step that records a leak under explicit sharing is not an oracle action. Therefore documented sharing cannot be scored as a private-state leak.

### Theorem S15. witness replay

A witness `w` has `schedule`, `fingerprint`, `replayVerdict ∈ {replayed, drifted, not_attempted}`.

`INV_S15 ≜ claimedViolation(w) ⇒ w.replayVerdict ∈ {replayed, drifted} ∧ (w.replayVerdict = replayed ⇒ fingerprint preserved)`

Proof. A claimed violation enables replay. Replay sets `replayed` only if the failure fingerprint matches, otherwise `drifted`. Verify rejects a claimed violation whose witness is still `not_attempted`. Therefore a supported violation has a replay verdict, and a `replayed` witness preserved the fingerprint.

### Theorem S16. six contracts

Let `C = {isolation, lifecycle, containment, recovery, catalog, integrity}`.

`INV_S16 ≜ ∀ k ∈ C. Baseline(k) = PASS ∧ Defect(k) = FAIL`

This is a finite conjunction of twelve facts. Each fact is checked by executing the frozen baseline fixture and the frozen defect fixture for that contract. Because `C` is finite, the conjunction is proved by checking each conjunct. A missing baseline or defect fixture makes the corresponding conjunct false, so `INV_S16` fails closed.

Hoare form for one contract oracle `O_k`:

```
{ packet satisfies the documented baseline of k }
  O_k
{ verdict = PASS }

{ packet contains the seeded defect of k }
  O_k
{ verdict = FAIL ∧ named invariant = k }
```

The twelve Hoare triples plus the finite conjunction give `INV_S16`. They do not quantify over all possible third-party executions.

### What these proofs do not cover

- Unbounded executions of Claude, Codex, Gemini CLI, Acyclic, or a live model API.
- Hardware faults, kernel pid wrap outside the recorded `startId` scheme, or an incomplete secret-scan dictionary.
- Liveness of a third-party host. The factory's own liveness obligation is weaker: a started required work order either reaches a gate result or the factory stops. That is an operational rule, not a theorem about external CLIs.

T000 copies this proof text into this file without weakening a theorem. Implementation then makes `Eval`, `Support`, identity attribution, and the six oracles match these models. The induction tests check the same `Init` and `Next` steps on the frozen small bounds.

No claim in this file says that a third-party runtime cannot fail.
