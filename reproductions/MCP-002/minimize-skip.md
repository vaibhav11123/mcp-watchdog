# M019 — Minimize skip

**Status:** skipped with reason  

Full schedule minimizer for CAT-02 is not landed. Fixture FAIL on `broken-overwrite-host` already has a short barrier schedule (Scenario B). Shrinking further without a failure-fingerprint-preserving shrinker risks class drift.

**Fingerprint:** `stale_discovery_overwrite`  
**Four controls (fixture):**

| Control | Host / case | Expect |
| --- | --- | --- |
| Affected + trigger | broken-overwrite-host | FAIL / detect |
| Non-triggering | refreshing-host | no stale overwrite |
| Healthy / stale-no-refresh | stale-host | miss via invalidation, not overwrite |
| Guard on | applyCatalogPublication epoch_plus_generation | rejects stale gen |

Revisit minimize when a shrinker with fingerprint preserve lands.
