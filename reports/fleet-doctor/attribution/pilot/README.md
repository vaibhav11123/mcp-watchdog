# Attribution pilot — development, simulator only

Executed 29 December 2026 IST on a Darwin arm64 Mac, implementation commit
`adc659e9d556d7029cbe78a1c2e8dd54df750e7b`. Node 22.23.3. No model requests.
All three arms use the same 20 schedules, first seed 29602000, 96 connections,
one affected connection, spread faults, full-recomputation check every 50th
schedule (including the first). The raw reports keep every reported violation.

| Policy | Selective revalidations | Broad revalidations | Oracle necessary | Violation counts |
| --- | ---: | ---: | ---: | --- |
| Baseline (no policy) | 1173 | 4892 | 20 | 0 |
| kind_floor + key_complete | 801 | 4892 | 20 | 0 |
| kind_floor + dimension_key | 672 | 4892 | 20 | 2 mode_disagreement, 2 oracle_change_point |

The key-complete candidate reduced selective work by 31.7% relative to
the baseline selective arm in this small pilot. The aggressive dimension-key
candidate is **not qualified**: seed 29602012 reused an observation that
predated a boundary change, including in the shuffled replay. The two
oracle flags are not two independent schedules. Seeds 29602001 and
29602002 exhibited mode disagreement. Work reduction cannot justify
accepting known-invalid evidence.

These are development schedules, not independent live models or latency
measurements. No policy is promoted to default. The complete 19-cell
sweep is a separate campaign and not represented by these numbers.

Reproduce from the implementation commit with
`node --import tsx scripts/fleet-recovery-sweep.ts chunk --inputs '<JSON>' --out <file>`,
where inputs are:
`{"first_seed":29602000,"schedules":20,"every_input_every":50,"schedule_options":{"connections":96,"faults":1,"spreadFaults":true}}`.
For the other two arms add `"attribution":{"undeclared":"kind_floor","barrier":"key_complete"}` or
`"attribution":{"undeclared":"kind_floor","barrier":"dimension_key"}` to the input object.
