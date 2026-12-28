# Full key-complete sweep (development evidence)

The proposed policy is **not qualified**. The MacBook ran the simulator at source commit `adc659e9d556d7029cbe78a1c2e8dd54df750e7b`, with 38,000 schedules across 19 unique cells. The sweep recorded 6,667 `oracle_change_point` flags and 55 `mode_disagreement` flags (including replay flags, not independent failure counts); all 19 cells had at least one flag. This supersedes the small matched pilot as a correctness assessment. A paired baseline is still incomplete. No claim of improvement or causation is made from these results alone.

The raw result was saved locally. `key-complete.json` replaces only the local absolute cache path with a label; raw SHA-256: `346fae9ef235c8b7d128f720a566a9d31398d30089a2603d0554c09d3072071c`. The simulator is not a live model or production fleet test. No paid requests were used.
