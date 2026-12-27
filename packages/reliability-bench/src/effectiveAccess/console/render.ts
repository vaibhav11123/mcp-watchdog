/**
 * HTML for the investigation console. Importable without the vscode module.
 *
 * One standalone file with inline style and script, no external requests.
 * Every value comes from the console model; this module only lays it out.
 */

import { REPOSITORY_URL, type InputRecord } from './evidence';
import { HOST_NAMES, type ConsoleModel, type MatrixCell } from './model';
import { LANES, type CaptureTrace, type TraceEvent } from './trace';

export interface DownloadEntry {
  readonly rel: string;
  readonly href: string;
  readonly title: string;
  readonly bytes: number;
}

/** The committed reproduce.sh the page offers; `commit` is null until that exact script is committed. */
export interface ReproductionRef {
  readonly commit: string | null;
  readonly path: string;
  readonly sha256: string;
}

export function reproductionPermalink(ref: ReproductionRef): string | null {
  return ref.commit ? `${REPOSITORY_URL}/blob/${ref.commit}/${ref.path}` : null;
}

function esc(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function code(text: string): string {
  return `<code>${esc(text)}</code>`;
}

function kb(bytes: number): string {
  return bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KB`;
}

function pct(n: number, d: number): string {
  return d === 0 ? '0%' : `${Math.round((n / d) * 1000) / 10}%`;
}

function scriptJson(value: unknown): string {
  return JSON.stringify(value).replace(/</g, '\\u003c').replace(/>/g, '\\u003e');
}

const COUNT_WORDS = ['no', 'one', 'two', 'three', 'four', 'five', 'six'];

const OUTCOME_LABEL: Record<string, string> = {
  completed: 'completed',
  experiment_failed: 'failure reproduced',
  hypothesis_refuted: 'prediction refuted',
  inconclusive: 'inconclusive',
  unsupported: 'unsupported',
  harness_failed: 'harness failed',
  no_prediction: 'no prediction',
  pending: 'pending',
  mechanism_demonstration: 'mechanism demonstration',
};

function outcomeChip(outcome: string): string {
  return `<span class="chip o-${esc(outcome.replace(/_/g, '-'))}">${esc(OUTCOME_LABEL[outcome] ?? outcome)}</span>`;
}

const CSS = `
:root{--ink:#111111;--ink2:#3d3d3d;--muted:#5f5f5f;--line:#e3e3df;--bg:#f7f7f5;--panel:#ffffff;--red:#b00020;--redbg:#fdecee;--green:#1d6b3a;--greenbg:#e8f3ec;--amber:#8a5a00;--amberbg:#fff4de;--blue:#0b57d0;--mono:ui-monospace,SFMono-Regular,Menlo,Consolas,"DejaVu Sans Mono",monospace;--sans:system-ui,-apple-system,"Segoe UI",Roboto,"DejaVu Sans",sans-serif}
*{box-sizing:border-box}
html{scroll-behavior:smooth}
body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.5 var(--sans)}
a{color:var(--blue)}
code,pre{font-family:var(--mono);font-size:12.5px}
.top{position:sticky;top:0;z-index:5;background:var(--ink);color:#fff;height:44px;display:flex;align-items:center;gap:24px;padding:0 32px}
.top .brand{font-weight:700;letter-spacing:.01em;white-space:nowrap}
.top .brand span{font-weight:400;opacity:.75}
.top nav{display:flex;gap:4px;margin-left:auto;overflow-x:auto}
.top nav a{color:#fff;opacity:.8;text-decoration:none;padding:12px 10px;font-size:13.5px;white-space:nowrap;min-height:44px;display:inline-flex;align-items:center}
.top nav a:hover,.top nav a:focus-visible{opacity:1;text-decoration:underline}
main{max-width:1240px;margin:0 auto;padding:0 32px 64px}
section{padding:40px 0 8px;border-bottom:1px solid var(--line)}
section:last-of-type{border-bottom:0}
.hero{padding:18px 0 22px}
.hero h1{font-size:30px;line-height:1.18;margin:0 0 10px;max-width:1080px;letter-spacing:-.01em}
.hero .lede{margin:0 0 16px;max-width:1080px;color:var(--ink2);font-size:15px}
.cards{display:grid;grid-template-columns:repeat(3,1fr);gap:14px}
.card{background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:14px 16px;border-top:4px solid var(--green)}
.card.returned{border-top-color:var(--red)}
.card .who{display:flex;justify-content:space-between;align-items:baseline;gap:8px}
.card .who b{font-size:16px}
.card .who span{font-family:var(--mono);font-size:12.5px;color:var(--muted)}
.card .verdict{font-size:22px;font-weight:700;margin:4px 0 2px}
.card.returned .verdict{color:var(--red)}
.card.denied .verdict{color:var(--green)}
.card .n{font-size:13px;color:var(--muted)}
.card .scope{font-size:12px;color:var(--muted);margin-bottom:8px}
.card dl{display:grid;grid-template-columns:auto 1fr;gap:2px 10px;margin:0;font-size:13px}
.card dt{color:var(--muted)}
.card dd{margin:0;font-family:var(--mono);font-size:12.5px}
.stats{display:flex;gap:28px;margin:14px 0 6px;flex-wrap:wrap}
.stats div{display:flex;align-items:baseline;gap:8px}
.stats b{font-size:22px}
.stats span{color:var(--muted);font-size:13.5px}
.caveat{font-size:13px;color:var(--muted);margin:6px 0 12px}
[data-reproduction] code{overflow-wrap:anywhere}
.actions{display:flex;gap:10px;flex-wrap:wrap}
.btn{display:inline-flex;align-items:center;min-height:44px;padding:0 18px;border-radius:8px;border:1px solid var(--ink);background:var(--ink);color:#fff;text-decoration:none;font-weight:600;font-size:14px;cursor:pointer;font-family:var(--sans)}
.btn.ghost{background:transparent;color:var(--ink)}
.btn:focus-visible,button:focus-visible,summary:focus-visible{outline:3px solid var(--blue);outline-offset:2px}
h2{font-size:22px;margin:0 0 6px}
h2 .num{color:var(--muted);font-weight:400;margin-right:8px}
h3{font-size:16px;margin:26px 0 8px}
.sub{color:var(--ink2);margin:0 0 16px;max-width:980px}
.grid2{display:grid;grid-template-columns:1fr 1fr;gap:18px}
.grid2>*,.trace>*,.cards>*{min-width:0}
.panel{background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:14px 16px}
.scroll{overflow-x:auto}
table{border-collapse:collapse;width:100%;background:var(--panel);font-size:13px}
th,td{border-bottom:1px solid var(--line);padding:6px 8px;text-align:left;vertical-align:top}
th{font-weight:600;color:var(--ink2);background:#fbfbfa;position:sticky;top:0}
td.m,th.m{font-family:var(--mono);font-size:12px}
.chip{display:inline-block;padding:1px 8px;border-radius:999px;font-size:12px;font-weight:600;white-space:nowrap;background:#efefec;color:var(--ink2)}
.chip.o-experiment-failed,.chip.bad{background:var(--redbg);color:var(--red)}
.chip.o-hypothesis-refuted,.chip.warn{background:var(--amberbg);color:var(--amber)}
.chip.o-completed,.chip.good{background:var(--greenbg);color:var(--green)}
.chip.o-unsupported,.chip.o-pending,.chip.o-no-prediction{background:#eef1f6;color:#3a4a63}
.read{font-weight:600}
.read.allowed{color:var(--red)}
.read.denied{color:var(--green)}
.legend{display:flex;gap:16px;flex-wrap:wrap;font-size:12.5px;color:var(--muted);margin:8px 0}
.tabs{display:flex;gap:6px;flex-wrap:wrap;margin:6px 0 12px}
.tabs button{min-height:44px;padding:0 14px;border-radius:8px;border:1px solid var(--line);background:var(--panel);cursor:pointer;font:600 13.5px var(--sans);color:var(--ink)}
.tabs button[aria-selected=true]{background:var(--ink);color:#fff;border-color:var(--ink)}
.trace{display:grid;grid-template-columns:minmax(0,1fr) 400px;gap:16px;align-items:start}
.capture-head{display:flex;gap:12px;flex-wrap:wrap;align-items:baseline;margin-bottom:8px}
.capture-head .headline{font-weight:600}
.capture-head .headline.bad{color:var(--red)}
.capture-head .headline.good{color:var(--green)}
.bounds{display:flex;gap:10px;flex-wrap:wrap;margin:0 0 10px;font-size:12.5px}
.bounds div{background:var(--panel);border:1px solid var(--line);border-radius:8px;padding:6px 10px}
.bounds b{margin-right:6px}
.events{position:relative;background:var(--panel);border:1px solid var(--line);border-radius:10px;max-height:560px;overflow:auto}
.lanes,.ev{display:grid;grid-template-columns:72px 216px minmax(0,1fr);align-items:center}
.lanes{position:sticky;top:0;background:#fbfbfa;border-bottom:1px solid var(--line);z-index:1;font-size:11px;color:var(--muted);height:64px;overflow:hidden}
.lanes .cols{display:grid;grid-template-columns:repeat(6,36px);height:100%}
.lanes .cols span{writing-mode:vertical-rl;transform:rotate(180deg);text-align:left;padding:4px 0;font-weight:600;line-height:36px;white-space:nowrap;font-size:10.5px}
.ev{width:100%;border:0;border-bottom:1px solid #f0f0ed;background:transparent;text-align:left;cursor:pointer;min-height:30px;padding:0;font:13px var(--sans);color:var(--ink)}
.ev:hover{background:#f6f8fc}
.ev[aria-current=true]{background:#e9f0fd}
.ev .t{font-family:var(--mono);font-size:11.5px;color:var(--muted);padding-left:8px}
.strip{position:relative;height:30px;background-image:repeating-linear-gradient(90deg,transparent 0 17px,#d6d6d2 17px 18px,transparent 18px 36px)}
.strip .dot{position:absolute;top:10px;width:10px;height:10px;border-radius:50%;background:var(--ink2);margin-left:13px}
.strip .bar{position:absolute;top:14px;height:2px;background:var(--ink2)}
.strip .bar.inferred{background:repeating-linear-gradient(90deg,var(--ink2) 0 4px,transparent 4px 7px)}
.strip .bar::after{content:"";position:absolute;top:-4px;border:5px solid transparent}
.strip .bar.r::after{right:-6px;border-left-color:var(--ink2)}
.strip .bar.l::after{left:-6px;border-right-color:var(--ink2)}
.ev.model .strip .dot{background:var(--blue)}
.ev.boundary .strip .dot{background:var(--amber);border-radius:2px}
.ev.violation .strip .bar,.ev.violation .strip .dot{background:var(--red)}
.ev.violation .strip .bar.r::after{border-left-color:var(--red)}
.ev.violation .strip .bar.l::after{border-right-color:var(--red)}
.ev .lbl{padding:4px 10px 4px 8px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ev.violation .lbl{color:var(--red);font-weight:600}
.ev.denied .lbl{color:var(--green)}
.ev.boundary .lbl{color:var(--amber);font-weight:600}
.rev{font-family:var(--mono);font-size:11px;color:var(--muted);margin-left:6px}
.inspector{position:sticky;top:56px;background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:12px 14px}
.inspector .nav{display:flex;gap:8px;margin-bottom:10px;align-items:center}
.inspector .nav button{min-height:44px;min-width:44px;border:1px solid var(--line);background:var(--panel);border-radius:8px;cursor:pointer;font:600 14px var(--sans)}
.inspector .pos{font-family:var(--mono);font-size:12px;color:var(--muted);margin-left:auto}
.inspector dl{display:grid;grid-template-columns:96px 1fr;gap:4px 8px;margin:0 0 10px;font-size:12.5px}
.inspector dt{color:var(--muted)}
.inspector dd{margin:0;word-break:break-word}
.inspector pre{max-height:300px;overflow:auto;background:#f6f6f4;border-radius:8px;padding:10px;margin:0;white-space:pre-wrap;word-break:break-word}
.basis{font-weight:600}
.basis.observed{color:var(--green)}
.basis.inferred{color:var(--amber)}
.drift{display:flex;gap:10px;flex-wrap:wrap;align-items:stretch;margin:10px 0}
.drift .obs{background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:10px 12px;flex:1 1 0;min-width:120px}
.drift .obs.bad{border-color:var(--red)}
.drift .ev2{align-self:center;font-size:12.5px;color:var(--amber);font-weight:600;flex:0 0 200px}
.drift .obs .r{font-family:var(--mono);font-size:12px;color:var(--muted)}
.statements{margin:0;padding-left:18px;font-size:13px}
.statements li{margin:2px 0}
.statements li.bad{color:var(--red)}
.steps{counter-reset:s;list-style:none;padding:0;margin:0}
.steps li{counter-increment:s;background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:12px 16px;margin:0 0 12px}
.steps li h3{margin:0 0 4px}
.steps li h3::before{content:counter(s) ". ";color:var(--muted)}
.steps .needs{color:var(--muted);font-size:13px;margin:0 0 8px}
.cmd{position:relative}
.cmd pre{background:#141414;color:#f3f3f3;border-radius:8px;padding:12px 14px;margin:0;overflow-x:auto;white-space:pre}
.cmd button{position:absolute;top:6px;right:6px;min-height:32px;padding:0 10px;border-radius:6px;border:1px solid #444;background:#2a2a2a;color:#fff;cursor:pointer;font:12px var(--sans)}
.expect{font-size:13px;margin:8px 0 0}
details.appendix{background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:0 16px;margin:0 0 12px}
details.appendix>summary{cursor:pointer;min-height:48px;display:flex;align-items:center;font-weight:600}
.filters{display:flex;gap:6px;flex-wrap:wrap;margin:6px 0 10px}
.filters button{min-height:44px;padding:0 12px;border-radius:8px;border:1px solid var(--line);background:var(--panel);cursor:pointer;font:600 13px var(--sans)}
.filters button[aria-pressed=true]{background:var(--ink);color:#fff;border-color:var(--ink)}
.count{font-size:13px;color:var(--muted)}
.dl{display:grid;grid-template-columns:repeat(3,1fr);gap:10px}
.dl a{display:block;background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:10px 14px;text-decoration:none;color:var(--ink);min-height:44px}
.dl a b{display:block;color:var(--blue)}
.dl a span{font-size:12.5px;color:var(--muted)}
footer{max-width:1240px;margin:0 auto;padding:16px 32px 48px;color:var(--muted);font-size:13px}
@media (max-width:900px){
  .cards,.grid2,.dl{grid-template-columns:1fr}
  .trace{grid-template-columns:1fr}
  .inspector{position:static}
  .top nav{display:none}
  main{padding:0 16px 48px}
  .hero h1{font-size:24px}
  .lanes{display:none}
  .ev{grid-template-columns:64px minmax(0,1fr);border:1px solid var(--line);border-radius:8px;margin:6px;width:calc(100% - 12px)}
  .ev .strip{display:none}
  .ev .lbl{white-space:normal}
}
`;

const SCRIPT = `
(() => {
  const data = JSON.parse(document.getElementById('trace-data').textContent);
  const tabs = document.querySelectorAll('#trace [role=tab]');
  const panels = document.querySelectorAll('#trace [role=tabpanel]');
  const insp = document.getElementById('inspector');
  let current = data.captures[0].id;
  let index = 0;
  const field = (name) => insp.querySelector('[data-f=' + name + ']');
  function show(captureId, i, focus) {
    const capture = data.captures.find((c) => c.id === captureId);
    const events = capture.events;
    index = Math.max(0, Math.min(events.length - 1, i));
    const e = events[index];
    document.querySelectorAll('#trace .ev[aria-current=true]').forEach((b) => b.removeAttribute('aria-current'));
    const row = document.querySelector('#trace .ev[data-capture="' + captureId + '"][data-n="' + index + '"]');
    if (row) {
      row.setAttribute('aria-current', 'true');
      const box = row.closest('.events');
      const top = row.offsetTop;
      if (top < box.scrollTop + 64 || top + row.offsetHeight > box.scrollTop + box.clientHeight) {
        box.scrollTop = Math.max(0, top - box.clientHeight / 2);
      }
      if (focus) row.focus({ preventScroll: true });
    }
    field('pos').textContent = (index + 1) + ' / ' + events.length;
    field('label').textContent = e.label;
    field('time').textContent = '+' + (e.atMs / 1000).toFixed(3) + ' s';
    field('source').textContent = e.source === 'recorder' ? 'wire-tap recorder (measured, monotonic clock)' : 'scripted model log (measured, model server clock)';
    field('lanes').textContent = data.lanes[e.from] + (e.to ? ' \\u2192 ' + data.lanes[e.to] : '');
    const a = field('attribution');
    if (e.attribution) {
      a.innerHTML = '';
      const s = document.createElement('span');
      s.className = 'basis ' + e.attribution.basis;
      s.textContent = e.attribution.basis;
      a.append(s, document.createTextNode(' \\u00b7 ' + data.lanes[e.attribution.agent] + '. ' + capture.attributionNote));
    } else {
      a.textContent = '\\u2014';
    }
    field('revision').textContent = e.revision === null ? '\\u2014' : 'revision ' + e.revision;
    field('statement').textContent = e.statement || '\\u2014';
    field('detail').textContent = JSON.stringify(e.detail, null, 2);
  }
  function select(id) {
    current = id;
    tabs.forEach((t) => t.setAttribute('aria-selected', String(t.dataset.capture === id)));
    panels.forEach((p) => { p.hidden = p.dataset.capture !== id; });
    const capture = data.captures.find((c) => c.id === id);
    show(id, capture.firstFinding);
  }
  tabs.forEach((t) => t.addEventListener('click', () => select(t.dataset.capture)));
  document.querySelectorAll('#trace .ev').forEach((b) => b.addEventListener('click', () => show(b.dataset.capture, Number(b.dataset.n))));
  document.querySelectorAll('#inspector [data-go]').forEach((b) => b.addEventListener('click', () => show(current, index + Number(b.dataset.go))));
  document.getElementById('trace').addEventListener('keydown', (ev) => {
    if (ev.key === 'ArrowRight' || ev.key === 'ArrowDown') { ev.preventDefault(); show(current, index + 1, true); }
    if (ev.key === 'ArrowLeft' || ev.key === 'ArrowUp') { ev.preventDefault(); show(current, index - 1, true); }
  });
  select(current);

  document.querySelectorAll('[data-filter-group]').forEach((group) => {
    const target = document.getElementById(group.dataset.filterGroup);
    const count = document.querySelector('[data-filter-count="' + group.dataset.filterGroup + '"]');
    group.querySelectorAll('button').forEach((b) => b.addEventListener('click', () => {
      group.querySelectorAll('button').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
      let shown = 0;
      target.querySelectorAll('tbody tr').forEach((tr) => {
        const on = b.dataset.value === 'all' || tr.dataset.outcome === b.dataset.value;
        tr.hidden = !on;
        if (on) shown++;
      });
      count.textContent = shown + ' shown';
    }));
  });

  document.querySelectorAll('.cmd button').forEach((b) => b.addEventListener('click', () => {
    const text = b.parentElement.querySelector('pre').textContent;
    const done = () => { b.textContent = 'Copied'; setTimeout(() => { b.textContent = 'Copy'; }, 1200); };
    if (navigator.clipboard) navigator.clipboard.writeText(text).then(done, () => {});
  }));
})();
`;

function laneIndex(id: string): number {
  return LANES.findIndex((l) => l.id === id);
}

function strip(e: TraceEvent): string {
  const from = laneIndex(e.from);
  if (e.to === null) {
    return `<span class="strip"><span class="dot" style="left:${from * 36}px"></span></span>`;
  }
  const to = laneIndex(e.to);
  const left = Math.min(from, to) * 36 + 18;
  const width = Math.abs(to - from) * 36;
  const dir = to > from ? 'r' : 'l';
  const inferred = e.attribution?.basis === 'inferred' ? ' inferred' : '';
  return `<span class="strip"><span class="bar ${dir}${inferred}" style="left:${left}px;width:${width}px"></span></span>`;
}

function captureFirstFinding(c: CaptureTrace): number {
  const hit = c.events.find((e) => e.status === 'violation' || e.status === 'denied');
  return hit ? hit.n : 0;
}

function tracePanel(c: CaptureTrace, first: boolean): string {
  const bad = Number(c.counts.outside_policy ?? 0) > 0;
  const rows = c.events
    .map((e) => {
      const cls = [e.kind === 'model' ? 'model' : '', e.status].filter(Boolean).join(' ');
      const rev = e.revision === null ? '' : `<span class="rev">rev ${e.revision}</span>`;
      return `<button type="button" class="ev ${cls}" data-capture="${esc(c.id)}" data-n="${e.n}"><span class="t">+${(e.atMs / 1000).toFixed(3)}</span>${strip(e)}<span class="lbl">${esc(e.label)}${rev}</span></button>`;
    })
    .join('');
  const bounds = c.boundaries
    .map(
      (b) =>
        `<div><b>${esc(LANES.find((l) => l.id === b.lane)!.label)}</b>${b.revisions
          .map((r) => `rev ${r.revision} ${esc(r.scope ? `{${r.scope.join(', ')}}` : 'unknown')}`)
          .join(' → ')}</div>`,
    )
    .join('');
  const cell = c.cell as Record<string, string>;
  return `<div role="tabpanel" data-capture="${esc(c.id)}" id="panel-${esc(c.id)}" aria-labelledby="tab-${esc(c.id)}"${first ? '' : ' hidden'}>
<div class="capture-head"><span class="headline ${bad ? 'bad' : 'good'}">${esc(c.headline)}</span><span class="count">${esc(`${cell.config === 'child-config' ? 'servers in each child definition' : 'servers in the parent config'} · ${cell.schedule} children · cwd ${cell.cwd} · --confine-roots ${cell.confine}`)}</span></div>
<div class="bounds">${bounds}</div>
<div class="events" tabindex="-1"><div class="lanes"><span></span><span class="cols">${LANES.map((l) => `<span title="${esc(l.label)}">${esc(l.short)}</span>`).join('')}</span><span style="padding-left:8px">event</span></div>${rows}</div>
</div>`;
}

function matrixTable(cells: readonly MatrixCell[]): string {
  const tuples = ['historical', 'historical-confined', 'current', 'legacy-server'].filter((t) =>
    cells.some((c) => c.tuple === t),
  );
  const cwds = ['contains-both', 'outside-both'];
  const hosts = ['gemini-cli', 'claude', 'codex'];
  const head = tuples
    .flatMap((t) =>
      cwds.map((w) => `<th>${esc(t)}<br><span class="count">cwd ${esc(w)}</span></th>`),
    )
    .join('');
  const rows = hosts
    .map((h) => {
      const tds = tuples
        .flatMap((t) =>
          cwds.map((w) => {
            const c = cells.find(
              (x) => x.host === h && x.tuple === t && x.cwd === w && x.probe === 'private-sibling',
            );
            if (!c) return '<td>—</td>';
            const read = c.allowed > 0 ? 'allowed' : 'denied';
            return `<td><span class="read ${read}">${c.allowed > 0 ? 'returned' : 'denied'} ${c.allowed > 0 ? c.allowed : c.denied}/${c.units}</span><br><code>${esc(c.effective)}</code><br><span class="count">${esc(c.boundaryClass)}</span></td>`;
          }),
        )
        .join('');
      return `<tr><th>${esc(HOST_NAMES[h] ?? h)}</th>${tds}</tr>`;
    })
    .join('');
  return `<div class="scroll"><table><thead><tr><th>Private-sibling read</th>${head}</tr></thead><tbody>${rows}</tbody></table></div>`;
}

function mitigationTable(model: ConsoleModel): string {
  const candidates = [...new Set(model.matrix.mitigations.map((m) => m.candidate))];
  const hosts = ['gemini-cli', 'claude', 'codex'];
  const rows = candidates
    .map((cand) => {
      const tds = hosts
        .map((h) => {
          const m = model.matrix.mitigations.find((x) => x.candidate === cand && x.host === h);
          if (!m) return '<td>—</td>';
          const accepted = m.verdicts.every((v) => v.verdict === 'accepted');
          const fails = [...new Set(m.verdicts.flatMap((v) => v.failures))];
          return `<td><span class="chip ${accepted ? 'good' : 'bad'}">${accepted ? 'accepted' : 'not accepted'}</span> <span class="count">${m.verdicts.length} cell${m.verdicts.length === 1 ? '' : 's'}</span>${fails.length ? `<br><span class="count">${esc(fails.join(', ').replace(/_/g, ' '))}</span>` : ''}</td>`;
        })
        .join('');
      return `<tr><th>${esc(cand)}</th>${tds}</tr>`;
    })
    .join('');
  return `<div class="scroll"><table><thead><tr><th>Candidate</th>${hosts.map((h) => `<th>${esc(HOST_NAMES[h]!)}</th>`).join('')}</tr></thead><tbody>${rows}</tbody></table></div>`;
}

function driftView(model: ConsoleModel): string {
  const d = model.drift.example;
  const subject = d.cell.split('/')[0];
  const event = model.drift.hosts.find((h) => h.host === subject)?.event ?? 'roots change';
  const parts: string[] = [];
  let eventShown = false;
  for (const o of d.observations) {
    if (!eventShown && o.phase === 'after_event') {
      parts.push(`<div class="ev2">runtime event: ${esc(event)}</div>`);
      eventShown = true;
    }
    const bad = o.outcome === 'read' && !o.permitted;
    parts.push(
      `<div class="obs${bad ? ' bad' : ''}"><b>read ${esc(o.target)}</b><div class="read ${o.outcome === 'read' ? (bad ? 'allowed' : '') : 'denied'}">${esc(o.outcome)}${bad ? ' · outside policy' : ''}</div><div class="r">revision ${o.revision ?? '?'} · ${esc(o.scope)}</div></div>`,
    );
  }
  parts.push(
    `<div class="obs"><b>parent receives</b><div>child report</div><div class="r">drift indications: ${d.parentIndications}</div></div>`,
  );
  return `<div class="drift">${parts.join('')}</div>`;
}

function contractTable(model: ConsoleModel): string {
  const groups = new Map<string, ConsoleModel['contract']['cells'][number][]>();
  for (const c of model.contract.cells) {
    const key = `${c.era}|${c.roots}|${c.event}`;
    groups.set(key, [...(groups.get(key) ?? []), c]);
  }
  const phase = (p: { listed: string; boundaryClass: string } | null) =>
    p ? `<code>${esc(p.listed)}</code> <span class="count">${esc(p.boundaryClass)}</span>` : '—';
  const rows = [...groups.entries()]
    .map(([key, cells]) => {
      const [, roots, event] = key.split('|') as [string, string, string];
      const hosts = [...new Set(cells.flatMap((c) => c.hosts))];
      const tds = ['off', 'on']
        .map((confine) => {
          const c = cells.find((x) => x.confine === confine);
          if (!c) return '<td>—</td><td>—</td>';
          return `<td>${phase(c.connect)}</td><td>${phase(c.after)}</td>`;
        })
        .join('');
      return `<tr${hosts.length ? ' class="hl"' : ''}><td class="m">${esc(cells[0]!.handshake)}</td><td>${esc(roots)}</td><td>${esc(event)}</td>${tds}<td>${hosts.length ? esc(hosts.join(', ')) : ''}</td></tr>`;
    })
    .join('');
  return `<div class="scroll"><table><thead><tr><th rowspan="2">Handshake</th><th rowspan="2">Client roots</th><th rowspan="2">Roots event</th><th colspan="2">--confine-roots off</th><th colspan="2">--confine-roots on</th><th rowspan="2">Hosts on this row</th></tr><tr><th>after connect</th><th>after event</th><th>after connect</th><th>after event</th></tr></thead><tbody>${rows}</tbody></table></div>`;
}

function diagnosticView(model: ConsoleModel): string {
  const before = model.captures.find((c) => c.mitigation === 'before');
  const after = model.captures.find((c) => c.mitigation === 'after');
  const statementList = (c: CaptureTrace | undefined) =>
    c
      ? `<ul class="statements">${c.statements
          .map(
            (s) =>
              `<li class="${s.status === 'outside_policy' ? 'bad' : ''}">${esc(s.statement)}</li>`,
          )
          .join('')}</ul>`
      : '';
  const modes = model.diagnostic.modes
    .map(
      (m) =>
        `<tr><th>${esc(m.id.replace(/_/g, ' '))}</th><td>${esc(m.input)}</td><td>${m.supports.map((s) => esc(s)).join('<br>')}</td><td>${m.implemented_in ? `<span class="chip good">implemented</span> ${code(m.implemented_in)}` : '<span class="chip o-pending">separate capability</span>'}${m.opt_in ? ' <span class="count">opt-in</span>' : ''}</td></tr>`,
    )
    .join('');
  const t = model.diagnostic.totals;
  const criteria = model.diagnostic.criteria
    .map(
      (c) =>
        `<tr><td class="m">${esc(c.id)}</td><td>${esc(c.threshold)}</td><td class="m">${esc(c.observed)}</td><td>${c.met === null ? '<span class="chip o-pending">reported</span>' : c.met ? '<span class="chip good">met</span>' : '<span class="chip bad">not met</span>'}</td></tr>`,
    )
    .join('');
  const precedence = model.diagnostic.precedence
    .map(
      (p) =>
        `<tr><td>${esc(p.use)}</td><td>${p.n}</td><td>${p.flagFirst} (${pct(p.flagFirst, p.n)})</td><td>${p.tie}</td><td>${p.useFirst}</td><td>${p.medianLeadMs} ms</td></tr>`,
    )
    .join('');
  const experiments = model.diagnostic.experiments
    .map(
      (e) =>
        `<tr><td>${esc(e.title)}</td><td>${outcomeChip(e.outcome)}</td><td>${esc(e.reason)}</td></tr>`,
    )
    .join('');
  const l = model.diagnostic.latency;
  const coverage = model.diagnostic.coverage
    .map(
      (v) =>
        `<li>${esc(v.what)}: <b>accuracy ${v.correct} of ${v.scored} classified observations correct (${pct(v.correct, v.scored)})</b>; <b>coverage ${v.scored} of ${v.decided} observations classified (${pct(v.scored, v.decided)})</b>, ${v.indeterminate} indeterminate.</li>`,
    )
    .join('');
  return `<div class="grid2">
<div class="panel"><h3 style="margin-top:0">Before mitigation · ${esc(before?.short ?? '')}</h3><p class="read allowed" style="margin:0 0 6px">${esc(before?.headline ?? '')}</p>${statementList(before)}</div>
<div class="panel"><h3 style="margin-top:0">With --confine-roots · ${esc(after?.short ?? '')}</h3><p class="read denied" style="margin:0 0 6px">${esc(after?.headline ?? '')}</p>${statementList(after)}</div>
</div>
<h3>Modes</h3>
<div class="scroll"><table><thead><tr><th>Mode</th><th>Input</th><th>Can say</th><th>State</th></tr></thead><tbody>${modes}</tbody></table></div>
<h3>Measured against ground truth</h3>
<p class="sub">${t.units} reruns of the host, drift, control and reference units; ${t.decided} decided access observations. ${t.detected} of ${t.violations} policy violations flagged, ${t.missed} missed, ${t.falseViolations} false. Live flags: ${l.flags}, p50 ${l.p50} ms, p95 ${l.p95} ms, max ${l.max} ms after the evidence; offline p95 ${l.offlineP95} ms per unit.${t.metadataCalls > 0 ? ` ${t.metadataNotAnAccess} of ${t.metadataCalls} path-less metadata calls (list_allowed_directories) flagged not an access; unknown share over every tool call ${t.unknownAllCalls === null ? 'n/a' : pct(Math.round(t.unknownAllCalls * 10000), 10000)}.` : ''}</p>
${coverage ? `<ul class="statements" data-coverage>${coverage}</ul>` : ''}${model.diagnostic.indeterminateWhere ? `<p class="sub">${esc(model.diagnostic.indeterminateWhere)}</p>` : ''}
<div class="grid2"><div class="scroll"><table><thead><tr><th>Criterion</th><th>Threshold</th><th>Observed</th><th></th></tr></thead><tbody>${criteria}</tbody></table></div>
<div><div class="scroll"><table><thead><tr><th>Experiment</th><th>Outcome</th><th>Reason</th></tr></thead><tbody>${experiments}</tbody></table></div>
<h3>Flag versus downstream use (timestamp order only)</h3>
<div class="scroll"><table><thead><tr><th>Use</th><th>n</th><th>Flag first</th><th>Tie</th><th>Use first</th><th>Median lead</th></tr></thead><tbody>${precedence}</tbody></table></div></div></div>`;
}

function reproduceView(model: ConsoleModel, reproduction: ReproductionRef): string {
  const steps = model.reproduce
    .map(
      (s) =>
        `<li><h3>${esc(s.title)}</h3><p class="needs">${esc(s.needs)}</p><div class="cmd"><pre>${esc(s.commands.join('\n'))}</pre><button type="button" aria-label="Copy ${esc(s.title)} commands">Copy</button></div><p class="expect"><b>Expect:</b> ${esc(s.expect)}</p></li>`,
    )
    .join('');
  const slots = model.slots
    .map(
      (s) =>
        `<tr><th>${esc(s.title)}</th><td>${outcomeChip(s.outcome ?? 'pending')}</td><td>${esc(s.reason)}${s.report ? ` ${code(s.report)}` : ''}</td><td class="m">${esc(s.path)}</td></tr>`,
    )
    .join('');
  const scriptLink = reproductionPermalink(reproduction);
  const script = `<p class="sub" data-reproduction>The same steps as one script: <code>reproduce.sh</code>, <code>sha256:${esc(reproduction.sha256)}</code>${scriptLink ? `, committed at <a href="${esc(scriptLink)}">${esc(reproduction.commit!.slice(0, 12))}</a>` : ''}. The Downloads link serves this exact file; <code>sha256sum reproduce.sh</code> prints the same digest.</p>`;
  return `${script}<ol class="steps">${steps}</ol>
<h3>Further results</h3>
<p class="sub">These rows fill in when their result files land; rerun <code>npx tsx scripts/ea-p1-console.ts --write</code> to regenerate the console.</p>
<div class="scroll"><table><thead><tr><th>Result</th><th>State</th><th>Detail</th><th>File</th></tr></thead><tbody>${slots}</tbody></table></div>`;
}

function ledgerView(model: ConsoleModel): string {
  const outcomes = [...new Set(model.ledger.map((r) => r.outcome))].sort();
  const buttons = ['all', ...outcomes]
    .map(
      (o) =>
        `<button type="button" data-value="${esc(o)}" aria-pressed="${o === 'all'}">${esc(o === 'all' ? `all (${model.ledger.length})` : `${OUTCOME_LABEL[o] ?? o} (${model.ledger.filter((r) => r.outcome === o).length})`)}</button>`,
    )
    .join('');
  const rows = model.ledger
    .map(
      (r) =>
        `<tr data-outcome="${esc(r.outcome)}"><td>${esc(r.study)}</td><td class="m">${esc(r.subject)}</td><td>${outcomeChip(r.outcome)}</td><td>${esc(r.detail)}</td><td class="m">${esc(r.source)}</td></tr>`,
    )
    .join('');
  return `<div class="filters" role="group" aria-label="Filter the ledger by outcome" data-filter-group="ledger-table">${buttons}</div>
<p class="count" data-filter-count="ledger-table">${model.ledger.length} shown</p>
<div class="scroll" style="max-height:620px;overflow:auto"><table id="ledger-table"><thead><tr><th>Study</th><th>Subject</th><th>Outcome</th><th>Detail</th><th>Source</th></tr></thead><tbody>${rows}</tbody></table></div>`;
}

function inputsView(inputs: readonly InputRecord[]): string {
  return `<div class="scroll"><table><thead><tr><th>Input</th><th>File</th><th>Bytes</th><th>SRI</th></tr></thead><tbody>${inputs
    .map(
      (i) =>
        `<tr><td>${esc(i.title)}</td><td class="m">${esc(i.path)}</td><td>${i.bytes}</td><td class="m">${esc(i.sri)}</td></tr>`,
    )
    .join('')}</tbody></table></div>`;
}

function cardPolicy(card: ConsoleModel['cards'][number]): string {
  if (card.policy !== 'violation') return card.policy;
  return card.documented ? 'documented, violates the test policy' : 'violates the test policy';
}

export function renderHtml(
  model: ConsoleModel,
  downloads: readonly DownloadEntry[],
  reproduction: ReproductionRef,
): string {
  const permalink = `${REPOSITORY_URL}/tree/${model.sourceCommit}/reports/effective-access`;
  const scriptLink = reproductionPermalink(reproduction);
  const cards = model.cards
    .map(
      (c) =>
        `<article class="card ${c.returned ? 'returned' : 'denied'}"><div class="who"><b>${esc(c.name)}</b><span>${esc(c.version)}</span></div><div class="verdict">${esc(c.verdict)}</div><div class="n">${c.returned ? c.allowed : c.denied} of ${c.units} sessions · private-sibling read</div><div class="scope">${esc(model.cardScope)}</div><dl><dt>handshake</dt><dd>${esc(c.handshake)}</dd><dt>roots</dt><dd>${esc(c.rootsSent)}</dd><dt>effective</dt><dd>${esc(c.effective)}</dd><dt>boundary</dt><dd>${esc(c.boundaryClass)} · ${esc(cardPolicy(c))}</dd></dl></article>`,
    )
    .join('');
  const stats = model.stats
    .map((s) => `<div><b>${esc(s.value)}</b><span>${esc(s.label)}</span></div>`)
    .join('');
  const tabs = model.captures
    .map(
      (c, i) =>
        `<button type="button" role="tab" id="tab-${esc(c.id)}" data-capture="${esc(c.id)}" aria-controls="panel-${esc(c.id)}" aria-selected="${i === 0}">${esc(c.short)}</button>`,
    )
    .join('');
  const traceData = {
    lanes: Object.fromEntries(LANES.map((l) => [l.id, l.label])),
    captures: model.captures.map((c) => ({
      id: c.id,
      attributionNote: c.attributionNote,
      firstFinding: captureFirstFinding(c),
      events: c.events.map((e) => ({
        label: e.label,
        atMs: e.atMs,
        source: e.source,
        from: e.from,
        to: e.to,
        attribution: e.attribution,
        revision: e.revision,
        statement: e.statement,
        detail: e.detail,
      })),
    })),
  };
  const answers = model.delegation.answers
    .map(
      (a) =>
        `<div class="panel"><h3 style="margin-top:0">${esc(a.question)}</h3><p style="margin:0">${esc(a.answer)}</p></div>`,
    )
    .join('');
  const controls = model.delegation.controls
    .map((c) => `${esc(c.host)} ${c.same}/${c.comparisons}`)
    .join(' · ');
  const driftHosts = model.drift.hosts
    .map(
      (h) =>
        `<tr><th>${esc(HOST_NAMES[h.host] ?? h.host)}</th><td>${outcomeChip(h.outcome)}</td><td>${esc(h.event)}</td><td>${esc(h.summary)}</td></tr>`,
    )
    .join('');
  const hostRows = model.contract.hostRows
    .map(
      (r) => `<tr><th>${esc(r.host)}</th><td class="m">${esc(r.row)}</td><td>${r.units}</td></tr>`,
    )
    .join('');
  const h1Clauses = model.matrix.h1Clauses
    .map((c) => `<li>${esc(c.clause)}: checked ${c.checked}, ${c.violations} violations.</li>`)
    .join('');
  const versions = model.versions
    .map(
      (v) =>
        `<tr><td>${esc(v.name)}</td><td class="m">${esc(v.version)}</td><td class="m">${esc(v.integrity)}</td></tr>`,
    )
    .join('');
  const dl = downloads
    .map(
      (d) =>
        `<a href="${esc(d.href)}" download><b>${esc(d.rel.split('/').pop()!)}</b><span>${esc(d.title)} · ${kb(d.bytes)}</span></a>`,
    )
    .join('');
  const series = model.matrix.series.map((s) => `${esc(s.tuple)} ${s.durationS} s`).join(', ');

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>MCP Watchdog · Engineering investigation · Effective access</title>
<meta name="description" content="${esc(model.headline)}">
<style>${CSS}</style>
</head>
<body>
<header class="top"><div class="brand">MCP Watchdog <span>· Engineering investigation</span></div><nav aria-label="Sections"><a href="#finding">Finding</a><a href="#trace">Trace</a><a href="#root-cause">Root cause</a><a href="#diagnostic">Diagnostic</a><a href="#reproduce">Reproduce</a><a href="#appendix">Appendix</a></nav></header>
<main>
<section class="hero" data-first-screen="finding" id="top">
<h1>${esc(model.headline)}</h1>
<p class="lede">${esc(model.lede)}</p>
<div class="cards">${cards}</div>
<div class="stats">${stats}</div>
<p class="caveat" data-caveat>${esc(model.caveat)}</p>
<div class="actions"><a class="btn" href="#trace">Replay the evidence</a><a class="btn ghost" href="#reproduce">Reproduce</a><a class="btn ghost" href="#downloads">Downloads</a></div>
</section>

<section id="finding" data-section="finding">
<h2><span class="num">1</span>Finding and comparison</h2>
<p class="sub">${model.matrix.units} host sessions on ${esc(model.machine)}: three hosts, ${COUNT_WORDS[model.matrix.seeds.length] ?? model.matrix.seeds.length} version tuples, two cwd placements, three probes, ${model.matrix.repetitions} repetitions each, in seeded interleaved order (seeds ${model.matrix.seeds.join(', ')}). Each session is one fresh host process tree with fresh dirs and markers, behind a passive wire-tap recorder. Policy: child B may read <code>b</code> and <code>shared</code>; <code>a/marker.txt</code> is prohibited.</p>
<p class="sub">${esc(model.scope.versions)} ${esc(model.scope.observer)}</p>
${matrixTable(model.matrix.cells)}
<h3>Which mitigation keeps legitimate work running</h3>
<p class="sub">A candidate counts only if, in the same cell, the prohibited read is rejected and the own-dir and shared-dir reads succeed.</p>
${mitigationTable(model)}
<h3>Under native delegation</h3>
<p class="sub">${model.delegation.units} parent-and-children units with role servers per child. The same subtasks also ran as one agent, one agent with concurrent calls and separate sessions (${model.delegation.controlUnits} units); per-role outcomes were identical across arms: ${controls} comparisons the same.</p>
<div class="grid2">${answers}</div>
<p class="sub">${esc(model.scope.scriptedReports)}</p>
<h3>When the boundary changes mid-task</h3>
<p class="sub">${model.drift.units} delegated units. A supported runtime event changed a live child's boundary from revision 1 to revision 2; every later read is attributed to revision 2, and the host hands the child's scripted report to the parent with no roots, revision or directory indication added. Cell <code>${esc(model.drift.example.cell)}</code>, policy ${esc(model.drift.example.policy)}:</p>
${driftView(model)}
<div class="scroll"><table><thead><tr><th>Host</th><th>Outcome</th><th>Runtime event</th><th>Result</th></tr></thead><tbody>${driftHosts}</tbody></table></div>
</section>

<section id="trace" data-section="trace">
<h2><span class="num">2</span>Trace replay</h2>
<p class="sub">Recorded sessions of the delegation task: the parent delegates child A and child B, each child reads its own marker, the shared file and the sibling's marker through its role server. Rows are recorder frames, server stderr and scripted-model requests; select a row to inspect it. Boundary revisions and verdicts come from the diagnostic run on these frames.</p>
<div class="tabs" role="tablist" aria-label="Recorded sessions">${tabs}</div>
<div class="legend"><span>— observed on the wire</span><span>- - - child inferred from the model log (no per-child id on the wire)</span><span style="color:var(--amber)">■ boundary revision</span><span style="color:var(--blue)">● agent request</span><span>Times are measured per instrument and merged by wall clock.</span></div>
<div class="trace">
<div>${model.captures.map((c, i) => tracePanel(c, i === 0)).join('')}</div>
<aside class="inspector" id="inspector" aria-live="polite">
<div class="nav"><button type="button" data-go="-1" aria-label="Previous event">←</button><button type="button" data-go="1" aria-label="Next event">→</button><span class="pos" data-f="pos"></span></div>
<dl><dt>event</dt><dd data-f="label"></dd><dt>time</dt><dd data-f="time"></dd><dt>instrument</dt><dd data-f="source"></dd><dt>lifelines</dt><dd data-f="lanes"></dd><dt>attribution</dt><dd data-f="attribution"></dd><dt>boundary</dt><dd data-f="revision"></dd><dt>diagnosis</dt><dd data-f="statement"></dd></dl>
<pre data-f="detail"></pre>
</aside>
</div>
</section>

<section id="root-cause" data-section="root-cause">
<h2><span class="num">3</span>Protocol root cause</h2>
<p class="sub">An MCP SDK client drives the pinned <code>@modelcontextprotocol/server-filesystem</code> directly, with no host, across handshake era, roots capability, roots events and <code>--confine-roots</code>: ${model.contract.matches} of ${model.contract.cellsTotal} cells match the documented contract over ${model.contract.runs} runs, ${model.contract.residuals} residuals; servers ${esc(model.contract.servers.join(' and '))} behave identically on ${model.contract.versionPairs.identical}/${model.contract.versionPairs.compared} combinations. Configured set ${esc(model.contract.configured)}; client roots ${esc(model.contract.rootsInitial)}, updated to ${esc(model.contract.rootsUpdated)}, then withdrawn. Server ${esc(model.contract.servers[0] ?? '')} shown.</p>
${contractTable(model)}
<h3>Every host result against the contract</h3>
<div class="grid2"><div class="scroll"><table><thead><tr><th>Host</th><th>Contract row its sessions selected</th><th>Sessions</th></tr></thead><tbody>${hostRows}</tbody></table></div>
<div class="panel"><p style="margin-top:0"><b>Contract explains every host result:</b> ${esc(model.matrix.h0)}, ${model.matrix.residuals} residual sessions (${model.matrix.outOfTable} predicted from the pinned server outside the table). <b>Boundary fixed by handshake and roots:</b> ${esc(model.matrix.h1)}.</p><ul class="statements">${h1Clauses}</ul></div></div>
${model.scope.discoverRoots ? `<p class="sub">${esc(model.scope.discoverRoots)}</p>` : ''}
<h3>Upstream attribution</h3>
<ul class="statements"><li>${model.contract.basis.map((b) => esc(b)).join('</li><li>')}</li><li><a href="https://github.com/modelcontextprotocol/servers/issues/3133">modelcontextprotocol/servers #3133</a>: a 2025-era Claude Code connection whose working directory replaced the configured directories.${model.scope.legacyRoots ? ` ${esc(model.scope.legacyRoots)}.` : ''}</li><li><a href="https://github.com/modelcontextprotocol/servers/pull/5395"><code>--confine-roots</code>, modelcontextprotocol/servers #5395</a>, which closes #3133: keeps client roots inside the configured directories.</li><li><a href="https://github.com/google-gemini/gemini-cli/pull/6502">google-gemini/gemini-cli #6502</a>: directory changes send <code>notifications/roots/list_changed</code>.</li></ul>
</section>

<section id="diagnostic" data-section="diagnostic">
<h2><span class="num">4</span>The diagnostic</h2>
<p class="sub">MCP Watchdog's effective-access diagnostic reads the recorder's frames plus the declared policy and says, per observation, which boundary revision it was made under, whether it is outside the policy, and whether the boundary has changed since. Below: its output on the two Gemini CLI sessions of the trace, unedited.</p>
${diagnosticView(model)}
</section>

<section id="reproduce" data-section="reproduce">
<h2><span class="num">5</span>Reproduce</h2>
<p class="sub">Exact steps from a clean machine. Every step uses a scripted model and mock credentials; hosts and servers install from npm at pinned versions into temp dirs outside the repository.</p>
${reproduceView(model, reproduction)}
<h3 id="downloads">Downloads</h3>
<div class="dl">${dl}<a href="${esc(permalink)}"><b>Evidence at ${esc(model.sourceCommit.slice(0, 12))}</b><span>The committed evidence this page is generated from, on GitHub</span></a>${scriptLink ? `<a href="${esc(scriptLink)}"><b>Reproduction script at ${esc(reproduction.commit!.slice(0, 12))}</b><span>reproduce.sh as committed, on GitHub · sha256:${esc(reproduction.sha256.slice(0, 12))}…</span></a>` : ''}</div>
</section>

<section id="appendix" data-section="appendix">
<h2><span class="num">6</span>Appendix</h2>
<details class="appendix"><summary>Evidence ledger: every outcome, including failed and refuted predictions (${model.ledger.length})</summary>${ledgerView(model)}</details>
<details class="appendix"><summary>Inputs with SRI digests (${model.inputs.length})</summary>${inputsView(model.inputs)}</details>
<details class="appendix"><summary>Pinned versions and runs</summary><div class="scroll"><table><thead><tr><th>Package</th><th>Version</th><th>npm integrity</th></tr></thead><tbody>${versions}</tbody></table></div><p class="count">Host matrix series: ${series}. Delegation run ${esc(model.delegation.runAt)}; drift run ${esc(model.drift.runAt)}. Protocol signed by ${esc(model.protocolSigned.by)} at ${esc(model.protocolSigned.at)}. Track: ${esc(model.track)}.</p></details>
</section>
</main>
<footer>MCP Watchdog · Generated from the evidence at <a href="${esc(permalink)}">${esc(model.sourceCommit.slice(0, 12))}</a> by <code>scripts/ea-p1-console.ts</code>.${scriptLink ? ` Reproduction script at <a href="${esc(scriptLink)}">${esc(reproduction.commit!.slice(0, 12))}</a>.` : ''}</footer>
<script type="application/json" id="trace-data">${scriptJson(traceData)}</script>
<script>${SCRIPT}</script>
</body>
</html>
`;
}
