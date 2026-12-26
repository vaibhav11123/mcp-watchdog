# M020 publish packet — Swarm Observatory

The Swarm Observatory investigation is ready for a publish decision. This packet lists what would be published, the evidence behind each launch condition, and the steps that follow a decision. The machine-readable record is [`publish-decision.json`](./publish-decision.json), which the M020 gate reads.

M020 is excluded from `npm run swarm:gate -- --all`. Its gate passes only once `vaibhavPublishDecision` is `true` in `publish-decision.json`.

## Lead finding

The investigation's first screen leads with SWARM-011, supported:

> Gemini CLI let a sibling worker read a private file; Claude and Codex denied it.

- Reproduced in 7 of 7 runs, including `station3-rerun-gemini-cli-30015`, the run with a proven machine identity.
- Portable witness: [`witnesses/gemini-cli-filesystem-private-leak.json`](../witnesses/gemini-cli-filesystem-private-leak.json).
- The M023 adversarial review held the leak (scoped) and the Claude and Codex denial.

## Launch conditions

| Condition | State | Evidence |
|---|---|---|
| A supported or explicitly negative claim | met | SWARM-001, 003, 009, and 011 supported in `reports/swarm-study/claims-recomputed.json` |
| Verify passes | met | `npm run swarm:verify` exits 0; `npm run swarm:gate -- --all` exits 0 (`gates/all.json`, 31 ids) |
| No secrets | met | `bash scripts/check-no-secrets.sh` OK; M018 and M019 `outputs_no_secrets` gate predicates pass |
| GitHub job `CI` green | met | Recorded in `publish-decision.json` (`preconditions.ci`) with the run and per-job results |
| Pages enabled, if used | open | Pages is not enabled yet; enabling it is part of the decision |
| Vaibhav's explicit publish decision | open | `vaibhavPublishDecision` is `false` |

## What gets published

The publish set is pinned by sha256 in `publish-decision.json` (`publishSet`). It is the M019 investigation and the M018 report outputs:

- [`investigation.html`](../investigation.html): one standalone offline page (about 540 KB, no external requests) with execution replay, paired comparison, four figures, three Perfetto traces, the claim ledger, all 44 runs, and the generated evidence replay video.
- [`RESULTS.md`](../../../docs/engineering/swarm-study/RESULTS.md): the technical report, with the full claim ledger, M023 verdicts, machine identity, and every FAIL and INCONCLUSIVE run.
- Figures with source CSVs, six views, the failure witness, and `summary.json`.

## Proposed surfaces

| Surface | What | Needs |
|---|---|---|
| Pages | `investigation.html` served as the site index | Pages enabled (GitHub Actions source) and a Pages workflow on `main` |
| README | One section linking the Pages investigation and `RESULTS.md` | Pages URL live |
| Video | `investigation/recording/reproduction.webm`, the 33 s generated evidence replay rendered from the packets | The publish decision |
| Upstream | A Gemini CLI issue citing the portable witness | A separate decision |

## After the decision

1. Confirm `npm run swarm:report` and `npm run swarm:investigate` check modes exit 0, so the publish set still matches its recorded hashes.
2. Set `vaibhavPublishDecision` to `true` in `publish-decision.json` and add `decidedBy` and `decidedAt`.
3. Run `npm run swarm:gate -- --id M020` on the measurement VM; it must exit 0.
4. Enable Pages, add the Pages workflow, merge, and wait for GitHub job `CI` on that SHA.
5. Add the README section and any other surfaces the decision names.
