# Factory scoreboard

Update `scoreboard.json` and `CHECKPOINT.md` at the end of every micro-step (`M001`…).

- `next_single_action` in CHECKPOINT must never be empty (never-stop).
- Status values: `passed` | `partial` | `blocked`.
- Bootstrap grading until `--card` lands: `npm run reliability-bench -- --host all`.
