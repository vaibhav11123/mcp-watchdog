# Diagram style tokens (Watchdog eng docs)

**Motto alignment:** OBSERVE → PROVE → SHIP — diagrams show *observed* structure, never aspirational unmarked nodes.

| Token | Role |
|-------|------|
| Ink | Primary labels — high contrast on GitHub light/dark |
| Muted | External / not-tested / Unknown |
| Accent | Active flow (restrained steel/teal — not purple glow) |
| Danger | Observed failure only |
| Warning | Stale / inferred / abstention — always with label |

**Rules:** C4-pure levels; title + legend; every edge labeled; ≤15–20 nodes; tall over wide (~700px docs column); no emoji architecture; no Mermaid `style`/`classDef` color hacks; WCAG graphic contrast ≥3:1.

Inventory D1–D10 lives in `ARCHITECTURE.md` / `WALKTHROUGH.md`.
