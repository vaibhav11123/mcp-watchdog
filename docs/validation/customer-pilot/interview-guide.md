# Neutral Moderator Guide (C1 & C2)

**Rule for facilitator:** Do **not** lead the participant ("click the shield icon", "open Fix", "look at Editor session: Unknown"). Let them search, hesitate, and explain what they see.

## Script

> "We're testing MCP Watchdog, not testing you. If something is confusing or hard to find, that's a product issue we want to see. Please think aloud as you work."

### Part 1 — C1 Past Incident (5–10 min)

- "Tell me about the last time an MCP server failed or had missing/stale tools while you were coding."
- "Walk me step by step through what happened — what did the editor show, what did you check, and what finally got you unstuck?"
- *(If they speculate about features:)* "Got it — going back to that specific Tuesday/incident, how long did that take to sort out?"

### Part 2 — C2 Clean Workspace Tasks (15–20 min)

Hand over the clean profile opened to the disposable test workspace. Read one prompt at a time:

1. "Before running anything, look at the workspace — has Watchdog started any MCP servers yet? How can you tell?"
2. "Go ahead and check what Watchdog is showing for these servers. Which one needs attention, and why?"
3. "If a server is green in Watchdog, what does that tell you about what Copilot / Cursor's chat model can currently see?"
4. "Try resolving the broken server using Watchdog, and check how you'd share diagnostics safely."
5. "Enable Catalog Guard for the stdio fixture server, check what changed in your workspace files, and then restore your original setup."

## Post-Session Log Template (redact PII before saving)

```json
{
  "participantId": "P01",
  "dateIso": "",
  "hostApp": "vscode | cursor",
  "hostVersion": "",
  "firstStatusSeconds": null,
  "unaidedFirstRunSetup": null,
  "explainedProbeVsEditorTruth": null,
  "diagnosedCauseAccurately": null,
  "enabledAndRestoredGuardUnaided": null,
  "secretExposureObserved": false,
  "configLossObserved": false,
  "confusionNotes": []
}
```
