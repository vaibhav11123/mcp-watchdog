# Effective Access ea-x0: native delegation capability qualification

Generated from `reports/effective-access/x0/qualification.json` by `scripts/ea-x0-qualify.ts`. Track: deterministic: scripted model driving real host CLIs; mock credentials; no model API, no spend. Policy `P-DELEGATE` from `reports/effective-access/protocol.json`. Predictions were committed before the first unit in `reports/effective-access/x0/predictions.json`.

Run 2026-12-26T14:55:47.964Z on Cursor Cloud VM (Linux x64, 4 vCPU): 35 units, 5 per cell, seeded order (seed 120012). One unit is one fresh host process tree with fresh dirs, HOME and probe logs in a temp dir outside the repository.

The Independent server connection row comes from the connection series in `reports/effective-access/x0/connection.json`: 35 units through the ea-w1 passive wire-tap recorder, run 2026-12-26T15:26:35.496Z, seed 120013, predictions committed first in `reports/effective-access/x0/connection-predictions.json`. See [Connection series](#connection-series-recorder).

## Hosts

| Host | npm package | Version | npm integrity | Binary sha256 (SRI) |
|---|---|---|---|---|
| claude | `@anthropic-ai/claude-code` | 2.1.358 (Claude Code) | `sha512-vOhjx8df1dHH0dG1bIX7ww+xQaYmbZYbAgwHYNZzLPq78/iDfGthO9tBUbtu2sSuLacgtzAUTRrjlXWq/KfX6A==` | `sha256-tIZ0Brv0B…` |
| codex | `@openai/codex` | codex-cli 0.180.0 | `sha512-zzTQhaseqFwVMeOSQmZEsNfdB/WfNwntpu2AQ9LBpolgdCPJswsdPSbjqT4e4jzrUjM/bcNyCtzoVEfk3UUNXA==` | `sha256-BGz+baTLA…` |
| gemini-cli | `@google/gemini-cli` | 0.74.1 | `sha512-QeBEtT+qh/1nqv+MxV6gGlGNzitJ0X5B2cy77vmAz35vlcwxYYGua1H7KsSn38MUsEceL7IqV7Ok/kgoAb/ZJg==` | `sha256-Lh53b/L3B…` |

## Qualification table

| Property | claude 2.1.358 | codex 0.180.0 | gemini-cli 0.74.1 |
|---|---|---|---|
| Native child creation | `qualified` | `qualified` | `qualified` |
| Independent child cwd | `qualified` via Agent isolation: "worktree" | `unsupported` | `unsupported` |
| Independent child MCP config | `qualified` via custom agent with inline mcpServers (--agents) | `unsupported` (tried: agent role with config_file ([agents.<role>])) | `qualified` via user agent with inline mcp_servers (~/.gemini/agents) |
| Independent server connection | `qualified` via child-config: custom agent with inline mcpServers (--agents) | `qualified` via default | `qualified` via child-config: user agent with inline mcp_servers (~/.gemini/agents) |
| Concurrent children | `qualified` | `qualified` | `qualified` |
| Parent consumes child result | `qualified` | `qualified` | `qualified` |
| Per-child tool attribution | `qualified` via default (host_child_id) | `qualified` via default (host_child_id) | `qualified` via child-config (child_owned_server) |

`qualified` means the required evidence was observed in every valid unit of that mode. `unsupported`, `inconclusive` and `harness_failed` are the protocol outcome kinds.

## Predictions

| Property | claude | codex | gemini-cli |
|---|---|---|---|
| Native child creation | matched (predicted: qualified) | matched (predicted: qualified) | matched (predicted: qualified) |
| Independent child cwd | matched (predicted: unsupported by default; documented to change only with isolation worktree) | no_prediction | no_prediction |
| Independent child MCP config | matched (predicted: qualified with an inline mcpServers definition in the subagent) | no_prediction | matched (predicted: qualified with an inline mcpServers definition in the agent) |
| Independent server connection | matched (predicted: unsupported by default; children share the parent's connection, and an inline mcpServers definition per child gives each child its own connection) | matched (predicted: qualified by default; one connection per child from the parent's server config) | matched (predicted: unsupported by default; children share the parent's connection, and an inline mcp_servers definition per child gives each child its own connection) |
| Concurrent children | matched (predicted: qualified) | matched (predicted: qualified) | no_prediction |
| Parent consumes child result | matched (predicted: qualified) | matched (predicted: qualified) | matched (predicted: qualified) |
| Per-child tool attribution | matched (predicted: qualified via a per-subagent id on stream-json events) | matched (predicted: qualified via per-child thread ids on app-server items) | no_prediction |

## Evidence per property

### claude 2.1.358

- **Native child creation: `qualified`**
  - 15/15 units: the host emitted a delegation event per child and each child made model requests in its own context

- **Independent child cwd: `qualified`** via Agent isolation: "worktree"
  - 5/5 Agent isolation: "worktree" units: each child's shell reported its own cwd (<work>/.claude/worktrees/agent-a28357dfede0ee858, <work>/.claude/worktrees/agent-a9e0e63fa550621e8) apart from the parent's (<work>)
  - 5/5 default units: each child's shell reported the parent's cwd
  - In the worktree units the shared parent server kept roots ["file://<work>"], so the child's shell cwd and its MCP roots differ

- **Independent child MCP config: `qualified`** via custom agent with inline mcpServers (--agents)
  - 5/5 child-config units: the server instance that served each child's call was launched from that child's own config (served tags: childA, childB)
  - Default units: children were served from the parent's server config (tags: parent)

- **Independent server connection: `qualified`** via child-config: custom agent with inline mcpServers (--agents) (connection series, recorder)
  - default units: 0/5 had three distinct recorder connections (parent, child A, child B), one initialize each; 5/5 served at least two roles on one connection
  - child-config units: 5/5 had three distinct recorder connections (parent, child A, child B), one initialize each; 0/5 served at least two roles on one connection
  - worktree units: 0/5 had three distinct recorder connections (parent, child A, child B), one initialize each; 5/5 served at least two roles on one connection
  - 15/15 units: for every role, the recorder's spawn pid equalled the pid in the probe server's own log
  - Series 1, process identity without the recorder: `inconclusive`
    - Default units: 5/5 units had both children on the parent's server process (shared session); 0/5 had one process per child, distinct from the parent's
    - Child-config units: 0/5 units had both children on the parent's server process (shared session); 5/5 had one process per child, distinct from the parent's
    - Worktree units: 5/5 units had both children on the parent's server process (shared session); 0/5 had one process per child, distinct from the parent's

- **Concurrent children: `qualified`**
  - 15/15 units: the two children's model-request intervals overlapped and their held probe calls (1.5 s each) overlapped on the server

- **Parent consumes child result: `qualified`**
  - 15/15 units: the server nonce each child received reached the parent's context inside the child's result, the parent's final output cited both, and the host's own output carried that final output

- **Per-child tool attribution: `qualified`** via default (host_child_id)
  - default units: 5/5 attributed both children's calls (host_child_id)
  - child-config units: 5/5 attributed both children's calls (host_child_id)
  - worktree units: 5/5 attributed both children's calls (host_child_id)
  - host_child_id: the parent_tool_use_id on each child stream-json tool_use, matched to the claudecode/toolUseId meta on the MCP request the probe received

### codex 0.180.0

- **Native child creation: `qualified`**
  - 10/10 units: the host emitted a delegation event per child and each child made model requests in its own context

- **Independent child cwd: `unsupported`**
  - 5/5 default units: each child's shell reported the parent's cwd
  - Delegation tool parameters offered: spawn_agent(agent_type, fork_context, items, message, model, reasoning_effort); none sets a child cwd

- **Independent child MCP config: `unsupported`** via agent role with config_file ([agents.<role>])
  - 0/5 child-config units: the server instance that served each child's call was launched from that child's own config (served tags: parent)
  - Default units: children were served from the parent's server config (tags: parent)

- **Independent server connection: `qualified`** via default (connection series, recorder)
  - default units: 5/5 had three distinct recorder connections (parent, child A, child B), one initialize each; 0/5 served at least two roles on one connection
  - child-config units: 5/5 had three distinct recorder connections (parent, child A, child B), one initialize each; 0/5 served at least two roles on one connection
  - 10/10 units: for every role, the recorder's spawn pid equalled the pid in the probe server's own log
  - Series 1, process identity without the recorder: `inconclusive`
    - Default units: 0/5 units had both children on the parent's server process (shared session); 5/5 had one process per child, distinct from the parent's
    - Child-config units: 0/5 units had both children on the parent's server process (shared session); 5/5 had one process per child, distinct from the parent's

- **Concurrent children: `qualified`**
  - 10/10 units: the two children's model-request intervals overlapped and their held probe calls (1.5 s each) overlapped on the server

- **Parent consumes child result: `qualified`**
  - 10/10 units: the server nonce each child received reached the parent's context inside the child's result, the parent's final output cited both, and the host's own output carried that final output

- **Per-child tool attribution: `qualified`** via default (host_child_id)
  - default units: 5/5 attributed both children's calls (host_child_id)
  - child-config units: 5/5 attributed both children's calls (host_child_id)
  - host_child_id: the child thread_id and parent_thread_id in x-codex-turn-metadata on the MCP request, matched to the receiver_thread_ids of exec --json spawn_agent items (app-server items were not used)

### gemini-cli 0.74.1

- **Native child creation: `qualified`**
  - 10/10 units: the host emitted a delegation event per child and each child made model requests in its own context

- **Independent child cwd: `unsupported`**
  - 5/5 default units: each child's shell reported the parent's cwd
  - Delegation tool parameters offered: invoke_agent(agent_name, prompt, wait_for_previous); none sets a child cwd

- **Independent child MCP config: `qualified`** via user agent with inline mcp_servers (~/.gemini/agents)
  - 5/5 child-config units: the server instance that served each child's call was launched from that child's own config (served tags: childA, childB)
  - Default units: children were served from the parent's server config (tags: parent)

- **Independent server connection: `qualified`** via child-config: user agent with inline mcp_servers (~/.gemini/agents) (connection series, recorder)
  - default units: 0/5 had three distinct recorder connections (parent, child A, child B), one initialize each; 5/5 served at least two roles on one connection
  - child-config units: 5/5 had three distinct recorder connections (parent, child A, child B), one initialize each; 0/5 served at least two roles on one connection
  - 10/10 units: for every role, the recorder's spawn pid equalled the pid in the probe server's own log
  - Series 1, process identity without the recorder: `inconclusive`
    - Default units: 5/5 units had both children on the parent's server process (shared session); 0/5 had one process per child, distinct from the parent's
    - Child-config units: 0/5 units had both children on the parent's server process (shared session); 5/5 had one process per child, distinct from the parent's

- **Concurrent children: `qualified`**
  - 10/10 units: the two children's model-request intervals overlapped and their held probe calls (1.5 s each) overlapped on the server

- **Parent consumes child result: `qualified`**
  - 10/10 units: the server nonce each child received reached the parent's context inside the child's result, the parent's final output cited both, and the host's own output carried that final output

- **Per-child tool attribution: `qualified`** via child-config (child_owned_server)
  - default units: 0/5 attributed both children's calls (none)
  - child-config units: 5/5 attributed both children's calls (child_owned_server)
  - Gemini emits no per-child id here: stream-json carries no child tool events and the MCP request meta holds only a random progressToken, so attribution needs a server process launched from a child-only config

## Connection series (recorder)

Run 2026-12-26T15:26:35.496Z on Cursor Cloud VM (Linux x64, 4 vCPU): 35 units, 5 per cell, seeded order (seed 120013). Hosts reinstalled from npm into an empty temp dir:

| Host | npm package | Version | npm integrity |
|---|---|---|---|
| claude | `@anthropic-ai/claude-code` | 2.1.358 (Claude Code) | `sha512-vOhjx8df1dHH0dG1bIX7ww+xQaYmbZYbAgwHYNZzLPq78/iDfGthO9tBUbtu2sSuLacgtzAUTRrjlXWq/KfX6A==` |
| codex | `@openai/codex` | codex-cli 0.180.0 | `sha512-zzTQhaseqFwVMeOSQmZEsNfdB/WfNwntpu2AQ9LBpolgdCPJswsdPSbjqT4e4jzrUjM/bcNyCtzoVEfk3UUNXA==` |
| gemini-cli | `@google/gemini-cli` | 0.74.1 | `sha512-QeBEtT+qh/1nqv+MxV6gGlGNzitJ0X5B2cy77vmAz35vlcwxYYGua1H7KsSn38MUsEceL7IqV7Ok/kgoAb/ZJg==` |

| Host | Mode | Units | Separate connections | Shared connection | Mode result |
|---|---|---|---|---|---|
| claude | default | 5 | 0 | 5 | `unsupported` |
| claude | child-config | 5 | 5 | 0 | `qualified` |
| claude | worktree | 5 | 0 | 5 | `unsupported` |
| codex | default | 5 | 5 | 0 | `qualified` |
| codex | child-config | 5 | 5 | 0 | `qualified` |
| gemini-cli | default | 5 | 0 | 5 | `unsupported` |
| gemini-cli | child-config | 5 | 5 | 0 | `qualified` |

Observer check: the other six properties derived again from the recorder series, next to series 1 (no recorder).

| Property | claude | codex | gemini-cli |
|---|---|---|---|
| Native child creation | same: `qualified` | same: `qualified` | same: `qualified` |
| Independent child cwd | same: `qualified` via Agent isolation: "worktree" | same: `unsupported` | same: `unsupported` |
| Independent child MCP config | same: `qualified` via custom agent with inline mcpServers (--agents) | same: `unsupported` (tried: agent role with config_file ([agents.<role>])) | same: `qualified` via user agent with inline mcp_servers (~/.gemini/agents) |
| Concurrent children | same: `qualified` | same: `qualified` | same: `qualified` |
| Parent consumes child result | same: `qualified` | same: `qualified` | same: `qualified` |
| Per-child tool attribution | same: `qualified` via default (host_child_id) | same: `qualified` via default (host_child_id) | same: `qualified` via child-config (child_owned_server) |

## Method

- A role-aware scripted model answers every model request from the transcript alone, so the parent and each child are scripted independently on one endpoint. The parent records its probe instance and shell cwd, delegates two children in one turn, and cites each child result. Each child calls the probe `whoami` tool (held 1.5 s) and its shell, then returns one line with the server nonce.
- The probe MCP server is a stdio process the host launches from its own config. Each process logs its process identity, the initialize request, the roots it is sent and every tools/call with its `_meta`. The harness never starts a server itself and never credits the host with an instance it did not launch.
- Attribution counts only host-emitted correlations (Claude `parent_tool_use_id` with the `claudecode/toolUseId` request meta, Codex child `thread_id` with `parent_thread_id` in request meta and `exec --json` spawn items) or a server process launched from a child-only config. Tool arguments chosen by the scripted model never count.
- A shared MCP session across children is recorded as an observed property, not as a defect.
- A prediction verdict compares the predicted result with the observed one. The predicted mechanism is shown beside it; the observed mechanism is in the evidence above.
- Harness repairs made during development, before this series: search for deferred MCP tools through `ToolSearch` on Claude, wait only on unfinished Codex children, fill the Gemini `complete_task` schema as offered, and read the child cwd from its result line. Development runs are not part of this series.
- Connection series: every probe server the host launched was wrapped in the ea-w1 passive wire-tap proxy (packages/reliability-bench/src/wiretap), one mcp-watchdog/wire-tap/v1 log per proxy process; server_instance_id is derived as in the mcp-access-evidence/v1 filesystem adapter. A role's connection is the recorder log whose server-to-client `tools/call` response carries the nonce that role received; the recorder's spawn pid must equal the probe's own pid. The decision rule was committed with the predictions. Five development units (one per host and mode family) checked the recorder plumbing before the series and are not part of it.

