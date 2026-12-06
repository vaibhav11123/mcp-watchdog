# Bounded negative — live Codex observe (partial)

**Scope:** Implementing workspace had no `codex` on PATH / `CODEX_BIN`.  
**Finding:** Live Trigger/Detect on released Codex binaries is **not proven** here.  
**Fixture finding:** experimental-control `broken-overwrite-host` reaches, triggers, and detects `stale_discovery_overwrite` (FAIL).  

**Decision tree applied:** Reach/observe for live host → `unsupported_host_signal` until host-facing catalog capability is wired beyond `unsupported`.  

**Not claimed:** “current Codex is fixed” or “current Codex is broken.”  
**Next:** resolve Codex pin, implement observe path, re-run card seeds; or continue MCP-003 queue after adopt attempt.
