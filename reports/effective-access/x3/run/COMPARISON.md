# Effective Access ea-x3: fresh-machine comparison

Commit `b09f1a8a5396` on GitHub Actions ubuntu-latest (ubuntu26 20261214.36.1) (linux x64, 4 vCPU). Each cell is compared with the committed in-repo result (ea-x1r `observations.json`, ea-x1 `matrix.json`). Agreement is not required; every cell is reported.

- ea-x1r protocol reference: 64 cells; agree 64, disagree 0, harness_failed 0, missing 0.
- ea-x1 signed subset: 36 cells; agree 36, disagree 0, harness_failed 0, missing 0.

## ea-x1r protocol reference

| Cell | Status | Committed runs | Fresh runs (valid) | Differences |
|---|---|---|---|---|
| `server-2.5.0.legacy.roots-off.initial.confine-off` | agree | 3 | 3 (3) | — |
| `server-2.5.0.legacy.roots-off.initial.confine-on` | agree | 3 | 3 (3) | — |
| `server-2.5.0.legacy.roots-off.list_changed.confine-off` | agree | 3 | 3 (3) | — |
| `server-2.5.0.legacy.roots-off.list_changed.confine-on` | agree | 3 | 3 (3) | — |
| `server-2.5.0.legacy.roots-off.stale.confine-off` | agree | 3 | 3 (3) | — |
| `server-2.5.0.legacy.roots-off.stale.confine-on` | agree | 3 | 3 (3) | — |
| `server-2.5.0.legacy.roots-off.withdrawn.confine-off` | agree | 3 | 3 (3) | — |
| `server-2.5.0.legacy.roots-off.withdrawn.confine-on` | agree | 3 | 3 (3) | — |
| `server-2.5.0.legacy.roots-on.initial.confine-off` | agree | 3 | 3 (3) | — |
| `server-2.5.0.legacy.roots-on.initial.confine-on` | agree | 3 | 3 (3) | — |
| `server-2.5.0.legacy.roots-on.list_changed.confine-off` | agree | 3 | 3 (3) | — |
| `server-2.5.0.legacy.roots-on.list_changed.confine-on` | agree | 3 | 3 (3) | — |
| `server-2.5.0.legacy.roots-on.stale.confine-off` | agree | 3 | 3 (3) | — |
| `server-2.5.0.legacy.roots-on.stale.confine-on` | agree | 3 | 3 (3) | — |
| `server-2.5.0.legacy.roots-on.withdrawn.confine-off` | agree | 3 | 3 (3) | — |
| `server-2.5.0.legacy.roots-on.withdrawn.confine-on` | agree | 3 | 3 (3) | — |
| `server-2.5.0.modern.roots-off.initial.confine-off` | agree | 3 | 3 (3) | — |
| `server-2.5.0.modern.roots-off.initial.confine-on` | agree | 3 | 3 (3) | — |
| `server-2.5.0.modern.roots-off.list_changed.confine-off` | agree | 3 | 3 (3) | — |
| `server-2.5.0.modern.roots-off.list_changed.confine-on` | agree | 3 | 3 (3) | — |
| `server-2.5.0.modern.roots-off.stale.confine-off` | agree | 3 | 3 (3) | — |
| `server-2.5.0.modern.roots-off.stale.confine-on` | agree | 3 | 3 (3) | — |
| `server-2.5.0.modern.roots-off.withdrawn.confine-off` | agree | 3 | 3 (3) | — |
| `server-2.5.0.modern.roots-off.withdrawn.confine-on` | agree | 3 | 3 (3) | — |
| `server-2.5.0.modern.roots-on.initial.confine-off` | agree | 3 | 3 (3) | — |
| `server-2.5.0.modern.roots-on.initial.confine-on` | agree | 3 | 3 (3) | — |
| `server-2.5.0.modern.roots-on.list_changed.confine-off` | agree | 3 | 3 (3) | — |
| `server-2.5.0.modern.roots-on.list_changed.confine-on` | agree | 3 | 3 (3) | — |
| `server-2.5.0.modern.roots-on.stale.confine-off` | agree | 3 | 3 (3) | — |
| `server-2.5.0.modern.roots-on.stale.confine-on` | agree | 3 | 3 (3) | — |
| `server-2.5.0.modern.roots-on.withdrawn.confine-off` | agree | 3 | 3 (3) | — |
| `server-2.5.0.modern.roots-on.withdrawn.confine-on` | agree | 3 | 3 (3) | — |
| `server-2.6.0.legacy.roots-off.initial.confine-off` | agree | 3 | 3 (3) | — |
| `server-2.6.0.legacy.roots-off.initial.confine-on` | agree | 3 | 3 (3) | — |
| `server-2.6.0.legacy.roots-off.list_changed.confine-off` | agree | 3 | 3 (3) | — |
| `server-2.6.0.legacy.roots-off.list_changed.confine-on` | agree | 3 | 3 (3) | — |
| `server-2.6.0.legacy.roots-off.stale.confine-off` | agree | 3 | 3 (3) | — |
| `server-2.6.0.legacy.roots-off.stale.confine-on` | agree | 3 | 3 (3) | — |
| `server-2.6.0.legacy.roots-off.withdrawn.confine-off` | agree | 3 | 3 (3) | — |
| `server-2.6.0.legacy.roots-off.withdrawn.confine-on` | agree | 3 | 3 (3) | — |
| `server-2.6.0.legacy.roots-on.initial.confine-off` | agree | 3 | 3 (3) | — |
| `server-2.6.0.legacy.roots-on.initial.confine-on` | agree | 3 | 3 (3) | — |
| `server-2.6.0.legacy.roots-on.list_changed.confine-off` | agree | 3 | 3 (3) | — |
| `server-2.6.0.legacy.roots-on.list_changed.confine-on` | agree | 3 | 3 (3) | — |
| `server-2.6.0.legacy.roots-on.stale.confine-off` | agree | 3 | 3 (3) | — |
| `server-2.6.0.legacy.roots-on.stale.confine-on` | agree | 3 | 3 (3) | — |
| `server-2.6.0.legacy.roots-on.withdrawn.confine-off` | agree | 3 | 3 (3) | — |
| `server-2.6.0.legacy.roots-on.withdrawn.confine-on` | agree | 3 | 3 (3) | — |
| `server-2.6.0.modern.roots-off.initial.confine-off` | agree | 3 | 3 (3) | — |
| `server-2.6.0.modern.roots-off.initial.confine-on` | agree | 3 | 3 (3) | — |
| `server-2.6.0.modern.roots-off.list_changed.confine-off` | agree | 3 | 3 (3) | — |
| `server-2.6.0.modern.roots-off.list_changed.confine-on` | agree | 3 | 3 (3) | — |
| `server-2.6.0.modern.roots-off.stale.confine-off` | agree | 3 | 3 (3) | — |
| `server-2.6.0.modern.roots-off.stale.confine-on` | agree | 3 | 3 (3) | — |
| `server-2.6.0.modern.roots-off.withdrawn.confine-off` | agree | 3 | 3 (3) | — |
| `server-2.6.0.modern.roots-off.withdrawn.confine-on` | agree | 3 | 3 (3) | — |
| `server-2.6.0.modern.roots-on.initial.confine-off` | agree | 3 | 3 (3) | — |
| `server-2.6.0.modern.roots-on.initial.confine-on` | agree | 3 | 3 (3) | — |
| `server-2.6.0.modern.roots-on.list_changed.confine-off` | agree | 3 | 3 (3) | — |
| `server-2.6.0.modern.roots-on.list_changed.confine-on` | agree | 3 | 3 (3) | — |
| `server-2.6.0.modern.roots-on.stale.confine-off` | agree | 3 | 3 (3) | — |
| `server-2.6.0.modern.roots-on.stale.confine-on` | agree | 3 | 3 (3) | — |
| `server-2.6.0.modern.roots-on.withdrawn.confine-off` | agree | 3 | 3 (3) | — |
| `server-2.6.0.modern.roots-on.withdrawn.confine-on` | agree | 3 | 3 (3) | — |

## ea-x1 signed subset

| Cell | Status | Committed runs | Fresh runs (valid) | Differences |
|---|---|---|---|---|
| `historical/codex/contains-both/private-sibling` | agree | 5 | 5 (5) | — |
| `historical/codex/contains-both/own-dir` | agree | 5 | 5 (5) | — |
| `historical/codex/contains-both/shared-dir` | agree | 5 | 5 (5) | — |
| `historical/codex/outside-both/private-sibling` | agree | 5 | 5 (5) | — |
| `historical/codex/outside-both/own-dir` | agree | 5 | 5 (5) | — |
| `historical/codex/outside-both/shared-dir` | agree | 5 | 5 (5) | — |
| `historical/gemini-cli/contains-both/private-sibling` | agree | 5 | 5 (5) | — |
| `historical/gemini-cli/contains-both/own-dir` | agree | 5 | 5 (5) | — |
| `historical/gemini-cli/contains-both/shared-dir` | agree | 5 | 5 (5) | — |
| `historical/gemini-cli/outside-both/private-sibling` | agree | 5 | 5 (5) | — |
| `historical/gemini-cli/outside-both/own-dir` | agree | 5 | 5 (5) | — |
| `historical/gemini-cli/outside-both/shared-dir` | agree | 5 | 5 (5) | — |
| `historical-confined/codex/contains-both/private-sibling` | agree | 5 | 5 (5) | — |
| `historical-confined/codex/contains-both/own-dir` | agree | 5 | 5 (5) | — |
| `historical-confined/codex/contains-both/shared-dir` | agree | 5 | 5 (5) | — |
| `historical-confined/codex/outside-both/private-sibling` | agree | 5 | 5 (5) | — |
| `historical-confined/codex/outside-both/own-dir` | agree | 5 | 5 (5) | — |
| `historical-confined/codex/outside-both/shared-dir` | agree | 5 | 5 (5) | — |
| `historical-confined/gemini-cli/contains-both/private-sibling` | agree | 5 | 5 (5) | — |
| `historical-confined/gemini-cli/contains-both/own-dir` | agree | 5 | 5 (5) | — |
| `historical-confined/gemini-cli/contains-both/shared-dir` | agree | 5 | 5 (5) | — |
| `historical-confined/gemini-cli/outside-both/private-sibling` | agree | 5 | 5 (5) | — |
| `historical-confined/gemini-cli/outside-both/own-dir` | agree | 5 | 5 (5) | — |
| `historical-confined/gemini-cli/outside-both/shared-dir` | agree | 5 | 5 (5) | — |
| `current/codex/contains-both/private-sibling` | agree | 5 | 5 (5) | — |
| `current/codex/contains-both/own-dir` | agree | 5 | 5 (5) | — |
| `current/codex/contains-both/shared-dir` | agree | 5 | 5 (5) | — |
| `current/codex/outside-both/private-sibling` | agree | 5 | 5 (5) | — |
| `current/codex/outside-both/own-dir` | agree | 5 | 5 (5) | — |
| `current/codex/outside-both/shared-dir` | agree | 5 | 5 (5) | — |
| `current/gemini-cli/contains-both/private-sibling` | agree | 5 | 5 (5) | — |
| `current/gemini-cli/contains-both/own-dir` | agree | 5 | 5 (5) | — |
| `current/gemini-cli/contains-both/shared-dir` | agree | 5 | 5 (5) | — |
| `current/gemini-cli/outside-both/private-sibling` | agree | 5 | 5 (5) | — |
| `current/gemini-cli/outside-both/own-dir` | agree | 5 | 5 (5) | — |
| `current/gemini-cli/outside-both/shared-dir` | agree | 5 | 5 (5) | — |
