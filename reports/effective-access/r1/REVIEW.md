# Effective Access: adversarial review of the strongest public claim

Review of the investigation console (`reports/effective-access/console/index.html`), `README.md` and `CHANGELOG.md` at `50568fd`, attacking the strongest public claim as a hostile expert would on each topic of plan step 27. Every objection was checked against the committed evidence under `reports/effective-access/` and the code. Machine-readable record: [`outcome.json`](./outcome.json), enforced by `test/unit/effective-access/r1/review.test.ts`.

## Result

The claim holds on the evidence, narrowed in three ways: it is scoped to a host run from a folder containing both directories, the host split is attributed to the protocol era each host negotiates with this server rather than to the hosts, and the counts are labelled as repeats on one machine. Twelve objections across the nine topics: seven material, each resolved by a cited fix or a narrowed claim in the console generator, README and CHANGELOG; five not material, answered by committed evidence that the page now cites where it did not before.

## The claim

> Same MCP server, same directories: Gemini CLI read the sibling's private file; Claude Code and Codex CLI were denied.

with the mechanism "Gemini CLI opens with `initialize` 2025-11-25 and sends the root `{work}`; Claude Code and Codex CLI open with `server/discover` 2026-07-28 and send no roots", and the supporting claims that MCP Watchdog attributes every observation to its boundary revision (80/80 violations flagged, 0 false) and that a mid-task boundary change reaches the parent with no indication.

Now reads:

> Same MCP server and directories, run from a folder containing both: Gemini CLI read the sibling's private file; Claude Code and Codex CLI were denied.
>
> The split follows the protocol era each host negotiates with this server. [...] Claude Code and Codex CLI open with server/discover 2026-07-28, where the server requests no roots, so the configured boundary holds. Against a server that speaks only the 2025 protocol, Claude Code sends its working directory as a root (25/25 connections), the case reported upstream in modelcontextprotocol/servers #3133.

## Objections

| Id    | Topic                   | Objection                                                                                                                             | Material | Resolution                                                                                                                                                                                                                                                                             |
| ----- | ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------- | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| R1-01 | Two terminals           | Two ordinary sessions reproduce it; nothing is delegation-specific.                                                                   | No       | The page already states that delegation adds nothing to the boundary (controls: 3/3 hosts same per-role outcomes; delegation: 280/280 connections match their own contract row).                                                                                                       |
| R1-02 | #3133                   | Upstream reports Claude Code's cwd replacing the configured dirs; the denial is an era effect presented as a host property.           | Yes      | Narrowed: lede and attribution state the era split and cite capability qualification (25/25 Claude Code connections to a 2025-era server send `file://<work>` as a root) and #3133.                                                                                                    |
| R1-03 | #5395                   | Documented behaviour with a shipped fix; not new. The basis line credits `confineRootsToDirectories` to #3133.                        | No       | The page claims attribution, not discovery, and already cites README "Method 2" and #5395. Attribution now lists #3133 as the issue #5395 closes.                                                                                                                                      |
| R1-04 | Protocol era            | Era and roots capability are confounded across hosts; the contract rows label Claude Code roots-off although it declares roots.       | Yes      | Fixed: the matrix analysis reads `capabilities.roots` from the `server/discover` `_meta` (unit test added). The console states Claude Code's declared capability (160/160 delegation connections, 0 `roots/list`) next to the rows; both rows predict the same boundary on 2026-07-28. |
| R1-05 | cwd placement           | From a folder outside both dirs, Gemini CLI's sibling read is denied and its own reads fail too.                                      | Yes      | Narrowed: headline, README and CHANGELOG carry "run from a folder containing both".                                                                                                                                                                                                    |
| R1-06 | Observer effect         | Every host-matrix session ran behind the proxy; the observer-effect study used a raw client.                                          | No       | The control study ran 60 host units without the recorder with the same outcomes as the recorded arm on 3/3 hosts; the raw-client study shows 0 observer effects over 60 units. The finding section now cites both.                                                                     |
| R1-07 | Experimental unit       | "10 of 10", "270" and "80/80" read as sample sizes; one VM, five repeats per cell, 50 of 80 violations from the SDK reference client. | Yes      | Narrowed: the caveat line states one VM and repeatability, not independent samples; stats show 5 per cell and 30 violations in host sessions.                                                                                                                                          |
| R1-08 | Version drift           | All three tuples run the same host versions.                                                                                          | Yes      | Narrowed: the finding section states host versions were the npm latest at run time and identical across tuples, so the tuples vary the server and `--confine-roots`.                                                                                                                   |
| R1-09 | Documented vs violation | "violation" on the Gemini CLI card reads as a host defect.                                                                            | Yes      | Narrowed: the card reads "documented, violates the test policy".                                                                                                                                                                                                                       |
| R1-10 | Track confusion         | "Gemini CLI read" implies an agent's choice.                                                                                          | No       | The deterministic-track line is in the first screen under a layout guard.                                                                                                                                                                                                              |
| R1-11 | Track confusion         | Child reports and the parent answer are scripted and silent by construction.                                                          | Yes      | Narrowed: the host "hands the child's scripted report to the parent with no roots, revision or directory indication added"; a note scopes model reading to the live-model track.                                                                                                       |
| R1-12 | Experimental unit       | 80/80 is circular if ground truth shares the classifier.                                                                              | No       | The oracle in `x5/truth.ts` reads raw frames and fixture contents and never calls the adapter, classifier or diagnostic.                                                                                                                                                               |

## Evidence behind the two load-bearing resolutions

**Claude Code and the protocol era (R1-02, R1-04, R1-08).** Same Claude Code 2.1.358, three servers:

| Server                                       | Handshake                    | Roots declared            | Roots sent                                   | Source                                 |
| -------------------------------------------- | ---------------------------- | ------------------------- | -------------------------------------------- | -------------------------------------- |
| 2025-era probe server                        | `initialize` 2025-11-25      | yes                       | `file://<work>` (25/25)                      | `x0/qualification.json`                |
| server-filesystem 2.5.0 / 2.6.0              | `server/discover` 2026-07-28 | yes, in `_meta` (160/160) | none, 0 `roots/list`                         | `x2/delegation.json`, `x1/matrix.json` |
| server-filesystem 1.0.0 (2025 protocol only) | `initialize` 2025-11-25      | yes                       | `file://<work>`; sibling read returned (5/5) | `x1/matrix.json` (legacy-server)       |

The reference harness confirms that on 2026-07-28 the server never requests roots whatever the client declares (`protocol-reference/contract-table.json`, modern rows). Codex CLI declares no roots in either era (`x0`: 2025-06-18, no roots; `x2`: 40/40 connections none).

**Observer effect (R1-06).** `x8/runner.ts` launches the recorder only for arm 5; arms 1 to 4 (60 units) run each host against the server directly. Gemini CLI's sibling read succeeds and Claude Code's and Codex CLI's are refused in every arm, and arm 5 matches arm 4 on 3/3 hosts.

## Next

- Host matrix revision 2 (`reports/effective-access/x1/`) records Claude Code's declared capability with the fixed analysis (90/90 sessions on 2026-07-28, 0 `roots/list`) and adds the legacy-server cell for R1-02: against server-filesystem 1.0.0, Claude Code's working directory replaces the configured directories and the sibling read returns the marker in 5/5 sessions.
- Independence across machines comes from the fresh-machine rerun and the independent reproduction, both shown on the console as pending.

## Regenerate and check

```
npx tsx scripts/ea-p1-console.ts --write
python3 scripts/ea-p1-lookcheck.py --shots /tmp/ea-p1-shots
npx tsx scripts/ea-p1-console.ts --write
npx vitest run test/unit/effective-access/r1 test/unit/effective-access/console test/unit/ea-x1-core-matrix.test.ts
npm run ea:gate -- --id ea-r1-adversarial-review
```
