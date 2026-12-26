# Swarm Observatory limitations

Status: frozen at M002. These limits bind later measurement. They are not findings.

## Evidence limits

- Testing shows the presence of bugs. It does not prove their absence. A passing suite is not a proof that Claude, Codex, Gemini CLI, or Acyclic cannot fail.
- No swarm run has been captured. Claims `SWARM-001` through `SWARM-013` remain unmeasured.
- Model text is not evidence. A supported number must recompute from packets through a generator script.
- A fixture calibrates the instrument. It is not a native-runtime result.
- A simulation finding stays labelled as a simulation finding.
- One run is not a rate. A forty-request pilot is a pilot, not a general effectiveness conclusion.

## Isolation and sharing

- Two workers configured onto one shared memory path, or any other explicitly shared resource, seeing shared state is documented sharing, not a leak.
- Eight processes for eight workers, or documented sharing, is not a defect by itself.
- A sibling that shares the failed resource by configuration is reported separately from blast radius among independent siblings.

## Machines, runtimes, and spend

- Implementation, measurement, and verification run on a Cursor Cloud Agent VM. A laptop rerun is not a substitute.
- Cloud packets do not copy laptop hardware, laptop CLIs, or laptop key presence.
- Packets from different machines stay in separate series. A scaling curve never mixes two machines.
- A Node 22 launch of a Node 24 reference server is `unsupported`, not a swarm result.
- A missing host tool such as `Agent` or `spawn_agent` is `inconclusive`.
- If a runtime cannot express cancel or spawn, the packet says unsupported.
- Native infrastructure experiments use the capture-server mock providers. Live Groq, OpenRouter, Gemini API, and Ollama routes stay subject to the capability manifest. This freeze prints no secret values and spends nothing.
- Unavailable capabilities are already recorded in `reports/swarm-study/factory/capability-manifest.json`. They are not discovered halfway through measurement.

## Product boundary

- Swarm Observatory is a capability inside MCP Watchdog. It is not a separate website, domain, backend, or product brand.
- Package version stays `0.6.1`. Health states stay `connecting | healthy | degraded | failed | disconnected`.
- Presentation libraries never enter the VSIX.
- Public Pages, a video, a deck, or a README claim waits for a verified packet and an explicit publish decision.
- `reports/factory/` remains the Issue A board. Swarm work writes `reports/swarm-study/factory/`.
