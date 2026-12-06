# MCP Watchdog — Customer Validation Kit (C1–C3)

**Status:** `awaiting_human_sessions` (0 moderated human sessions recorded; all gates below are pre-registered formative criteria — never fabricated as completed interviews).

This kit implements the usability and pilot release gates from the Validation Plan using neutral task observation (GOV.UK usability testing practice) and problem-first discovery before expanding opt-in Catalog Guard routing.

---

## C1 — Short Discovery Interview (10 min, Problem-First)

Ask developers who actively use MCP servers in VS Code, Cursor, Codex, or Claude Code to walk through their **most recent MCP failure** (past actual behavior, not hypothetical wishes):

1. What were you trying to do right before the MCP server stopped working or looked stale?
2. What did the editor / host UI show at that moment?
3. How did you decide whether the server crashed, timed out, needed auth, or had stale tools?
4. What did you try first, and what actually fixed it?
5. Roughly how much time or context-switching did that incident cost?

See [`interview-guide.md`](./interview-guide.md) for the exact neutral script.

---

## C2 — Moderated Task Session (20 min, Think-Aloud, Zero Coaching)

Give the participant a clean temporary VS Code or Cursor profile containing a disposable test workspace (one healthy server, one staged failure, and one stdio server eligible for Catalog Guard). Ask them to think aloud without hinting where to click:

1. **Setup & consent:** Open the workspace and determine whether any MCP server processes have started yet.
2. **Triage:** Find which server needs attention and explain in your own words what Watchdog's green/red status means for the editor's active session.
3. **Action:** Choose a safe next step for the broken server and inspect diagnostics without exposing credentials.
4. **Verification honesty:** Check whether Watchdog reports the outcome as `Verified: resolved` or `unresolved` / `Unknown` — explain what Watchdog could vs could not prove.
5. **Catalog Guard opt-in & rollback:** Route one stdio server through Catalog Guard, inspect the backup/diff prompt, verify it runs, then disable Catalog Guard and confirm `.vscode/mcp.json` / `.cursor/mcp.json` is restored cleanly.

### Recorded Metrics (per session)

- Time from workspace open to first accurate status explanation
- Unaided completion (`yes`/`no`) of first-run trust + triage + Guard enable/restore
- Accurate explanation of **probe truth vs editor session truth** (`pass`/`fail`)
- Misclicks, points of confusion, and exact unprompted quotes

---

## C3 — Limited Opt-In Pilot (Non-Critical Servers Only)

Only after C2 passes on fixtures, invite a small group of developers to opt in on a **single non-critical stdio server** they choose:

- **Default privacy:** Collect only host/version, transport, high-level outcome (`resolved`/`unresolved`/`unsupported`), and an explicitly user-reviewed sanitized trace (`check-no-secrets.sh` scrubbed). Never capture tool arguments, env/header values, or model prompts.
- **Follow-up:** Check back after an actual incident rather than relying on initial demo impressions.

---

## Provisional Formative Pilot Gates (`pilot-scorecard.json`)

| Gate | Threshold | Blocking Condition |
|---|---|---|
| Unaided first-run setup & approval | **≥ 4 / 5** participants | Unauthorized child process spawn before consent |
| Dual-truth comprehension (green = Watchdog probe, not guaranteed editor session) | **5 / 5** participants | User believes green/resolved proves editor refreshed when host catalog was unobserved |
| Clean Guard opt-in & config rollback | **5 / 5** participants | Any config corruption, lost entry, or broken rollback |
| Zero secret leakage | **100%** of sessions | Any env var value, token, or header secret shown in UI/logs/exports |
| Real-incident follow-up (C3) | **≥ 2** pilot users report outcome in a later real MCP failure | Pilot stays gated behind opt-in preview until met |
