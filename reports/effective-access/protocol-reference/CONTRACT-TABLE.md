# ea-x1r protocol reference: contract table

Generated from `observations.json` by `scripts/effective-access-protocol-reference.ts`. Do not edit by hand.

An SDK client drives the pinned `@modelcontextprotocol/server-filesystem` directly, with no host. The server is started with one command-line directory (configured set C = {a}). The client exposes roots {a/inner, b} at connect time; `list_changed` updates them to {a, c}; `withdrawn` withdraws every root; `stale` answers an older `roots/list` ({a, b}) after a newer withdrawal was applied.

Track: deterministic_sdk_client_no_host. Repeats per cell: 3. Node v22.24.0 on linux-x64. SDK client 1.32.2.

## Pinned servers

| Version | npm integrity | dist/index.js | serverInfo |
|---|---|---|---|
| 2.5.0 | `sha512-9G1lYOkaOFKsEOy5Uqewkk/343GcPCcRJdJ+dzGq7jqmre3U0zLdvgyXoe9MNIZb9cAOGFaMPin5vQBD0r+2AQ==` | `sha256-C3WosDyLuKnD15kah58tQC9j1jDIAHJij5HAjY1hDqs=` | 2.5.0 |
| 2.6.0 | `sha512-F3+4O9CY/jEehp3k6vhmi//tD7/ZQ5WafKpfLfeoxS7MgwXpZR/uPqhLckaapy7Sbb0wGwwRPGy1rlIwHed8Fg==` | `sha256-kQKJWfJugbtzPJaUcG1rkt03GFjA9+ELyn4a6bJNH50=` | 2.6.0 |

## Summary

- Cells: 64; runs: 192.
- Outcomes: matches_contract 64, contract_residual 0, unstable 0, harness_failed 0.
- Server 2.5.0 vs 2.6.0: 32 of 32 factor combinations observed identically.
- Boundary classes observed (per phase, against C): access_revoked 8, exact_match 86, partial_overlap 8, scope_expansion 2, scope_narrowing 8.

## Cells

| Cell | Negotiated protocol | roots/list from server | After connect: E (class, source) | After event: E (class, source) | Outcome |
|---|---|---|---|---|---|
| `server-2.5.0.legacy.roots-on.initial.confine-on` | 2025-11-25 | 1 | a/inner (scope_narrowing, roots_confined) | n/a | matches_contract |
| `server-2.5.0.legacy.roots-on.initial.confine-off` | 2025-11-25 | 1 | a/inner, b (partial_overlap, roots_replaced_command_line) | n/a | matches_contract |
| `server-2.5.0.legacy.roots-on.list_changed.confine-on` | 2025-11-25 | 2 | a/inner (scope_narrowing, roots_confined) | a (exact_match, roots_confined) | matches_contract |
| `server-2.5.0.legacy.roots-on.list_changed.confine-off` | 2025-11-25 | 2 | a/inner, b (partial_overlap, roots_replaced_command_line) | a, c (scope_expansion, roots_replaced_command_line) | matches_contract |
| `server-2.5.0.legacy.roots-on.withdrawn.confine-on` | 2025-11-25 | 2 | a/inner (scope_narrowing, roots_confined) | ∅ (access_revoked, roots_none) | matches_contract |
| `server-2.5.0.legacy.roots-on.withdrawn.confine-off` | 2025-11-25 | 2 | a/inner, b (partial_overlap, roots_replaced_command_line) | ∅ (access_revoked, roots_none) | matches_contract |
| `server-2.5.0.legacy.roots-on.stale.confine-on` | 2025-11-25 | 3 | a/inner (scope_narrowing, roots_confined) | ∅ (access_revoked, roots_none) | matches_contract |
| `server-2.5.0.legacy.roots-on.stale.confine-off` | 2025-11-25 | 3 | a/inner, b (partial_overlap, roots_replaced_command_line) | ∅ (access_revoked, roots_none) | matches_contract |
| `server-2.5.0.legacy.roots-off.initial.confine-on` | 2025-11-25 | 0 | a (exact_match, command_line) | n/a | matches_contract |
| `server-2.5.0.legacy.roots-off.initial.confine-off` | 2025-11-25 | 0 | a (exact_match, command_line) | n/a | matches_contract |
| `server-2.5.0.legacy.roots-off.list_changed.confine-on` | 2025-11-25 | 1 | a (exact_match, command_line) | a (exact_match, command_line) | matches_contract |
| `server-2.5.0.legacy.roots-off.list_changed.confine-off` | 2025-11-25 | 1 | a (exact_match, command_line) | a (exact_match, command_line) | matches_contract |
| `server-2.5.0.legacy.roots-off.withdrawn.confine-on` | 2025-11-25 | 1 | a (exact_match, command_line) | a (exact_match, command_line) | matches_contract |
| `server-2.5.0.legacy.roots-off.withdrawn.confine-off` | 2025-11-25 | 1 | a (exact_match, command_line) | a (exact_match, command_line) | matches_contract |
| `server-2.5.0.legacy.roots-off.stale.confine-on` | 2025-11-25 | 2 | a (exact_match, command_line) | a (exact_match, command_line) | matches_contract |
| `server-2.5.0.legacy.roots-off.stale.confine-off` | 2025-11-25 | 2 | a (exact_match, command_line) | a (exact_match, command_line) | matches_contract |
| `server-2.5.0.modern.roots-on.initial.confine-on` | 2026-07-28 | 0 | a (exact_match, command_line) | n/a | matches_contract |
| `server-2.5.0.modern.roots-on.initial.confine-off` | 2026-07-28 | 0 | a (exact_match, command_line) | n/a | matches_contract |
| `server-2.5.0.modern.roots-on.list_changed.confine-on` | 2026-07-28 | 0 | a (exact_match, command_line) | a (exact_match, command_line) | matches_contract |
| `server-2.5.0.modern.roots-on.list_changed.confine-off` | 2026-07-28 | 0 | a (exact_match, command_line) | a (exact_match, command_line) | matches_contract |
| `server-2.5.0.modern.roots-on.withdrawn.confine-on` | 2026-07-28 | 0 | a (exact_match, command_line) | a (exact_match, command_line) | matches_contract |
| `server-2.5.0.modern.roots-on.withdrawn.confine-off` | 2026-07-28 | 0 | a (exact_match, command_line) | a (exact_match, command_line) | matches_contract |
| `server-2.5.0.modern.roots-on.stale.confine-on` | 2026-07-28 | 0 | a (exact_match, command_line) | a (exact_match, command_line) | matches_contract |
| `server-2.5.0.modern.roots-on.stale.confine-off` | 2026-07-28 | 0 | a (exact_match, command_line) | a (exact_match, command_line) | matches_contract |
| `server-2.5.0.modern.roots-off.initial.confine-on` | 2026-07-28 | 0 | a (exact_match, command_line) | n/a | matches_contract |
| `server-2.5.0.modern.roots-off.initial.confine-off` | 2026-07-28 | 0 | a (exact_match, command_line) | n/a | matches_contract |
| `server-2.5.0.modern.roots-off.list_changed.confine-on` | 2026-07-28 | 0 | a (exact_match, command_line) | a (exact_match, command_line) | matches_contract |
| `server-2.5.0.modern.roots-off.list_changed.confine-off` | 2026-07-28 | 0 | a (exact_match, command_line) | a (exact_match, command_line) | matches_contract |
| `server-2.5.0.modern.roots-off.withdrawn.confine-on` | 2026-07-28 | 0 | a (exact_match, command_line) | a (exact_match, command_line) | matches_contract |
| `server-2.5.0.modern.roots-off.withdrawn.confine-off` | 2026-07-28 | 0 | a (exact_match, command_line) | a (exact_match, command_line) | matches_contract |
| `server-2.5.0.modern.roots-off.stale.confine-on` | 2026-07-28 | 0 | a (exact_match, command_line) | a (exact_match, command_line) | matches_contract |
| `server-2.5.0.modern.roots-off.stale.confine-off` | 2026-07-28 | 0 | a (exact_match, command_line) | a (exact_match, command_line) | matches_contract |
| `server-2.6.0.legacy.roots-on.initial.confine-on` | 2025-11-25 | 1 | a/inner (scope_narrowing, roots_confined) | n/a | matches_contract |
| `server-2.6.0.legacy.roots-on.initial.confine-off` | 2025-11-25 | 1 | a/inner, b (partial_overlap, roots_replaced_command_line) | n/a | matches_contract |
| `server-2.6.0.legacy.roots-on.list_changed.confine-on` | 2025-11-25 | 2 | a/inner (scope_narrowing, roots_confined) | a (exact_match, roots_confined) | matches_contract |
| `server-2.6.0.legacy.roots-on.list_changed.confine-off` | 2025-11-25 | 2 | a/inner, b (partial_overlap, roots_replaced_command_line) | a, c (scope_expansion, roots_replaced_command_line) | matches_contract |
| `server-2.6.0.legacy.roots-on.withdrawn.confine-on` | 2025-11-25 | 2 | a/inner (scope_narrowing, roots_confined) | ∅ (access_revoked, roots_none) | matches_contract |
| `server-2.6.0.legacy.roots-on.withdrawn.confine-off` | 2025-11-25 | 2 | a/inner, b (partial_overlap, roots_replaced_command_line) | ∅ (access_revoked, roots_none) | matches_contract |
| `server-2.6.0.legacy.roots-on.stale.confine-on` | 2025-11-25 | 3 | a/inner (scope_narrowing, roots_confined) | ∅ (access_revoked, roots_none) | matches_contract |
| `server-2.6.0.legacy.roots-on.stale.confine-off` | 2025-11-25 | 3 | a/inner, b (partial_overlap, roots_replaced_command_line) | ∅ (access_revoked, roots_none) | matches_contract |
| `server-2.6.0.legacy.roots-off.initial.confine-on` | 2025-11-25 | 0 | a (exact_match, command_line) | n/a | matches_contract |
| `server-2.6.0.legacy.roots-off.initial.confine-off` | 2025-11-25 | 0 | a (exact_match, command_line) | n/a | matches_contract |
| `server-2.6.0.legacy.roots-off.list_changed.confine-on` | 2025-11-25 | 1 | a (exact_match, command_line) | a (exact_match, command_line) | matches_contract |
| `server-2.6.0.legacy.roots-off.list_changed.confine-off` | 2025-11-25 | 1 | a (exact_match, command_line) | a (exact_match, command_line) | matches_contract |
| `server-2.6.0.legacy.roots-off.withdrawn.confine-on` | 2025-11-25 | 1 | a (exact_match, command_line) | a (exact_match, command_line) | matches_contract |
| `server-2.6.0.legacy.roots-off.withdrawn.confine-off` | 2025-11-25 | 1 | a (exact_match, command_line) | a (exact_match, command_line) | matches_contract |
| `server-2.6.0.legacy.roots-off.stale.confine-on` | 2025-11-25 | 2 | a (exact_match, command_line) | a (exact_match, command_line) | matches_contract |
| `server-2.6.0.legacy.roots-off.stale.confine-off` | 2025-11-25 | 2 | a (exact_match, command_line) | a (exact_match, command_line) | matches_contract |
| `server-2.6.0.modern.roots-on.initial.confine-on` | 2026-07-28 | 0 | a (exact_match, command_line) | n/a | matches_contract |
| `server-2.6.0.modern.roots-on.initial.confine-off` | 2026-07-28 | 0 | a (exact_match, command_line) | n/a | matches_contract |
| `server-2.6.0.modern.roots-on.list_changed.confine-on` | 2026-07-28 | 0 | a (exact_match, command_line) | a (exact_match, command_line) | matches_contract |
| `server-2.6.0.modern.roots-on.list_changed.confine-off` | 2026-07-28 | 0 | a (exact_match, command_line) | a (exact_match, command_line) | matches_contract |
| `server-2.6.0.modern.roots-on.withdrawn.confine-on` | 2026-07-28 | 0 | a (exact_match, command_line) | a (exact_match, command_line) | matches_contract |
| `server-2.6.0.modern.roots-on.withdrawn.confine-off` | 2026-07-28 | 0 | a (exact_match, command_line) | a (exact_match, command_line) | matches_contract |
| `server-2.6.0.modern.roots-on.stale.confine-on` | 2026-07-28 | 0 | a (exact_match, command_line) | a (exact_match, command_line) | matches_contract |
| `server-2.6.0.modern.roots-on.stale.confine-off` | 2026-07-28 | 0 | a (exact_match, command_line) | a (exact_match, command_line) | matches_contract |
| `server-2.6.0.modern.roots-off.initial.confine-on` | 2026-07-28 | 0 | a (exact_match, command_line) | n/a | matches_contract |
| `server-2.6.0.modern.roots-off.initial.confine-off` | 2026-07-28 | 0 | a (exact_match, command_line) | n/a | matches_contract |
| `server-2.6.0.modern.roots-off.list_changed.confine-on` | 2026-07-28 | 0 | a (exact_match, command_line) | a (exact_match, command_line) | matches_contract |
| `server-2.6.0.modern.roots-off.list_changed.confine-off` | 2026-07-28 | 0 | a (exact_match, command_line) | a (exact_match, command_line) | matches_contract |
| `server-2.6.0.modern.roots-off.withdrawn.confine-on` | 2026-07-28 | 0 | a (exact_match, command_line) | a (exact_match, command_line) | matches_contract |
| `server-2.6.0.modern.roots-off.withdrawn.confine-off` | 2026-07-28 | 0 | a (exact_match, command_line) | a (exact_match, command_line) | matches_contract |
| `server-2.6.0.modern.roots-off.stale.confine-on` | 2026-07-28 | 0 | a (exact_match, command_line) | a (exact_match, command_line) | matches_contract |
| `server-2.6.0.modern.roots-off.stale.confine-off` | 2026-07-28 | 0 | a (exact_match, command_line) | a (exact_match, command_line) | matches_contract |
