# Fleet Doctor FD-00: prior art and what we adopt

Signed by Vaibhav, 27 Dec 2026 (IST). Covers every reference in brief Part I §2 and Part II §7. Each entry names the source read, the result that matters here, what Fleet Doctor adopts, and how. Numbers are quoted from the source; none are ours.

Source access: every entry below was read from the primary paper, documentation or author post, except SwarmBench. Its results page `acyclic.dev/swarmbench` returned HTTP 404 on 27 Dec 2026 (also not crawlable). The SwarmBench figures therefore come from the Acyclic founder's own posts (LinkedIn, X thread, 21–22 Nov 2026) and the swarmriders.ai reading-list summary of the page. FD-19 should re-read the page if it comes back and diff the numbers.

## 1. Swarm utility and its baselines

### Acyclic SwarmBench (Acyclic Labs, Nov 2026)

- **Source:** founder posts by Varun Latthe (Acyclic Labs), 21–22 Nov 2026; swarmriders.ai/reading summary of acyclic.dev/swarmbench.
- **Result:** 16 models from 7 labs, 15 long agentic tasks, 1,738 paired runs. Each model's swarm is compared with the same model working alone.
  - Best swarm gain was 3 points out of 100; only 5 of 16 models gained anything.
  - Delegating runs cost 1.6–4.5× the single agent, and none ran more than 1.11× faster.
  - Delegation raised quality by about 11 points on 3 of 15 tasks and clearly hurt on 4.
  - The heaviest delegators (85–100% of tasks) lost the most. Claude models delegated on 17–25% of tasks.
- **Adopt:** the **self-paired design**: same model, same task, alone vs with the option to delegate. Report delegation rate, cost ratio and speed ratio per arm, not only quality.
- **How:**
  - D1/D2 vs D4/D6 use one pinned model and route.
  - Every live arm reports `delegation_rate`, `cost_ratio_vs_D2` and `latency_ratio_vs_D2`.
  - The analysis reports per-family wins and losses, so "helps on a few task classes, hurts on others" is a reportable outcome (brief §16 outcome 2 or 3).
- **Do not adopt:** the weighted overall score as a primary metric. Part II §7.4 allows it as secondary, using Acyclic's published method, only if the method page is readable again.

### Anthropic multi-agent research system (Anthropic Engineering, 13 Jun 2025)

- **Source:** anthropic.com/engineering/multi-agent-research-system.
- **Result:**
  - Orchestrator-worker setup (Opus 4 lead, Sonnet 4 subagents) beat single-agent Opus 4 by 90.2% on an internal breadth-first research eval.
  - Token usage alone explained 80% of BrowseComp variance; tokens, tool calls and model choice together explained 95%.
  - Multi-agent systems used about 15× the tokens of chat. They fit breadth-first, parallelisable work, and fit poorly where agents share context or have many dependencies (most coding).
  - Parallelism came from 3–5 subagents plus 3+ parallel tool calls each.
  - LLM-as-judge was used for free-form output.
- **Adopt:**
  1. **Token budget is a confound.** Equal-budget quality and equal-quality latency are measured separately (brief §7). A swarm win under a larger budget is reported as a budget effect, not an architecture effect (§15).
  2. **Context isolation and parallel tool calls** are the mechanisms to measure. D2 (concurrent single agent) exists so parallel tool calls are not credited to the swarm.
  3. Breadth-first work is the predicted win region, so S2 (broad independent failures) is where swarm advantage is predicted. S1 and S3 are where it is predicted to fail.
- **Do not adopt:** an LLM judge for correctness. Fleet Doctor correctness is exact match or executable predicates only (§9).

### CooperBench (Khatua et al., arXiv 2601.13295, Jan 2026)

- **Source:** arXiv abstract and HTML v2.
- **Result:**
  - Two agents each implement one feature, and the patches are merged ("Coop") vs one agent doing both ("Solo"). Coop success is consistently lower: up to a 50% gap for GPT-5, Claude Sonnet 4.5 and Minimax M2. 95% Wilson CIs over task sets.
  - Failure symptoms: work overlap (33.2%), divergent architecture (29.7%), repetition (14.7%), unresponsiveness (8.7%), unverifiable claims (4.3%), broken commitment (3.7%).
  - Root causes: communication, commitment and expectation.
- **Adopt:**
  1. The **Solo-vs-Coop control on the same workload** is exactly D2 vs D3/D4.
  2. The **symptom taxonomy** becomes a closed `coordination_failure` vocabulary in the failure record: `work_overlap`, `unverifiable_claim`, `broken_commitment`, `stale_contract`. "Unverifiable claims" and "parameter flow against an outdated contract" map directly to our stale-evidence failures.
  3. **Wilson intervals** for per-family success proportions.
- **Do not adopt:** LLM-judge symptom labelling as an authority. Our labels come from deterministic trace predicates. A model may propose a label, but only for the failure corpus, never for scoring.

### SILO-BENCH (Zhang et al., ACL 2026; arXiv 2603.01045)

- **Source:** arXiv HTML and ACL Anthology abstract.
- **Result:**
  - Tasks are tiered by optimal communication complexity: aggregation O(N), mesh O(N), global shuffle O(N log N)–O(N²). Seeded generators produce a ground-truth answer.
  - Even at k=2, multi-agent systems lose 15–49% of single-agent success, and the loss grows to 80–100% at k=50 on Levels II–III.
  - Agents gather information but fail to integrate it: partial-correctness score stays at 8–16% while success is 0%.
  - Failure modes: premature submission 37.2%, consensus failure 29.9%, computation error 28.6%.
  - Detection is rule-based, with two annotators at κ=0.87.
- **Adopt:**
  1. Classify each scenario family by **coupling / communication complexity**:
     - S2 ≈ aggregation (independent, one reduction).
     - S3 ≈ shuffle (symptoms on different connections share a cause, so findings must be cross-joined).
     - S4/S5 add a mid-run mutation on top.
  2. Score **partial correctness separately from end-to-end correctness**, so "gathered the evidence but synthesised wrongly" is visible: `evidence_coverage` vs `end_to_end_correct`.
  3. Add a rule-based **premature-submission** predicate: a final report submitted before every connection in the incident set was observed at the current revision.
- **Do not adopt:** the k=50 scale. Our scale series stops at 24 connections and 8 workers, subject to measured capacity.

### Google Research, "Towards a Science of Scaling Agent Systems" (Kim et al., arXiv 2512.08296; blog 28 Jan 2026)

- **Source:** research.google blog and arXiv HTML.
- **Result:**
  - 180 configurations: one single-agent system (SAS) and four multi-agent systems (MAS: independent, centralized, decentralized, hybrid), across four benchmarks.
  - Centralized MAS gained +80.8% on parallelisable Finance-Agent. Every MAS variant lost 39–70% on sequential PlanCraft.
  - There is a tool-coordination trade-off: overhead grows with tool count (16+ tools).
  - Error amplification relative to SAS: independent 17.2×, centralized 4.4×, decentralized 7.8×, hybrid 5.1×. Once efficiency and overhead are controlled, it was not significant.
  - A predictive model chose the best architecture for 87% of held-out configurations (cross-validated R² 0.413 with the ACI index). The SAS-vs-MAS boundary is near single-agent performance ≈ 0.45.
- **Adopt:**
  1. Make **D3 the "independent" architecture** (static parallel workers, no communication, merged at the end) and **D4/D6 the "centralized" architecture** (native orchestrator), so our results can be placed on their axes.
  2. Record **error amplification** per arm: the rate at which a wrong child finding reaches the final report.
  3. Use the **task-property predictors** (decomposability, tool count, single-agent baseline score) as the _initial interpretable heuristic_ for adaptive delegation, mechanism 1 in Part II §4. Train no router before data.
- **Caution:** their benchmarks are not MCP incident diagnosis. Their predictions are priors, not targets.

### Budget-aware tool use / CATS / BATS (Liu et al., arXiv 2511.17006; COLM 2026)

- **Source:** COLM 2026 paper, arXiv HTML, research.google publication page.
- **Result:**
  - An explicit per-tool **Budget Tracker** in the loop pushes the cost-performance Pareto frontier.
  - BATS combines budget-aware planning (a tree-structured plan that keeps completed and failed steps to avoid redundant calls) with budget-aware self-verification: each constraint is marked satisfied, contradicted or unverifiable, and the agent continues or pivots.
- **Adopt:**
  1. Every live arm runs under the **same visible budget block**: tokens, diagnostic calls and wall-clock remaining, shown identically to every arm, so budget awareness is not an arm difference.
  2. The **satisfied / contradicted / unverifiable** triple maps onto our evidence states **Current / Contradicted / Indeterminate**.
  3. Report results as a **Pareto frontier** (Part II §7.4), not a single score.
- **Do not adopt:** the LLM-as-judge final selection step.

### GEPA (Agrawal et al., arXiv 2507.19457; ICLR 2026)

- **Source:** ICLR 2026 paper.
- **Result:**
  - Reflective prompt evolution from execution traces plus feedback, with Pareto-based candidate selection, beat GRPO by up to about 19 pp using up to 35× fewer rollouts.
  - Optimisers get a train set and a validation set for selection; access to validation content is restricted.
- **Adopt:**
  1. **Development / selection / held-out split discipline.** Optimisation reads development traces. Selection reads selection-set _scores only_. Held-out stays invisible until the frozen run (FD-G07).
  2. **Reflective proposals from failed development trajectories** are allowed as a _source of hypotheses_. Every proposal becomes a failure-record entry with a pre-stated expected improvement before it is tried (Part II §6).
  3. **Pareto retention** of candidates, keeping a config that is best on at least one family.
- **Do not adopt:** automated prompt search on live quota. GEPA's rollout counts (thousands) are far beyond our free budget (see qualification.json), so reflective optimisation runs on scripted-model and replay fidelity only.

## 2. Fault injection, histories and failure localisation

### MCP-Injector (Iannillo et al., arXiv 2610.32555; artifact DOI 10.5281/zenodo.23573764, Oct 2026)

- **Source:** arXiv HTML, GitLab artifact README, Zenodo record.
- **Result:**
  - A proxy on the MCP tool-call path: Observe → Decide → Act → Record.
  - Six operators: content faults (minor mistake, incorrect output, invalid type, explicit error) and timing faults (delay, silent drop). Three persistence schedules: permanent, transient, intermittent.
  - All seeded and logged, calibrated from 57,240 issue/PR threads across 1,774 MCP repositories.
  - Calibrated faults cut task-completion score by 60%. Scale (gpt-oss 120b vs 20b) bought no detectable fault tolerance.
  - End-to-end runs are not bit-reproducible: local serving and the judge are stochastic.
- **Adopt:**
  1. The **operator × persistence × scope** separation for our fault schedule. F6 (intermittent) uses their _transient_ and _intermittent_ persistence semantics with a seeded stream.
  2. **Every fired fault is logged** in `events.jsonl`, with its seed position.
  3. Their honesty about reproducibility: we claim schedule reproducibility (FD-G02), not bit-reproducible model behaviour.
- **Difference:** MCP-Injector mutates _tool outputs_ to test agent robustness. Fleet Doctor injects _connection-state_ faults (process, handshake, catalog, roots) and asks agents to _diagnose_ them, so it is a complementary axis. Their content operators are out of scope for v1. Optionally they could form a later S-family.

### Microsoft AgentRx (Barke et al., arXiv 2602.02475; EMNLP Findings 2026)

- **Source:** MSR blog, arXiv HTML v2, ACL Anthology.
- **Result:**
  - Localises the **first unrecoverable critical failure step** in a failed trajectory.
  - Normalises to an IR and synthesises global constraints (from schemas and policy) and dynamic constraints (from the prefix). Each constraint is a guard plus an assertion.
  - Builds a step-indexed validation log, then has an LLM judge pick the step and category.
  - Benchmark of 170 failed trajectories. Critical-step accuracy improves over a judge-only baseline, for example RelWork 51.9 → 61.5.
- **Adopt** (as the brief says, the philosophy, not the system):
  1. The failure record's `first_consequential_failure` is located by **guarded deterministic constraints** over our normalised run (`events.jsonl` + `observations.jsonl` + `findings.json`).
  2. Validation-log entries cite evidence (`step`, `constraint`, `observation_ids`).
  3. No LLM judge decides correctness or the failure step in scored outputs. A model may _propose_ a candidate step for the failure corpus, labelled as such.

### Jepsen and Elle (Kingsbury & Alvaro, PVLDB 14(3) 2021; Kingsbury PODC 2021)

- **Source:** VLDB PDF, arXiv 2003.10554, PODC abstract.
- **Result:**
  - Jepsen combines automated deployment, fault injection and property-based checking of recorded **histories**.
  - Elle infers dependency graphs from client-visible histories (traceability, recoverability) without solving for a total order. It reports anomaly cycles as human-readable witnesses.
  - "All history checkers depend on the system which generated their transactions": design workloads so histories are checkable, for example unique write values.
- **Adopt:**
  1. The **independent oracle checks recorded histories**, not the diagnoser's claims. `oracle-verdict.json` is computed from the controller's mutation log and the wire records only.
  2. **Design for checkability.** Every fixture revision carries a unique nonce, so any observation can be tied to exactly one revision (Elle's "recoverable" property). Catalog versions and roots revisions are unique per episode.
  3. **Witness output.** Every oracle failure cites the minimal set of records that proves it.
  4. The existing `swarm/historyChecker.ts` (Magma-style) is the in-repo precedent.

### FoundationDB simulation testing (Zhou et al., SIGMOD 2021; FDB docs)

- **Source:** FDB paper PDF, SIGMOD Record, apple.github.io/foundationdb/testing.
- **Result:**
  - Deterministic discrete-event simulation of the real code, with all nondeterminism abstracted (network, disk, time, RNG).
  - Seeded fault injection and "buggification", plus swarm testing (random subsets of fault knobs per run).
  - Conditional coverage macros prove that rare conditions were actually reached. Every simulated bug is reproducible from its seed.
- **Adopt:**
  1. The **E4 engine tests (FD-13) run in a deterministic simulator**: event queue, virtual clock, seeded RNG, no real processes. This is where the 10,000+ schedule stress suite lives (Part II §5A, §7.1).
  2. **Swarm testing of fault knobs:** each schedule enables a random subset of the E3 edge cases (duplicate or missing notification, restart with id reuse, identical-content change, and so on).
  3. **Coverage counters** for each edge case. FD-G03/G04 fail if any edge case was reached in fewer than a minimum number of schedules (proposed: 100).

### NIST/SEMATECH e-Handbook, fractional factorial and screening designs (§5.3.3.4)

- **Source:** itl.nist.gov handbook pages 5.3.3.4, .4.3, .4.5, .4.6.
- **Result:**
  - Six two-level factors need 2⁶ = 64 runs. Screening uses resolution III/IV fractions and the sparsity-of-effects assumption.
  - In a 2⁶⁻² design, main effects are confounded with three-factor interactions, and some two-factor interactions are aliased with each other.
- **Adopt:**
  - The 16-run screen of the six mechanisms (Part II §7.2) is a **2⁶⁻² resolution IV** design with generators `E = ABC`, `F = BCD`. Defining relation: `I = ABCE = BCDF = ADEF`.
  - Main effects are clear of two-factor interactions. Two-factor interactions are aliased in pairs, for example AB = CE.
  - Run it on deterministic and development fidelity only. Follow up important aliased pairs with explicit interaction runs (fold-over or targeted 2² sub-designs), then leave-one-out ablations on the frozen candidate.
  - Label it discovery, not confirmation (brief Part II §7.2).

## 3. Dependency tracking and incremental recomputation

### Bazel Skyframe (bazel.build/reference/skyframe; StateMachine guide)

- **Source:** Bazel documentation.
- **Result:**
  - Immutable SkyValues keyed by SkyKeys. SkyFunctions may only read inputs by requesting dependencies, which makes incrementality "correct and perfect".
  - Unregistered reads ("read side effects") break incremental builds.
  - Bottom-up invalidation marks the reverse transitive closure of changed inputs dirty. **Change pruning** resurrects dependents when a rebuilt node's value is unchanged.
  - Invalidation is all-or-nothing per node.
- **Adopt:**
  1. **Observation = leaf node, finding = derived node, final report = root.** Derived findings may read only declared observation IDs. An undeclared read is a recorded _incomplete dependency declaration_ (E3 edge case), which forces conservative invalidation.
  2. **Bottom-up invalidation** from an authenticated runtime event to the reverse dependency closure.
  3. **Change pruning:** if a revalidated observation's digest equals the old one _and_ its dimension revision is unchanged, dependents return to Current without re-derivation. For "identical content after a change", the revision did change, so dependents are revalidated but not re-investigated: the finding is recomputed from the new observation, and no new probe is queued if the content matches. This is the "matching fingerprints don't prove unchanged state" caveat from Part II §4.2.

### Build Systems à la Carte (Mokhov, Mitchell, Peyton Jones; ICFP 2018 and JFP 2020)

- **Source:** ACM DL and JFP pages.
- **Result:**
  - Correctness definition: inputs are not corrupted, and every non-input key equals recomputing its task on the result store.
  - Schedulers and rebuilders separate. Dirty bits vs verifying traces (hashes of dependencies used last time) vs constructive traces.
  - Minimality and early cutoff. Dynamic dependencies are supported by traces.
- **Adopt:**
  1. **FD-G04's correctness definition** is theirs, adapted: at a quiescent evaluation point, every derived finding in the incremental run equals full recomputation over the same observation store, and no current-state claim relies on a Superseded observation.
  2. **Verifying traces:** each finding stores `(observation_id, response_digest, dimension_revision)` for every dependency. Revalidation checks the trace, which is how dynamic dependencies (a finding that asks for more evidence mid-derivation) stay correct.
  3. Report **minimality** (re-executed checks / necessary checks) as the recovery-efficiency metric, and **early cutoff** as a separately counted saving.

### The Tail at Scale (Dean & Barroso, CACM 56(2), 2013)

- **Source:** CACM article.
- **Result:**
  - Fan-out magnifies tail latency: one slow component in 100 makes 63% of requests slow.
  - Mitigations: hedged requests deferred to the p95 latency (about 5% extra load), tied requests, micro-partitioning, latency-induced probation, "good-enough" responses.
- **Adopt:**
  1. Report **p95 as well as median** for every latency metric. Report the slowest child's share of swarm wall time (critical path).
  2. Mechanism 6 candidates are taken from this paper, with their costs measured:
     - deferred hedging of _read-only_ probes only;
     - early completion when every incident-set connection has Current evidence (their "good-enough", but never dropping a required connection);
     - probation of a connection whose probes time out repeatedly (F6).
  3. Hedged probes count against the same diagnostic-call budget, so hedging cannot buy free work.

### OpenTelemetry traces (opentelemetry.io/docs/concepts/signals/traces)

- **Source:** OpenTelemetry docs.
- **Result:** a trace is a tree of spans (trace_id, span_id, parent_id, start/end, attributes, events, links, status), assembled by context propagation across processes.
- **Adopt:**
  - Critical-path spans (Part II §4.6) use span-shaped records (`span_id`, `parent_span_id`, `kind`, `start_ms`, `end_ms`, `links` to observation IDs) inside `events.jsonl`.
  - Optional OTLP export later. No collector or SDK is added; the runtime-dependency rule stands.
  - **Span links** carry the observation → finding dependency edges, so one trace view serves the console's evidence graph.

### CalBench (Zou et al., arXiv 2605.09823, May 2026)

- **Source:** arXiv abstract and HTML, GitHub repo.
- **Result:**
  - N agents with private calendars schedule M meetings.
  - Solvable scenarios carry a **CP-SAT oracle** solution and **non-LLM reference protocols** under the same information constraints.
  - Metrics: success, excess cost vs the oracle, communication efficiency, fairness and privacy leakage (VPS).
- **Adopt:**
  1. A **non-LLM reference protocol under the same information** is our D0. It uses the same diagnostic primitives as the agents, no oracle access, and is scored by the same oracle.
  2. An **independent oracle computed with full information** that agents cannot see (the episode manifest).
  3. **Excess cost vs the oracle-minimal work:** `revalidation_work / oracle_minimal_revalidation`.
  4. Independent authority: the scorer is a separate process that reads the manifest, and agents' tool servers never read it (FD-G01 tests this).

## 4. Novelty review

Held for the FD-19 adversarial review (protocol decision OD-13). Public copy states what was adopted and measured; it makes no first-of-its-kind claim.
