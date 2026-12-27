/**
 * The report's `index.html`: one self-contained page on the shared design
 * tokens, with the trace replay and evidence inspector. No network: inline
 * CSS and script, data embedded, and a Content-Security-Policy meta tag that
 * allows nothing else. Fonts fall back to the system stack.
 */

import { code, esc, int } from '../design/html';
import { REPLAY_CSS, REPLAY_SCRIPT, renderReplay, type ReplayEvent } from '../design/replay';
import { STATUS_ROLES, TOKENS_CSS, roleLegend, roleTag, type StatusRole } from '../design/tokens';
import type {
  ConnectionVerdict,
  ReportFinding,
  ReportInput,
  ReportProfile,
  ReportSummary,
  TraceEvent,
} from './schema';

export const REPORT_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:";

export interface RenderModel {
  readonly input: ReportInput;
  readonly summary: ReportSummary;
  readonly profile: ReportProfile;
}

const VERDICT_ROLE: Readonly<Record<ConnectionVerdict, StatusRole>> = {
  failing: 'failed',
  attention: 'changed',
  inconclusive: 'unknown',
  ok: 'verified',
};
const VERDICT_TEXT: Readonly<Record<ConnectionVerdict, string>> = {
  failing: 'Failing',
  attention: 'Needs attention',
  inconclusive: 'Inconclusive',
  ok: 'Holds',
};

function findingRole(f: ReportFinding): StatusRole {
  if (f.severity === 'failing') return 'failed';
  if (f.severity === 'ok') return 'verified';
  return f.status === 'indeterminate' ? 'unknown' : 'changed';
}

const PROFILE_TEXT: Readonly<Record<ReportProfile, string>> = {
  local: 'Local: full frames, for this machine only. Credentials are always redacted.',
  share:
    'Share: home, workspace and temp paths are labels; frame bodies other than metadata calls are digests.',
  public:
    'Public: as share, plus hostnames, process ids and machine ids as ordinals, and times to the minute.',
};

const PAGE_CSS = `
main{max-width:1180px;margin:0 auto;padding:32px 24px 64px}
header.top{border-bottom:1px solid var(--line);padding-bottom:16px;margin-bottom:24px}
header.top h1{font-size:28px;margin:0 0 6px}
.meta{color:var(--muted);font-size:14px;margin:0}
section{margin:0 0 36px}
section h2{font-size:20px;margin:0 0 12px}
.verdict{display:flex;gap:12px;align-items:center;font-size:18px;margin:0 0 8px}
.verdict .tag{font-size:14px;line-height:26px;padding:0 10px}
table{border-collapse:collapse;width:100%;font-size:14px;background:var(--panel)}
th,td{text-align:left;padding:8px 10px;border-bottom:1px solid var(--line2);vertical-align:top}
th{font-weight:600;color:var(--ink2);background:var(--paper)}
.findings{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:10px}
.findings li{background:var(--panel);border:1px solid var(--line2);border-radius:5px;padding:12px 14px}
.findings .head{display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin-bottom:4px}
.findings .kind{font:12.5px var(--mono);color:var(--muted)}
.findings .fev{font-size:13px;color:var(--ink2);margin:6px 0 0}
.lim{font-size:13px;color:var(--muted);margin:4px 0 0}
pre.cmd{background:var(--graphite);color:var(--c-text);padding:12px 14px;border-radius:5px;overflow:auto}
footer{color:var(--muted);font-size:13px;border-top:1px solid var(--line);padding-top:12px}
`;

function verdictSection(m: RenderModel): string {
  const s = m.summary;
  const by = s.findings.by_severity;
  const rows = s.connections
    .map(
      (c) =>
        `<tr><td>${esc(c.label)}</td><td>${roleTag(VERDICT_ROLE[c.verdict], VERDICT_TEXT[c.verdict])}</td><td>${c.evidence_scope === 'session' ? (c.through_catalog_guard ? 'Recorded host session, through Catalog Guard' : 'Recorded host session') : 'Watchdog probe'}</td><td>${esc(c.transport)}</td><td>${int(c.findings.failing)}</td><td>${int(c.findings.attention)}</td><td>${int(c.findings.ok)}</td></tr>`,
    )
    .join('');
  return `<section id="verdict" aria-labelledby="verdict-h"><h2 id="verdict-h">Verdict</h2>
<p class="verdict">${roleTag(VERDICT_ROLE[s.verdict], VERDICT_TEXT[s.verdict])} <span>${int(by.failing)} failing, ${int(by.attention)} needing attention and ${int(by.ok)} holding, across ${int(s.coverage.connections)} ${s.coverage.connections === 1 ? 'connection' : 'connections'}.</span></p>
<table><thead><tr><th scope="col">Connection</th><th scope="col">Verdict</th><th scope="col">Evidence</th><th scope="col">Transport</th><th scope="col">Failing</th><th scope="col">Attention</th><th scope="col">Holds</th></tr></thead><tbody>${rows}</tbody></table>
${roleLegend({ verified: 'holds', changed: 'changed or superseded', failed: 'failing', unknown: 'the evidence cannot settle it' })}
</section>`;
}

const SEVERITY_ORDER = { failing: 0, attention: 1, ok: 2 } as const;

function findingsSection(m: RenderModel): string {
  const findings = [...m.input.findings].sort(
    (a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity],
  );
  if (findings.length === 0) {
    return `<section id="findings"><h2>Findings</h2><p>No findings: nothing in the evidence judged an access or a boundary.</p></section>`;
  }
  const items = findings
    .map((f) => {
      const evidence =
        f.evidence.length > 0
          ? `<p class="fev">Evidence: ${f.evidence.map((id) => `<a href="#obs-${esc(id)}">${esc(id)}</a>`).join(', ')}</p>`
          : '';
      const limits =
        f.limitations.length > 0
          ? `<p class="lim">Limits: ${esc(f.limitations.join('; '))}</p>`
          : '';
      return `<li id="finding-${esc(f.id)}"><div class="head">${roleTag(findingRole(f), STATUS_ROLES[findingRole(f)].label)}<span class="kind">${esc(f.kind)} · ${esc(f.status)} · ${esc(f.connection)}</span></div><div>${esc(f.statement)}</div>${evidence}${limits}</li>`;
    })
    .join('');
  return `<section id="findings" aria-labelledby="findings-h"><h2 id="findings-h">Findings</h2><ul class="findings">${items}</ul></section>`;
}

function eventRole(e: TraceEvent, roles: ReadonlyMap<string, StatusRole>): StatusRole | null {
  if (e.type === 'error' || e.type === 'spawn_error' || e.type === 'log_gap') return 'failed';
  return roles.get(`${e.connection}#${e.record}`) ?? null;
}

const STEP: Readonly<Record<TraceEvent['dir'], string>> = {
  c2s: 'Host request',
  s2c: 'Server response',
  stderr: 'Server stderr',
  lifecycle: 'Lifecycle',
};

function replaySection(m: RenderModel): string {
  const { input } = m;
  if (input.trace.events.length === 0) return '';
  const decisive = new Map<string, { role: StatusRole; statement: string }>();
  const rank: Record<StatusRole, number> = { failed: 3, changed: 2, unknown: 1, verified: 0 };
  for (const f of input.findings) {
    const role = findingRole(f);
    for (const id of f.evidence) {
      const o = input.observations.find((x) => x.id === id && x.connection === f.connection);
      if (!o) continue;
      for (const rec of [o.record, o.fields.response_record]) {
        if (typeof rec !== 'number') continue;
        const key = `${o.connection}#${rec}`;
        const prev = decisive.get(key);
        if (!prev || rank[role] > rank[prev.role])
          decisive.set(key, { role, statement: f.statement });
      }
    }
  }
  const roles = new Map([...decisive].map(([k, v]) => [k, v.role]));
  const lanes = input.trace.lanes.map((l) => ({ id: l.id, label: l.label, short: l.label }));
  const traces = input.connections.map((c) => {
    const own = input.trace.events.filter((e) => e.connection === c.id);
    const events: ReplayEvent[] = own.map((e, n) => ({
      n,
      atMs: e.t_ms,
      from: e.dir === 'c2s' ? 'host' : c.id,
      to: e.dir === 'c2s' ? c.id : e.dir === 's2c' ? 'host' : null,
      label: e.label,
      role: eventRole(e, roles),
      category: e.dir === 'c2s' || e.dir === 's2c' ? 'frames' : e.dir,
      marker: e.latency_ms === null ? null : `${e.latency_ms} ms`,
      actor: e.dir === 'c2s',
      instrument: 'Wire tap: passive stdio recorder between the host and this server',
      fields: [
        ['record', String(e.record)],
        ['direction', e.dir],
        ['type', e.type],
        ...(e.method ? [['method', e.method] as const] : []),
        ...(e.tool ? [['tool', e.tool] as const] : []),
        ...(e.request_id !== null ? [['request id', String(e.request_id)] as const] : []),
        ...(e.latency_ms !== null ? [['latency', `${e.latency_ms} ms`] as const] : []),
        ...(e.body_digest
          ? [['body', `${e.body_digest.bytes} bytes, ${e.body_digest.sha256}`] as const]
          : []),
      ],
      raw: e.body ?? e.body_digest ?? null,
      attribution: {
        basis: 'observed',
        text: `Recorded on the ${c.label} connection by the wire tap.`,
      },
    }));
    const key = events.filter((e) => e.role !== null && e.role !== 'verified');
    const guideEvents = (key.length > 0 ? key : events).slice(0, 8);
    return {
      id: c.id,
      label: c.label,
      short: c.label,
      guide: guideEvents.map((e) => ({
        n: e.n,
        step: STEP[own[e.n]!.dir],
        caption: decisive.get(`${c.id}#${own[e.n]!.record}`)?.statement ?? '',
      })),
      events,
    };
  });
  return `<section id="trace" aria-labelledby="trace-h"><h2 id="trace-h">Trace</h2>
<p class="prose">Every recorded frame, stderr line and lifecycle record, per connection. Guided mode steps through the events the findings rest on; full trace shows everything.</p>
${renderReplay({
  id: 'replay',
  inspectorId: 'replay-inspector',
  hashKey: 'ev',
  ariaLabel: 'Connections',
  lanes,
  categories: ['frames', 'stderr', 'lifecycle'],
  traces,
  focus: { role: 'failed', label: 'Next failure', key: 'f' },
})}</section>`;
}

function observationsSection(m: RenderModel): string {
  if (m.input.observations.length === 0) return '';
  const rows = m.input.observations
    .map(
      (o) =>
        `<tr id="obs-${esc(o.id)}"><td>${code(o.id)}</td><td>${esc(o.connection)}</td><td>${o.record ?? '–'}</td><td>${esc(o.statement)}</td></tr>`,
    )
    .join('');
  return `<section id="observations" aria-labelledby="obs-h"><h2 id="obs-h">Observations</h2>
<table><thead><tr><th scope="col">Id</th><th scope="col">Connection</th><th scope="col">Record</th><th scope="col">Statement</th></tr></thead><tbody>${rows}</tbody></table></section>`;
}

function environmentSection(m: RenderModel): string {
  const env = m.input.environment;
  const rows = env.connections
    .map(
      (c) =>
        `<tr><td>${esc(c.id)}</td><td>${c.command ? code([c.command, ...c.args].join(' ')) : '–'}</td><td>${c.env_names.length > 0 ? esc(c.env_names.join(', ')) : 'none'}</td><td>${esc(c.negotiated_protocol_version ?? 'unknown')}</td></tr>`,
    )
    .join('');
  return `<section id="environment" aria-labelledby="env-h"><h2 id="env-h">Environment</h2>
<p class="meta">${esc(env.platform)} ${esc(env.arch)} · Node ${esc(env.node)} · ${esc(m.input.generator.name)} ${esc(m.input.generator.version)}</p>
<table><thead><tr><th scope="col">Connection</th><th scope="col">Server command</th><th scope="col">Env var names (values never recorded)</th><th scope="col">Protocol</th></tr></thead><tbody>${rows}</tbody></table></section>`;
}

function reproductionSection(m: RenderModel): string {
  const r = m.input.reproduction;
  return `<section id="reproduce" aria-labelledby="repro-h"><h2 id="repro-h">Reproduce</h2>
<pre class="cmd">${esc(r.commands.join('\n'))}</pre>
<ul>${r.notes.map((n) => `<li>${esc(n)}</li>`).join('')}</ul></section>`;
}

export function renderReportHtml(m: RenderModel): string {
  const { input } = m;
  const replay = replaySection(m);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${REPORT_CSP}">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="generator" content="${esc(input.generator.name)} ${esc(input.generator.version)}">
<title>${esc(input.title)}</title>
<style>${TOKENS_CSS}${PAGE_CSS}${replay ? REPLAY_CSS : ''}</style>
</head>
<body>
<main>
<header class="top"><h1>${esc(input.title)}</h1>
<p class="meta">${esc(input.kind)} · ${esc(input.created_at)} · ${esc(PROFILE_TEXT[m.profile])}</p></header>
${verdictSection(m)}
${findingsSection(m)}
${replay}
${observationsSection(m)}
${environmentSection(m)}
${reproductionSection(m)}
<footer>File sizes and sha256 digests of every file in this report are in <code>manifest.json</code>.</footer>
</main>
${replay ? `<script>${REPLAY_SCRIPT}</script>` : ''}
</body>
</html>
`;
}
