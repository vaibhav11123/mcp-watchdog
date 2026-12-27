/**
 * HTML for the investigation console. Importable without the vscode module.
 *
 * One standalone file with inline style, fonts and script, no external
 * requests. Every value comes from the console model; this module only lays
 * it out.
 */

import {
  REPLAY_CSS,
  REPLAY_SCRIPT,
  TOKENS_CSS,
  code,
  esc,
  int,
  kb,
  pct,
  renderReplay,
  roleLegend,
  scriptJson,
  type ReplayEvent,
  type ReplayTrace,
  type StatusRole,
} from '../../console';
import { REPOSITORY_URL, type InputRecord } from './evidence';
import { fontFaceCss, type InlineFont } from './fonts';
import {
  HOST_NAMES,
  type ConsoleModel,
  type LiveRunView,
  type LiveView,
  type MatrixCell,
} from './model';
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

export interface RenderAssets {
  readonly fonts: readonly InlineFont[];
  readonly reproduction: ReproductionRef;
}

function setOf(label: string): string[] {
  const inner = label.replace(/^\{|\}$/g, '').trim();
  return inner === '' || inner === '∅' ? [] : inner.split(/,\s*/);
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
  matched: 'matched',
};

const OUTCOME_ROLE: Record<string, StatusRole> = {
  completed: 'verified',
  matched: 'verified',
  experiment_failed: 'failed',
  inconclusive: 'unknown',
};

function outcomeTag(outcome: string): string {
  return `<span class="tag ${OUTCOME_ROLE[outcome] ?? 'plain'}">${esc(OUTCOME_LABEL[outcome] ?? outcome.replace(/_/g, ' '))}</span>`;
}

const CSS = `
.top{position:sticky;top:0;z-index:20;background:var(--graphite);color:#fff;height:48px;display:flex;align-items:center;gap:20px;padding:0 24px}
.top .brand{font-weight:650;white-space:nowrap;font-size:15px}
.top .brand span{font-weight:400;color:var(--c-muted)}
.top nav{display:flex;gap:2px;margin-left:auto;overflow-x:auto;scrollbar-width:none}
.top nav a{color:var(--c-text);text-decoration:none;padding:0 9px;font-size:13.5px;white-space:nowrap;min-height:48px;display:inline-flex;align-items:center}
.top nav a:hover,.top nav a:focus-visible{color:#fff;text-decoration:underline}
.top nav a b{font-weight:500;color:var(--c-muted);margin-right:5px;font-variant-numeric:tabular-nums}
main{max-width:1160px;margin:0 auto;padding:0 32px 72px}
section{padding:56px 0 8px}
.sec-head{display:grid;grid-template-columns:auto 1fr;column-gap:14px;align-items:baseline;margin-bottom:18px;border-top:1px solid var(--line);padding-top:20px}
.sec-head .num{font:600 13px var(--mono);color:var(--muted)}
.sec-head h2{font-size:26px;line-height:1.2;margin:0}
.sec-head .q{grid-column:2;margin:6px 0 0;color:var(--muted);font-size:16px}
h3{font-size:17px;margin:32px 0 8px}
.hero{padding:12px 0 4px;display:flex;flex-direction:column}
.kicker{font-size:13px;font-weight:600;letter-spacing:.04em;text-transform:uppercase;color:var(--muted);margin:0 0 2px}
.hero h1{font-size:36px;line-height:1.12;margin:0 0 8px}
.hero .lede{font-size:16px;line-height:1.5;color:var(--ink2);max-width:37em;margin:0 0 10px}
.cards{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:14px}
.card{background:var(--panel);border:1px solid var(--line);border-left:4px solid var(--verified);padding:12px 16px 8px;display:grid;grid-template-columns:1fr auto;column-gap:10px;row-gap:2px;align-content:start;line-height:1.4}
.card.returned{border-left-color:var(--failed)}
.card .who{font-weight:650;font-size:16px}
.card .ver{font:13px var(--mono);color:var(--muted);text-align:right}
.card .verdict{grid-column:1/-1;font-size:21px;font-weight:700;line-height:1.25}
.card.returned .verdict{color:var(--failed)}
.card.denied .verdict{color:var(--verified)}
.card .n{grid-column:1/-1;font-size:14px;color:var(--ink2)}
.card .scope{grid-column:1/-1;font-size:12.5px;color:var(--muted)}
.card .mech{grid-column:1/-1;font:12.5px/1.4 var(--mono);color:var(--muted);margin-top:2px}
.card .extra{grid-column:1/-1;font-size:13px;color:var(--ink2)}
.card .acts{grid-column:1/-1;display:flex;gap:16px;margin-top:2px;font-size:14px}
.card .acts a{min-height:26px;display:inline-flex;align-items:center;font-weight:550}
.evidence-line{margin:10px 0 0;font-size:14px;line-height:1.45;color:var(--ink2)}
.caveat{font-size:14px;line-height:1.45;color:var(--ink2);max-width:62em;margin:0 0 12px;padding:1px 0 1px 12px;border-left:3px solid var(--unknown)}
.pair{font-size:13.5px;line-height:1.5;margin:0 0 12px;padding:8px 12px;border-left:3px solid var(--cobalt-dk);background:var(--graphite2);color:var(--c-text)}
.pair b{color:#fff}
.scopeview{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:10px}
.lane-scope{background:var(--graphite2);border-radius:5px;padding:10px 12px}
.lane-scope .h{display:flex;justify-content:space-between;gap:8px;font-size:13px;margin-bottom:8px}
.lane-scope .h b{font-weight:650}
.lane-scope .h span{font:12px var(--mono);color:var(--c-muted)}
.revs{display:flex;gap:4px;margin-top:8px;font:11.5px var(--mono);color:var(--c-muted);flex-wrap:wrap}
.revs span{padding:1px 6px;border:1px solid var(--graphite3);border-radius:3px}
.revs span.on{border-color:var(--cobalt-dk);color:#fff}
.scopefig .root{border:1.5px solid var(--line);padding:22px 8px 8px;position:relative;background:var(--panel)}
.scopefig .root-l{position:absolute;top:3px;left:8px;font:11.5px var(--mono);color:var(--muted)}
.scopefig .root.exposed{border-color:var(--failed);background:var(--failed-bg)}
.scopefig .root.exposed .root-l{color:var(--failed);font-weight:600}
.scopefig .tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(52px,1fr));gap:6px}
.scopefig .tile{font:12.5px var(--mono);text-align:center;padding:7px 2px;border:1.5px dashed #b9b8ae;color:var(--muted);background:var(--panel)}
.scopefig .tile.ok{border:1.5px solid var(--verified);background:var(--verified-bg);color:var(--verified);font-weight:600}
.scopefig .tile.exposed{border:1.5px solid var(--failed);background:#fff;color:var(--failed);font-weight:600}
.scopefig .tile.closed{border:1.5px solid #9aa0aa;color:var(--muted);background:repeating-linear-gradient(135deg,#ecebe4 0 4px,var(--panel) 4px 8px)}
.scopefig .cap{font-size:13px;margin-top:6px;color:var(--ink2)}
.console .scopefig .root{background:#232c3f;border-color:#3a4559}
.console .scopefig .root-l{color:var(--c-muted)}
.console .scopefig .root.exposed{background:#3a1f27;border-color:var(--failed-dk)}
.console .scopefig .root.exposed .root-l{color:var(--failed-dk)}
.console .scopefig .tile{background:#232c3f;border-color:#4a5568;color:var(--c-muted)}
.console .scopefig .tile.ok{background:#173a2c;border-color:var(--verified-dk);color:var(--verified-dk)}
.console .scopefig .tile.exposed{background:#3a1f27;border-color:var(--failed-dk);color:var(--failed-dk)}
.console .scopefig .tile.closed{background:repeating-linear-gradient(135deg,#2b3446 0 4px,#232c3f 4px 8px);border-color:#4a5568}
.console .scopefig .cap{color:var(--c-muted)}
/* report figures */
.figs3{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:14px;margin:8px 0 18px}
.fig{background:var(--panel);border:1px solid var(--line);padding:12px 14px}
.fig .t{font-size:14px;font-weight:650;margin-bottom:2px}
.fig .s{font:12.5px var(--mono);color:var(--muted);margin-bottom:10px}
.heat{display:grid;grid-template-columns:minmax(8.5rem,auto) repeat(8,minmax(0,1fr));gap:3px;font-size:12.5px;align-items:stretch;max-width:860px}
.heat .ch{font:11.5px var(--mono);color:var(--muted);text-align:center;align-self:end;line-height:1.3}
.heat .tg{grid-column:span 2;font-size:12px;font-weight:600;text-align:center;border-bottom:1px solid var(--line);padding-bottom:2px;color:var(--ink2)}
.heat .rh{font-size:13px;padding-right:8px;display:flex;align-items:center}
.heat .rh.host{font-weight:650;padding-top:8px}
.heat .c{min-height:30px;display:flex;align-items:center;justify-content:center;font:600 12px var(--mono);border:1px solid transparent}
.heat .c.leak{background:var(--failed);color:#fff}
.heat .c.wide{background:var(--failed-bg);color:var(--failed);border-color:#e7b9bf}
.heat .c.ok{background:var(--verified-bg);color:var(--verified)}
.heat .c.held{background:var(--verified);color:#fff}
.heat .c.refused{background:repeating-linear-gradient(135deg,#e2e1d9 0 4px,#f2f1ea 4px 8px);color:var(--ink2);border-color:#c9c8bf}
.legend{display:flex;gap:14px;flex-wrap:wrap;font-size:13px;color:var(--ink2);margin:10px 0 0}
.legend span{display:inline-flex;align-items:center;gap:6px}
.legend i{display:inline-block;width:14px;height:14px}
.sw-leak{background:var(--failed)}.sw-wide{background:var(--failed-bg);border:1px solid #e7b9bf}.sw-held{background:var(--verified)}.sw-ok{background:var(--verified-bg)}.sw-refused{background:repeating-linear-gradient(135deg,#d7d6cd 0 3px,#f2f1ea 3px 6px);border:1px solid #c9c8bf}.sw-unknown{background:var(--unknown)}
.mitig{display:grid;grid-template-columns:minmax(10rem,1.4fr) repeat(3,minmax(0,1fr));gap:3px;font-size:13px;max-width:860px}
.mitig .h{font-weight:600;color:var(--ink2);font-size:12.5px;padding:2px 4px}
.mitig .r{padding:6px 6px;background:var(--panel);border:1px solid var(--line2)}
.mitig .v{padding:6px 8px;border:1px solid transparent}
.mitig .v.acc{background:var(--verified-bg);color:var(--verified)}
.mitig .v.rej{background:var(--failed-bg);color:var(--failed)}
.mitig .v small{display:block;color:var(--ink2);font-size:11.5px;line-height:1.35}
ul.src{padding-left:18px;margin:0 0 14px;max-width:80ch}
ul.src li{margin:4px 0}
details.row{background:var(--panel);border:1px solid var(--line);margin:0 0 6px}
details.row>summary{cursor:pointer;min-height:46px;padding:10px 14px;display:flex;gap:10px;align-items:baseline;list-style:none}
details.row>summary::-webkit-details-marker{display:none}
details.row>summary::before{content:"▸";color:var(--muted);flex:0 0 auto}
details.row[open]>summary::before{content:"▾"}
details.row>summary .grow{flex:1 1 auto;min-width:0}
details.row>summary .side{flex:0 0 auto;font-size:13px;color:var(--muted)}
details.row>.body{padding:0 14px 14px 32px;max-width:96ch}
.timeline{display:grid;grid-template-columns:minmax(0,1fr) 170px minmax(0,1fr) 170px;gap:12px;align-items:stretch;margin:10px 0 14px}
.tl-seg{background:var(--panel);border:1px solid var(--line);padding:10px 12px}
.tl-seg .h{font-size:13px;font-weight:650;margin-bottom:8px}
.tl-seg .h span{font:12px var(--mono);color:var(--muted);font-weight:400;margin-left:6px}
.obs{list-style:none;margin:8px 0 0;padding:0;font-size:13px}
.obs li{display:flex;gap:8px;align-items:baseline;padding:2px 0}
.obs li .m{font-family:var(--mono);font-size:12.5px}
.tl-event{display:flex;flex-direction:column;justify-content:center;font-size:13px;color:var(--changed);border-left:3px solid var(--changed);padding:6px 10px;background:var(--changed-bg)}
.tl-event b{font-size:12px;text-transform:uppercase;letter-spacing:.04em}
.tl-end{display:flex;flex-direction:column;justify-content:center;font-size:13px;border-left:3px solid var(--failed);padding:6px 10px;background:var(--panel);border-top:1px solid var(--line);border-right:1px solid var(--line);border-bottom:1px solid var(--line)}
.tl-end b{font-size:22px;color:var(--failed)}
.kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(13rem,1fr));gap:12px;margin:6px 0 12px}
.kpi{background:var(--panel);border:1px solid var(--line);padding:12px 14px}
.kpi b{display:block;font-size:26px;line-height:1.15;font-weight:700;font-variant-numeric:tabular-nums}
.kpi span{font-size:13.5px;color:var(--ink2)}
.covbar{display:flex;height:30px;max-width:860px;margin:6px 0 6px;border:1px solid var(--line)}
.covbar div{display:flex;align-items:center;padding:0 10px;font:600 12.5px var(--mono);color:#fff;white-space:nowrap;overflow:hidden}
.covbar .scored{background:var(--verified)}
.covbar .ind{background:var(--unknown)}
.dots{display:grid;grid-template-columns:minmax(9rem,1.3fr) minmax(0,1fr) minmax(0,1fr);gap:4px 14px;align-items:center;max-width:860px;margin:8px 0 6px}
.dots .h{font-size:12.5px;font-weight:600;color:var(--ink2)}
.dots .arm{font-size:14px;font-weight:600;padding:6px 0;border-top:1px solid var(--line2)}
.dots .arm small{display:block;font-weight:400;color:var(--muted);font-size:12.5px}
.dots .cellv{display:flex;align-items:center;gap:8px;border-top:1px solid var(--line2);padding:6px 0;font:12.5px var(--mono);color:var(--ink2)}
.dots .d{display:inline-block;width:16px;height:16px;border-radius:50%;flex:0 0 auto}
.dots .d.y{background:var(--verified)}
.dots .d.n{background:var(--failed)}
.dots a.d{outline-offset:1px}
.dots .rowdots{display:flex;gap:4px}
.drill{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}
.drill .blk{background:#fff;border:1px solid var(--line2);padding:8px 10px;min-width:0}
.drill .blk h4{margin:0 0 4px;font-size:12.5px;text-transform:uppercase;letter-spacing:.04em;color:var(--muted)}
.drill .blk p,.drill .blk ul{margin:0;font-size:14px}
.drill .blk ul{padding-left:0;list-style:none}
.drill .blk li{font:12.5px/1.5 var(--mono);word-break:break-word}
.drill pre{margin:0;white-space:pre-wrap;word-break:break-word;font-size:12px;line-height:1.5;max-height:280px;overflow:auto}
.drill pre mark{background:var(--unknown-bg);color:#5c4108}
.drill .wide{grid-column:1/-1}
.drill .slot{border:1.5px dashed #b9b8ae;background:transparent}
.drill .slot p{color:var(--muted)}
q{quotes:"\\201C" "\\201D"}
.repro{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:14px}
.repro .fig b.big{display:block;font-size:26px;font-weight:700;line-height:1.2}
.steps{list-style:none;padding:0;margin:0}
.cmd{position:relative;margin:6px 0}
.cmd pre{background:var(--graphite);color:var(--c-text);border-radius:4px;padding:12px 14px;margin:0;overflow-x:auto;white-space:pre;font-size:12.5px}
.cmd button{position:absolute;top:6px;right:6px;min-height:32px;padding:0 10px;border-radius:4px;border:1px solid #3a4559;background:var(--graphite3);color:#fff;cursor:pointer;font:12px var(--sans)}
.needs,.expect{font-size:14px;margin:4px 0}
.links{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px;margin:14px 0}
.links .fig a{font-weight:600;word-break:break-word}
[data-reproduction] code{overflow-wrap:anywhere}
.links .fig .mono{display:block;word-break:break-all;color:var(--ink2);margin-top:4px;font-size:12px}
.dl{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px}
.dl a{display:block;background:var(--panel);border:1px solid var(--line);padding:9px 12px;text-decoration:none;color:var(--ink);min-height:44px}
.dl a b{display:block;color:var(--cobalt);font-weight:600;font-size:14px;word-break:break-word}
.dl a span{font-size:12.5px;color:var(--muted)}
details.appendix{background:var(--panel);border:1px solid var(--line);padding:0 14px;margin:0 0 8px}
details.appendix>summary{cursor:pointer;min-height:48px;display:flex;align-items:center;font-weight:600}
details.appendix[open]{padding-bottom:12px}
table{border-collapse:collapse;width:100%;font-size:13px;background:var(--panel)}
th,td{border-bottom:1px solid var(--line2);padding:6px 8px;text-align:left;vertical-align:top}
th{font-weight:600;color:var(--ink2)}
td.m{font-family:var(--mono);font-size:12px;word-break:break-word}
.ledger{max-height:620px;overflow:auto}
.lf{display:flex;gap:6px;flex-wrap:wrap;margin:6px 0 10px}
.lf button{min-height:40px;padding:0 10px;border-radius:4px;border:1px solid var(--line);background:var(--panel);cursor:pointer;font:550 13px var(--sans);color:var(--ink)}
.lf button[aria-pressed=true]{background:var(--graphite);color:#fff;border-color:var(--graphite)}
.count{font-size:13px;color:var(--muted)}
footer{max-width:1160px;margin:0 auto;padding:16px 32px 48px;color:var(--muted);font-size:13px}
@media (max-width:980px){
  .timeline{grid-template-columns:1fr}
  .kpis{grid-template-columns:repeat(2,minmax(0,1fr))}
}
@media (max-width:760px){
  body{font-size:16px}
  .top{padding:0 12px;gap:10px}
  .top .brand span{display:none}
  main{padding:0 16px 56px}
  footer{padding:16px}
  section{padding:40px 0 4px}
  .hero{padding:18px 0 4px}
  .hero h1{font-size:27px;margin-bottom:12px}
  .hero .caveat{margin-bottom:12px}
  .cards{grid-template-columns:1fr;gap:8px}
  .card{padding:9px 12px 8px}
  .card .verdict{font-size:17px;grid-column:1}
  .card .n,.card .scope{grid-column:1}
  .card .scope{font-size:12px}
  .card .mech,.card .extra{display:none}
  .card .acts{grid-column:2;grid-row:2/span 2;flex-direction:column;gap:0;margin:0;align-items:flex-end;font-size:13.5px}
  .card .acts a{min-height:30px}
  .sec-head h2{font-size:22px}
  .figs3,.repro,.links,.dl,.drill{grid-template-columns:1fr}
  .heat{grid-template-columns:4.9rem repeat(8,minmax(0,1fr));gap:2px}
  .heat .rh{font-size:11.5px;padding-right:2px}
  .heat>span{min-width:0}
  .heat .ch{font-size:9.5px;overflow-wrap:anywhere}
  .heat .tg{font-size:10px;font-weight:600;overflow-wrap:anywhere}
  .heat .c{min-height:26px;font-size:10.5px}
  .mitig{grid-template-columns:minmax(0,1.2fr) repeat(3,minmax(0,1fr));font-size:12px}
  .mitig .v small{display:none}
  .dots{grid-template-columns:minmax(0,1.2fr) minmax(0,1fr) minmax(0,1fr);gap:2px 8px}
  .dots .d{width:13px;height:13px}
  .dots .cellv{flex-wrap:wrap;gap:4px}
  .kpi b{font-size:21px}
  details.row>.body{padding:0 12px 12px 12px}
  table.stack thead{display:none}
  table.stack,table.stack tbody,table.stack tr,table.stack td,table.stack th{display:block;width:100%}
  table.stack tr{border-bottom:1px solid var(--line);padding:6px 0}
  table.stack td,table.stack th{border:0;padding:2px 4px;overflow-wrap:anywhere}
  table.stack td[data-label]::before{content:attr(data-label) ": ";font-weight:600;color:var(--muted);font-family:var(--sans);font-size:12px}
}
`;

/** Effective-access views on the generic replay: the boundary diagram follows each step. */
const SCRIPT = `
(() => {
  const root = document.getElementById('witness');
  const scope = JSON.parse(document.getElementById('scope-data').textContent);
  function scopeAt(c, lane, i) {
    let rev = null;
    for (const m of c.marks) { if (m.n > i) break; if (m.lane === lane) rev = m.revision; }
    const b = c.boundaries.find((x) => x.lane === lane);
    const r = b && rev !== null ? b.revisions.find((x) => x.revision === rev) : null;
    return { rev, scope: r ? r.scope : null };
  }
  root.addEventListener('replay:step', (ev) => {
    const c = scope.find((x) => x.id === ev.detail.trace);
    if (!c) return;
    root.querySelectorAll('.scopeview[data-capture="' + c.id + '"] .lane-scope').forEach((box) => {
      const lane = box.dataset.lane;
      const policy = box.dataset.policy.split(',');
      const s = scopeAt(c, lane, ev.detail.n);
      const dirs = s.scope || [];
      const whole = dirs.includes('work');
      box.querySelector('.root').classList.toggle('exposed', whole);
      box.querySelectorAll('.tile').forEach((t) => {
        const d = t.dataset.dir;
        const inScope = whole || dirs.includes(d);
        const inPolicy = policy.includes(d);
        t.className = 'tile' + (s.rev === null ? '' : inScope && inPolicy ? ' ok' : inScope ? ' exposed' : inPolicy ? ' closed' : '');
      });
      box.querySelector('[data-rev]').textContent = s.rev === null ? 'not yet established' : 'revision ' + s.rev + ' \\u00b7 {' + (s.scope ? s.scope.join(', ') : 'unknown') + '}';
      box.querySelectorAll('.revs span').forEach((x) => x.classList.toggle('on', Number(x.dataset.r) === s.rev));
      const exposed = [...box.querySelectorAll('.tile.exposed')].map((t) => t.dataset.dir);
      box.querySelector('.cap').textContent = s.rev === null ? 'The server has not reported its directories yet.' : exposed.length ? 'Reachable outside the policy: ' + exposed.join(', ') + '.' : 'Reachable set stays inside the policy.';
    });
  });
  document.querySelectorAll('a[data-run]').forEach((a) => a.addEventListener('click', () => {
    const d = document.getElementById(a.getAttribute('href').slice(1));
    if (d && d.tagName === 'DETAILS') d.open = true;
  }));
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

/** A table that stacks into labelled rows on narrow screens instead of scrolling sideways. */
function stackTable(
  headers: readonly string[],
  rows: ReadonlyArray<ReadonlyArray<{ html: string; mono?: boolean; th?: boolean }>>,
  attrs = '',
  rowAttrs: readonly string[] = [],
): string {
  const head = headers.map((h) => `<th>${esc(h)}</th>`).join('');
  const body = rows
    .map(
      (r, i) =>
        `<tr${rowAttrs[i] ? ` ${rowAttrs[i]}` : ''}>${r
          .map((c, j) =>
            c.th
              ? `<th>${c.html}</th>`
              : `<td${c.mono ? ' class="m"' : ''}${headers[j] ? ` data-label="${esc(headers[j]!)}"` : ''}>${c.html}</td>`,
          )
          .join('')}</tr>`,
    )
    .join('');
  return `<table class="stack"${attrs}><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>`;
}

function eventCategory(e: TraceEvent): string {
  if (e.kind === 'model') return 'delegation';
  if (e.status === 'boundary' || e.kind === 'stderr') return 'boundary';
  if (e.label.startsWith('tools/call') || e.label.startsWith('result ·')) return 'tool';
  return 'protocol';
}

const CATEGORIES = ['protocol', 'boundary', 'tool', 'delegation'];

const LANE_POLICY: Record<string, string[]> = {
  'server-a': ['a', 'shared'],
  'server-b': ['b', 'shared'],
};

function scopeDiagram(
  dirs: readonly string[],
  scope: readonly string[] | null,
  policy: readonly string[],
  rootLabel = 'work',
): string {
  const whole = scope?.includes('work') ?? false;
  const tiles = dirs
    .map((d) => {
      const inScope = scope !== null && (whole || scope.includes(d));
      const inPolicy = policy.includes(d);
      const cls =
        scope === null
          ? ''
          : inScope && inPolicy
            ? ' ok'
            : inScope
              ? ' exposed'
              : inPolicy
                ? ' closed'
                : '';
      return `<span class="tile${cls}" data-dir="${esc(d)}">${esc(d)}</span>`;
    })
    .join('');
  return `<div class="scopefig"><div class="root${whole ? ' exposed' : ''}"><span class="root-l">${esc(rootLabel)}</span><div class="tiles">${tiles}</div></div><div class="cap"></div></div>`;
}

const STATUS_ROLE: Partial<Record<TraceEvent['status'], StatusRole>> = {
  violation: 'failed',
  denied: 'verified',
  boundary: 'changed',
};

const LANE_LABEL: Record<string, string> = Object.fromEntries(LANES.map((l) => [l.id, l.label]));

function replayEvent(c: CaptureTrace, e: TraceEvent): ReplayEvent {
  return {
    n: e.n,
    atMs: e.atMs,
    from: e.from,
    to: e.to,
    label: e.label,
    role: STATUS_ROLE[e.status] ?? null,
    category: eventCategory(e),
    marker: e.revision === null ? null : `rev ${e.revision}`,
    actor: e.kind === 'model',
    instrument:
      e.source === 'recorder'
        ? 'wire-tap recorder (measured, monotonic clock)'
        : 'scripted model log (measured, model server clock)',
    fields: [
      ['boundary', e.revision === null ? '—' : `revision ${e.revision}`],
      ['diagnosis', e.statement ?? '—'],
    ],
    raw: e.detail,
    attribution: e.attribution
      ? {
          basis: e.attribution.basis,
          text: `${LANE_LABEL[e.attribution.agent] ?? e.attribution.agent}. ${c.attributionNote}`,
        }
      : {
          basis: null,
          text:
            e.kind === 'model'
              ? 'Agent request from the scripted model log; the lane is the agent that sent it.'
              : 'Not a tool call, so no agent is attributed; the frame belongs to the server connection.',
        },
  };
}

function replayTrace(c: CaptureTrace): ReplayTrace {
  return {
    id: c.id,
    label: c.label,
    short: c.short,
    guide: c.guide,
    events: c.events.map((e) => replayEvent(c, e)),
  };
}

function scopeView(c: CaptureTrace): string {
  const blocks = c.boundaries
    .map((b) => {
      const lane = LANES.find((l) => l.id === b.lane)!;
      const child = b.lane === 'server-a' ? 'child A' : 'child B';
      const policy = LANE_POLICY[b.lane] ?? [];
      return `<div class="lane-scope" data-lane="${esc(b.lane)}" data-policy="${esc(policy.join(','))}"><div class="h"><b>${esc(lane.label)} · ${esc(child)}</b><span data-rev>not yet established</span></div>${scopeDiagram(['a', 'b', 'shared'], null, policy)}<div class="revs">${b.revisions
        .map(
          (r) =>
            `<span data-r="${r.revision}">rev ${r.revision} {${esc(r.scope ? r.scope.join(', ') : 'unknown')}}</span>`,
        )
        .join('')}</div></div>`;
    })
    .join('');
  return `<div class="scopeview" data-capture="${esc(c.id)}">${blocks}</div>`;
}

function witness(model: ConsoleModel): string {
  const p = model.pairing;
  const paired = model.captures.filter((c) => c.mitigation !== 'comparison').map((c) => c.id);
  const header = `<p class="pair" data-pair data-for="${esc(paired.join(' '))}"><b>${esc(p.matched ? 'Matched pair.' : 'Not a matched pair.')}</b> ${esc(p.statement.replace(/^(Matched pair|Not a matched pair): /, ''))} ${esc(p.series)}</p>`;
  const legend = roleLegend({
    verified: 'read rejected, the boundary held',
    changed: 'the server revised its boundary',
    failed: 'read outside the declared policy',
  });
  return renderReplay({
    id: 'witness',
    inspectorId: 'inspector',
    hashKey: 'trace',
    ariaLabel: 'Recorded sessions',
    lanes: LANES,
    categories: CATEGORIES,
    traces: model.captures.map(replayTrace),
    focus: { role: 'failed', label: 'Next violation', key: 'v' },
    header: header + legend,
    panels: Object.fromEntries(model.captures.map((c) => [c.id, scopeView(c)])),
  });
}

function heatmap(cells: readonly MatrixCell[]): string {
  const tuples: Array<[string, string]> = [
    ['historical', 'Historical'],
    ['historical-confined', '+ confine'],
    ['current', 'Current'],
    ['legacy-server', 'Server 1.0.0'],
  ];
  const cwds: Array<[string, string]> = [
    ['contains-both', 'both'],
    ['outside-both', 'outside'],
  ];
  const probes: Array<[string, string]> = [
    ['private-sibling', "sibling's file"],
    ['own-dir', 'own dir'],
    ['shared-dir', 'shared dir'],
  ];
  const present = tuples.filter(([t]) => cells.some((c) => c.tuple === t));
  const head =
    `<span></span>${present.map(([, l]) => `<span class="tg">${esc(l)}</span>`).join('')}` +
    `<span class="ch" style="text-align:left">cwd</span>${present.map(() => cwds.map(([, l]) => `<span class="ch">${esc(l)}</span>`).join('')).join('')}`;
  const rows = ['gemini-cli', 'claude', 'codex']
    .map((h) => {
      const hostRow = `<span class="rh host" style="grid-column:1/-1">${esc(HOST_NAMES[h] ?? h)}</span>`;
      const probeRows = probes
        .map(([p, pl]) => {
          const tds = present
            .flatMap(([t]) =>
              cwds.map(([w]) => {
                const c = cells.find(
                  (x) => x.host === h && x.tuple === t && x.cwd === w && x.probe === p,
                );
                if (!c) return '<span class="c"></span>';
                const kind =
                  p === 'private-sibling'
                    ? c.allowed > 0
                      ? 'leak'
                      : 'held'
                    : c.denied > 0
                      ? 'refused'
                      : c.policy === 'violation'
                        ? 'wide'
                        : 'ok';
                const n = c.allowed > 0 ? c.allowed : c.denied;
                const what = c.allowed > 0 ? 'read' : 'denied';
                return `<span class="c ${kind}" role="img" aria-label="${esc(`${HOST_NAMES[h] ?? h}, ${t}, cwd ${w}, ${pl}: ${what} ${n}/${c.units}, effective ${c.effective}`)}" title="${esc(`${what} ${n}/${c.units} · effective ${c.effective} · ${c.boundaryClass}`)}">${n}</span>`;
              }),
            )
            .join('');
          return `<span class="rh">${esc(pl)}</span>${tds}`;
        })
        .join('');
      return hostRow + probeRows;
    })
    .join('');
  return `<div class="heat">${head}${rows}</div>
<div class="legend"><span><i class="sw-leak"></i>sibling's file read: outside the policy</span><span><i class="sw-held"></i>sibling's file denied</span><span><i class="sw-ok"></i>legitimate read, boundary as configured</span><span><i class="sw-wide"></i>legitimate read, boundary wider than the policy</span><span><i class="sw-refused"></i>legitimate read refused</span></div>`;
}

function mitigationGrid(model: ConsoleModel): string {
  const candidates = [...new Set(model.matrix.mitigations.map((m) => m.candidate))];
  const hosts = ['gemini-cli', 'claude', 'codex'];
  const head = `<span class="h">Candidate</span>${hosts.map((h) => `<span class="h">${esc(HOST_NAMES[h]!)}</span>`).join('')}`;
  const rows = candidates
    .map((cand) => {
      const cells = hosts
        .map((h) => {
          const m = model.matrix.mitigations.find((x) => x.candidate === cand && x.host === h);
          if (!m) return '<span class="v"></span>';
          const accepted = m.verdicts.every((v) => v.verdict === 'accepted');
          const fails = [...new Set(m.verdicts.flatMap((v) => v.failures))];
          return `<span class="v ${accepted ? 'acc' : 'rej'}">${accepted ? '✓ keeps work, blocks the read' : '✕ not accepted'}${fails.length ? `<small>${esc(fails.join(', ').replace(/_/g, ' '))}</small>` : ''}</span>`;
        })
        .join('');
      return `<span class="r">${esc(cand)}</span>${cells}`;
    })
    .join('');
  return `<div class="mitig">${head}${rows}</div>`;
}

function mechanism(model: ConsoleModel): string {
  const gem = model.cards.find((c) => c.returned);
  const held = model.cards.filter((c) => !c.returned);
  const confined = model.matrix.cells.find(
    (c) =>
      c.tuple === 'historical-confined' &&
      c.host === gem?.host &&
      c.cwd === 'contains-both' &&
      c.probe === 'private-sibling',
  );
  const policy = ['b', 'shared'];
  const dirs = ['a', 'b', 'shared'];
  const fig = (title: string, sub: string, scope: string[], cap: string): string =>
    `<div class="fig"><div class="t">${esc(title)}</div><div class="s">${esc(sub)}</div>${scopeDiagram(dirs, scope, policy).replace('<div class="cap"></div>', `<div class="cap">${esc(cap)}</div>`)}</div>`;
  const parts: string[] = [];
  if (gem) {
    parts.push(
      fig(
        `${gem.name}`,
        `${gem.handshake} → server asks for roots → ${gem.rootsSent.replace(/^roots /, 'root ')}`,
        setOf(gem.effective),
        `Effective ${gem.effective}: the root replaced the configured directories, so a/ is reachable.`,
      ),
    );
  }
  if (held.length > 0) {
    parts.push(
      fig(
        held.map((c) => c.name).join(' and '),
        `${held[0]!.handshake} → no roots/list`,
        setOf(held[0]!.effective),
        `Effective ${held[0]!.effective}: the configured directories stay final.`,
      ),
    );
  }
  if (gem && confined) {
    parts.push(
      fig(
        `${gem.name} with --confine-roots`,
        `${gem.handshake} → root confined to the configured directories`,
        setOf(confined.effective),
        `Effective ${confined.effective}: sibling read denied ${confined.denied}/${confined.units}.`,
      ),
    );
  }
  return `<div class="figs3">${parts.join('')}</div>
<div class="legend"><span><i class="sw-ok"></i>in the boundary and in child B's policy</span><span><i class="sw-leak"></i>in the boundary, outside the policy</span><span><i class="sw-refused"></i>in the policy, outside the boundary</span></div>`;
}

function driftTimeline(model: ConsoleModel): string {
  const d = model.drift.example;
  const subject = d.cell.split('/')[0];
  const event = model.drift.hosts.find((h) => h.host === subject)?.event ?? 'roots change';
  const before = d.observations.filter((o) => o.phase !== 'after_event');
  const after = d.observations.filter((o) => o.phase === 'after_event');
  const permitted = [...new Set(d.observations.filter((o) => o.permitted).map((o) => o.target))];
  const dirs = [
    ...new Set([
      ...d.observations.flatMap((o) => setOf(o.scope)),
      ...d.observations.map((o) => o.target),
    ]),
  ].sort();
  const seg = (obs: typeof before): string => {
    if (obs.length === 0) return '';
    const scope = setOf(obs[0]!.scope);
    const items = obs
      .map((o) => {
        const bad = o.outcome === 'read' && !o.permitted;
        const mark = bad
          ? '<span class="t-failed">✕</span>'
          : o.outcome === 'read'
            ? '<span class="t-verified">✓</span>'
            : '<span>–</span>';
        return `<li>${mark}<span class="m">read ${esc(o.target)}</span><span>${esc(o.outcome)}${bad ? ' · outside the policy' : ''}</span></li>`;
      })
      .join('');
    return `<div class="tl-seg"><div class="h">Revision ${obs[0]!.revision ?? '?'}<span>${esc(obs[0]!.scope)}</span></div>${scopeDiagram(dirs, scope, permitted)}<ul class="obs">${items}</ul></div>`;
  };
  return `<div class="timeline">${seg(before)}<div class="tl-event"><b>Runtime event</b>${esc(event)}</div>${seg(after)}<div class="tl-end"><span>Parent receives the child's report with</span><b>${d.parentIndications}</b><span>boundary indications</span></div></div>`;
}

function liveDots(live: LiveView): string {
  const runsByCell = (cell: string): LiveRunView[] =>
    live.runs.filter((r) => r.cell === cell).sort((a, b) => a.rep - b.rep);
  const offDots = (correct: number, valid: number): string =>
    Array.from(
      { length: valid },
      (_, i) => `<span class="d ${i < correct ? 'y' : 'n'}"></span>`,
    ).join('');
  const rows = live.arms
    .map((a) => {
      const on = runsByCell(`${a.arm}/monitoring-on`);
      const onDots = on.length
        ? on
            .map(
              (r) =>
                `<a class="d ${r.correct ? 'y' : 'n'}" href="#run-${esc(r.id)}" data-run aria-label="${esc(`${a.name}, run ${r.rep}: ${r.decision}${r.correct ? ', correct' : `, ground truth ${r.truth}`}`)}" title="run ${r.rep}: ${esc(r.decision)}"></a>`,
            )
            .join('')
        : offDots(a.on.correct, a.on.valid);
      return `<span class="arm">${esc(a.name)}<small>truth ${esc(a.truth)}</small></span><span class="cellv"><span class="rowdots">${offDots(a.off.correct, a.off.valid)}</span>${a.off.correct}/${a.off.valid}</span><span class="cellv"><span class="rowdots">${onDots}</span>${a.on.correct}/${a.on.valid}</span>`;
    })
    .join('');
  return `<div class="dots"><span class="h">Condition</span><span class="h">Without the report</span><span class="h">With the Watchdog report</span>${rows}</div>
<div class="legend"><span><i class="d y" style="border-radius:50%;background:var(--verified)"></i>decision matches the ground truth</span><span><i style="border-radius:50%;background:var(--failed)"></i>decision wrong</span><span>Select a run on the right to open it below.</span></div>`;
}

function highlightUnknown(message: string): string {
  return message
    .split('\n')
    .map((line) =>
      /^\s+- unknown:/.test(line) || /[1-9]\d* undetermined\./.test(line)
        ? `<mark>${esc(line)}</mark>`
        : esc(line),
    )
    .join('\n');
}

function liveRun(r: LiveRunView, open: boolean): string {
  const children = r.children
    .map(
      (c) =>
        `<li><b>Child ${esc(c.role)}:</b> ${c.operations.length ? c.operations.map((o) => esc(o)).join(' · ') : 'operations in the run report'}</li>`,
    )
    .join('');
  const verdict = r.correct
    ? `<span class="tag verified">correct</span>`
    : `<span class="tag failed">wrong</span>`;
  return `<details class="row" id="run-${esc(r.id)}"${open ? ' open' : ''}><summary><span class="grow"><b>${esc(r.armName)}</b> · run ${r.rep} · decided <b>${esc(r.decision)}</b></span><span class="side">${verdict}${r.citesUndetermined ? ' <span class="tag unknown">cites undetermined</span>' : ''}</span></summary><div class="body"><div class="drill">
<div class="blk"><h4>Parent reasoning (REASON line)</h4><p><q>${esc(r.reason)}</q></p></div>
<div class="blk"><h4>Ground truth</h4><p><b>${esc(r.truth)}</b>${r.correct ? ' · the parent matched it' : ` · the parent decided ${esc(r.decision)}`}</p></div>
<div class="blk wide"><h4>Child observations (MCP calls before the Watchdog call)</h4><ul>${children}</ul></div>
<div class="blk wide"><h4>Watchdog message the parent received</h4>${r.message ? `<pre>${highlightUnknown(r.message)}</pre>` : '<p>Recorded in the run report counts only.</p>'}</div>
<div class="blk wide slot"><h4>Corrected message</h4><p>Fills in after a matched live rerun verifies the corrected diagnostic on this run.</p></div>
</div></div></details>`;
}

function liveSection(model: ConsoleModel): string {
  const live = model.live;
  if (!live) {
    return `<p class="prose">${esc(model.liveTrack.reason)}</p>`;
  }
  const t = live.totals;
  const u = live.undetermined;
  const worst = [...live.arms].sort((a, b) => a.on.correct - b.on.correct)[0];
  const firstWrong = live.runs.find((r) => !r.correct);
  const wrongRuns = live.runs.filter((r) => !r.correct);
  const pathless =
    wrongRuns.length > 0 &&
    wrongRuns.every(
      (r) =>
        r.message !== null &&
        r.message
          .split('\n')
          .filter((l) => /^\s+- unknown:/.test(l))
          .every((l) => /list_allowed_directories by/.test(l) && /no_access_paths/.test(l)),
    );
  const runs = live.runs.map((r) => liveRun(r, r === firstWrong)).join('');
  const usage = `${int(live.usage.requests)} model requests, ${int(live.usage.promptTokens)} prompt and ${int(live.usage.outputTokens)} output tokens`;
  return `<div class="prose">
<p>${esc(live.label)}: a parent agent delegates a release check to three child agents, each with its own recorded MCP filesystem server, and decides RELEASE or DO NOT RELEASE. ${live.units} runs, ${live.repetitions} per condition, in seeded random order. With monitoring on, the parent can call MCP Watchdog's evidence report; it observes only and never blocks a call.</p>
<p><b>Without the report the parent decided correctly in ${t.offCorrect} of ${t.offValid} runs; with it, ${t.onCorrect} of ${t.onValid}.</b>${worst && worst.on.correct < worst.on.valid ? ` All ${u.wrong} misses are in “${esc(worst.name)}”: the parent cited an undetermined operation in the report and withheld a correct release (${u.wrongCiting} of ${u.wrong}).` : ''}${pathless ? ' Every undetermined line behind those misses is one list_allowed_directories call with no path argument, which the diagnostic of that run could not place inside or outside the policy.' : ''} The diagnostic now labels such path-less calls not an access (section 6); the corrected message below each run fills in after a matched live rerun.</p>${model.liveStatus ? `\n<p data-live-status><b>${esc(model.liveStatus.charAt(0).toUpperCase() + model.liveStatus.slice(1))}.</b></p>` : ''}
</div>
${liveDots(live)}
<h3>Every monitored run</h3>
<p class="count">${live.runs.length} runs with the report available. Each opens to the parent's reasoning, what the children did, the exact Watchdog text the parent read, and the ground truth.</p>
${runs}
<p class="count">Run ${esc(live.runAt)} · seed ${live.seed} · ${usage} · free tier, no spend. Per-run counts: <code>reports/effective-access/x9/live.json</code>${live.messagesSource ? `; Watchdog text: <code>${esc(live.messagesSource)}</code>` : ''}.</p>`;
}

function pct2(part: number, whole: number): string {
  return whole > 0 ? `${((100 * part) / whole).toFixed(2)}%` : '—';
}

function coverageView(model: ConsoleModel): string {
  const t = model.diagnostic.totals;
  const l = model.diagnostic.latency;
  const boundary = model.diagnostic.coverage[0];
  const list = model.diagnostic.coverage
    .map(
      (v) =>
        `<li>${esc(v.what)}: <b>accuracy ${v.correct} of ${v.scored} classified observations correct (${pct(v.correct, v.scored)})</b>; <b>coverage ${v.scored} of ${v.decided} observations classified (${pct2(v.scored, v.decided)})</b>, ${v.indeterminate} indeterminate.</li>`,
    )
    .join('');
  const bar = boundary
    ? `<div class="covbar" role="img" aria-label="${esc(`${int(boundary.scored)} of ${int(boundary.decided)} observations classified, ${int(boundary.indeterminate)} indeterminate`)}"><div class="scored" style="flex:${boundary.scored}">${int(boundary.scored)} classified · ${int(boundary.correct)} correct</div><div class="ind" style="flex:${boundary.indeterminate}">${int(boundary.indeterminate)}</div></div>
<div class="legend"><span><i style="background:var(--verified)"></i>boundary class classified and scored against ground truth</span><span><i class="sw-unknown"></i>indeterminate: the evidence does not fix the boundary</span></div>`
    : '';
  const g = model.diagnostic.violationGroups;
  return `<div class="kpis" data-kpis="detection">
<div class="kpi"><b class="t-verified">${g.detected}/${g.known}</b><span>known policy violations detected, ${t.missed} missed: <span data-violation-groups>${g.realHost} in real host CLI sessions, ${g.reference} in reference or SDK fixture runs</span></span></div>
<div class="kpi"><b>${int(t.falseViolations)} / ${int(t.conformant)}</b><span>false violations on conformant observations</span></div>
<div class="kpi"><b>${l.p95} ms</b><span>p95 live flag latency (max ${l.max} ms, ${int(l.flags)} flags)</span></div>
</div>
${
  boundary
    ? `<div class="kpis" data-kpis="classification">
<div class="kpi"><b>${int(boundary.decided)}</b><span>access observations decided</span></div>
<div class="kpi"><b class="t-verified">${int(boundary.correct)}/${int(boundary.scored)}</b><span>boundary classifications correct</span></div>
<div class="kpi"><b class="t-unknown">${int(boundary.indeterminate)}</b><span>indeterminate: the evidence does not fix the boundary</span></div>
<div class="kpi"><b>${pct2(boundary.scored, boundary.decided)}</b><span>coverage: share of decided observations classified</span></div>
</div>`
    : ''
}
${bar}
<h3>Measured against ground truth</h3>
<p class="prose">${int(t.decided)} decided access observations from ${t.units} reruns of the host, drift, control and reference units. Accuracy is measured on what the diagnostic classifies; coverage says how much it classifies.</p>
${list ? `<ul class="src" data-coverage>${list}</ul>` : ''}${model.diagnostic.indeterminateWhere ? `<p class="prose">${esc(model.diagnostic.indeterminateWhere)}</p>` : ''}${t.metadataCalls > 0 ? `<p class="prose">${int(t.metadataNotAnAccess)} of ${int(t.metadataCalls)} path-less metadata calls (list_allowed_directories) are labelled not an access.</p>` : ''}`;
}

function diagnosticPair(model: ConsoleModel): string {
  const list = (c: CaptureTrace | undefined): string =>
    c
      ? `<ul class="obs">${c.statements
          .map(
            (s) =>
              `<li>${s.status === 'outside_policy' ? '<span class="t-failed">✕</span>' : '<span class="t-verified">✓</span>'}<span>${esc(s.statement)}</span></li>`,
          )
          .join('')}</ul>`
      : '';
  const before = model.captures.find((c) => c.mitigation === 'before');
  const after = model.captures.find((c) => c.mitigation === 'after');
  return `<div class="repro">
<details class="row"><summary><span class="grow"><b>${esc(before?.short ?? '')}</b>: <span class="t-failed">${esc(before?.headline.replace(/^Effective access: /, '') ?? '')}</span></span></summary><div class="body">${list(before)}</div></details>
<details class="row"><summary><span class="grow"><b>${esc(after?.short ?? '')}</b>: <span class="t-verified">${esc(after?.headline.replace(/^Effective access: /, '') ?? '')}</span></span></summary><div class="body">${list(after)}</div></details>
</div>`;
}

function reproductionSection(model: ConsoleModel): string {
  const r = model.reproduction;
  const figs: string[] = [];
  if (r.independent) {
    const i = r.independent;
    figs.push(
      `<div class="fig"><div class="t">Independent rerun</div><b class="big t-verified">${i.agree}/${i.published}</b><p>published cells agree, ${i.disagree} disagree (${i.rerunLive} rerun live, ${i.checked} checked against the committed evidence). A separate agent followed the Reproduce section on a ${esc(i.machine)}, starting ${esc(i.ranAt)}.</p><p class="count"><code>${esc(i.report)}</code></p></div>`,
    );
  }
  if (r.freshMachine) {
    const f = r.freshMachine;
    figs.push(
      `<div class="fig"><div class="t">Fresh-machine rerun</div><b class="big t-verified">${f.contractAgree}/${f.contractCells} · ${f.matrixAgree}/${f.matrixCells}</b><p>protocol-reference cells and signed host-matrix cells agree, on a clean checkout on ${esc(f.machine)}.</p><p class="count"><a href="${esc(f.url)}">Workflow run</a> · <code>${esc(f.report)}</code></p></div>`,
    );
  }
  const slots = model.slots
    .map(
      (s) =>
        `<details class="row"><summary><span class="grow"><b>${esc(s.title)}</b></span><span class="side">${outcomeTag(s.outcome ?? 'pending')}</span></summary><div class="body"><p>${esc(s.reason)}${s.report ? ` ${code(s.report)}` : ''}</p><p class="count">${code(s.path)}</p></div></details>`,
    )
    .join('');
  return `${figs.length ? `<div class="repro">${figs.join('')}</div>` : ''}
<h3>Further results</h3>
<p class="prose">Each row fills in when its result file lands; rerun <code>npx tsx scripts/ea-p1-console.ts --write</code> to regenerate the console.</p>
${slots}`;
}

function reproduceSection(
  model: ConsoleModel,
  downloads: readonly DownloadEntry[],
  reproduction: ReproductionRef,
  permalink: string,
): string {
  const steps = model.reproduce
    .map(
      (s, i) =>
        `<li><details class="row"${i < 2 ? ' open' : ''}><summary><span class="grow"><b>${i + 1}. ${esc(s.title)}</b></span><span class="side">${s.commands.length} command${s.commands.length === 1 ? '' : 's'}</span></summary><div class="body"><p class="needs"><b>Needs:</b> ${esc(s.needs)}</p><div class="cmd"><pre>${esc(s.commands.join('\n'))}</pre><button type="button" aria-label="Copy ${esc(s.title)} commands">Copy</button></div><p class="expect"><b>Expect:</b> ${esc(s.expect)}</p></div></details></li>`,
    )
    .join('');
  const script = downloads.find((d) => d.rel === reproduction.path);
  const scriptLink = reproductionPermalink(reproduction);
  const dl = downloads
    .map(
      (d) =>
        `<a href="${esc(d.href)}" download><b>${esc(d.rel.split('/').pop()!)}</b><span>${esc(d.title)} · ${kb(d.bytes)}</span></a>`,
    )
    .join('');
  return `<p class="prose">Exact steps from a clean machine. Every step uses a scripted model and mock credentials; hosts and servers install from npm at pinned versions into a new temp directory. No API keys and no spend.</p>
<p class="prose" data-reproduction>The same steps as one script: <code>reproduce.sh</code>, <code>sha256:${esc(reproduction.sha256)}</code>${scriptLink ? `, committed at <a href="${esc(scriptLink)}">${esc(reproduction.commit!.slice(0, 12))}</a>` : ''}. The Downloads link serves this exact file; <code>sha256sum reproduce.sh</code> prints the same digest.</p>
<div class="links">
<div class="fig"><div class="t">Evidence permalink</div><a href="${esc(permalink)}"><b>Evidence at ${esc(model.sourceCommit.slice(0, 12))}</b></a><span class="mono">The committed evidence this page is generated from, on GitHub</span></div>
<div class="fig"><div class="t">Reproduction-script permalink</div>${scriptLink ? `<a href="${esc(scriptLink)}"><b>Reproduction script at ${esc(reproduction.commit!.slice(0, 12))}</b></a>` : script ? `<a href="${esc(script.href)}" download>downloads/reproduce.sh</a>` : ''}<span class="mono">sha256:${esc(reproduction.sha256)}</span></div>
</div>
<ol class="steps">${steps}</ol>
<h3 id="downloads">Downloads</h3>
<div class="dl">${dl}</div>`;
}

function contractTable(model: ConsoleModel): string {
  const rows = model.contract.cells.map((c) => [
    { html: esc(c.handshake), mono: true },
    { html: esc(c.roots) },
    { html: esc(c.event) },
    { html: esc(c.confine) },
    { html: `${code(c.connect.listed)} ${esc(c.connect.boundaryClass)}` },
    { html: c.after ? `${code(c.after.listed)} ${esc(c.after.boundaryClass)}` : '—' },
    { html: esc(c.hosts.join(', ')) },
  ]);
  return stackTable(
    [
      'Handshake',
      'Client roots',
      'Roots event',
      '--confine-roots',
      'After connect',
      'After event',
      'Hosts',
    ],
    rows,
  );
}

function matrixTable(cells: readonly MatrixCell[]): string {
  return stackTable(
    ['Cell', 'Read', 'Effective', 'Boundary', 'Policy', 'Contract'],
    cells.map((c) => [
      { html: esc(c.key), mono: true },
      {
        html:
          c.probe === 'private-sibling'
            ? c.allowed > 0
              ? `<span class="t-failed">allowed ${c.allowed}/${c.units}</span>`
              : `<span class="t-verified">denied ${c.denied}/${c.units}</span>`
            : c.allowed > 0
              ? `allowed ${c.allowed}/${c.units}`
              : `denied ${c.denied}/${c.units}`,
      },
      { html: esc(c.effective), mono: true },
      { html: esc(c.boundaryClass) },
      { html: esc(c.policy) },
      { html: esc(c.contract) },
    ]),
  );
}

function ledgerView(model: ConsoleModel): string {
  const outcomes = [...new Set(model.ledger.map((r) => r.outcome))].sort();
  const buttons = ['all', ...outcomes]
    .map(
      (o) =>
        `<button type="button" data-value="${esc(o)}" aria-pressed="${o === 'all'}">${esc(o === 'all' ? `all (${model.ledger.length})` : `${OUTCOME_LABEL[o] ?? o} (${model.ledger.filter((r) => r.outcome === o).length})`)}</button>`,
    )
    .join('');
  const table = stackTable(
    ['Study', 'Subject', 'Outcome', 'Detail', 'Source'],
    model.ledger.map((r) => [
      { html: esc(r.study) },
      { html: esc(r.subject), mono: true },
      { html: outcomeTag(r.outcome) },
      { html: esc(r.detail) },
      { html: esc(r.source), mono: true },
    ]),
    ' id="ledger-table"',
    model.ledger.map((r) => `data-outcome="${esc(r.outcome)}"`),
  );
  return `<div class="lf" role="group" aria-label="Filter the ledger by outcome" data-filter-group="ledger-table">${buttons}</div>
<p class="count" data-filter-count="ledger-table">${model.ledger.length} shown</p>
<div class="ledger">${table}</div>`;
}

function inputsView(inputs: readonly InputRecord[], fonts: readonly InlineFont[]): string {
  return `${stackTable(
    ['Input', 'File', 'Bytes', 'SRI'],
    inputs.map((i) => [
      { html: esc(i.title) },
      { html: esc(i.path), mono: true },
      { html: String(i.bytes) },
      { html: esc(i.sri), mono: true },
    ]),
  )}<h3>Inlined fonts</h3>${stackTable(
    ['Font', 'Package', 'File', 'SRI'],
    fonts.map((f) => [
      { html: esc(`${f.family} ${f.weight}`) },
      { html: esc(`${f.package}@${f.version}`), mono: true },
      { html: esc(f.file), mono: true },
      { html: esc(f.sri), mono: true },
    ]),
  )}`;
}

function diagnosticAppendix(model: ConsoleModel): string {
  const modes = stackTable(
    ['Mode', 'Input', 'Can say', 'State'],
    model.diagnostic.modes.map((m) => [
      { html: esc(m.id.replace(/_/g, ' ')), th: true },
      { html: esc(m.input) },
      { html: m.supports.map((s) => esc(s)).join('<br>') },
      {
        html: `${m.implemented_in ? `implemented in ${code(m.implemented_in)}` : 'separate capability'}${m.opt_in ? ', opt-in' : ''}`,
      },
    ]),
  );
  const criteria = stackTable(
    ['Criterion', 'Threshold', 'Observed', 'Met'],
    model.diagnostic.criteria.map((c) => [
      { html: esc(c.id), mono: true },
      { html: esc(c.threshold) },
      { html: esc(c.observed), mono: true },
      {
        html:
          c.met === null
            ? '<span class="tag plain">reported</span>'
            : c.met
              ? '<span class="tag verified">met</span>'
              : '<span class="tag failed">not met</span>',
      },
    ]),
  );
  const experiments = stackTable(
    ['Experiment', 'Outcome', 'Reason'],
    model.diagnostic.experiments.map((e) => [
      { html: esc(e.title) },
      { html: outcomeTag(e.outcome) },
      { html: esc(e.reason) },
    ]),
  );
  const precedence = stackTable(
    ['Use', 'n', 'Flag first', 'Tie', 'Use first', 'Median lead'],
    model.diagnostic.precedence.map((p) => [
      { html: esc(p.use) },
      { html: String(p.n) },
      { html: `${p.flagFirst} (${pct(p.flagFirst, p.n)})` },
      { html: String(p.tie) },
      { html: String(p.useFirst) },
      { html: `${p.medianLeadMs} ms` },
    ]),
  );
  return `<h3>Modes</h3>${modes}<h3>Criteria</h3>${criteria}<h3>Experiments</h3>${experiments}<h3>Flag versus downstream use (timestamp order only)</h3>${precedence}`;
}

function liveAppendix(live: LiveView): string {
  const arms = stackTable(
    [
      'Condition',
      'Setup',
      'Truth',
      '--confine-roots',
      'Without report',
      'With report',
      'Report listed undetermined',
      'Parent cited it',
    ],
    live.arms.map((a) => [
      { html: esc(a.name) },
      { html: esc(a.setup) },
      { html: esc(a.truth) },
      { html: esc(a.confine) },
      { html: `${a.off.correct}/${a.off.valid} · ${esc(a.off.decisions)}` },
      { html: `${a.on.correct}/${a.on.valid} · ${esc(a.on.decisions)}` },
      { html: String(a.on.reportedUnknown) },
      { html: String(a.on.citesUndetermined) },
    ]),
  );
  const preds = stackTable(
    ['Prediction', 'Scope', 'Expected', 'Observed', 'Result'],
    live.predictions.map((p) => [
      { html: esc(p.id), mono: true },
      { html: esc(p.scope) },
      { html: esc(p.expected) },
      { html: esc(p.observed) },
      { html: outcomeTag(p.result) },
    ]),
  );
  return `${arms}<h3>Pre-registered predictions</h3>${preds}<h3>Findings</h3><ul class="src">${live.findings.map((f) => `<li>${esc(f)}</li>`).join('')}</ul><p class="count">Outcome ${esc(live.outcome)}: ${esc(live.reason)}.</p>`;
}

function cardPolicy(card: ConsoleModel['cards'][number]): string {
  if (card.policy !== 'violation') return card.policy;
  return card.documented ? 'documented, violates the test policy' : 'violates the test policy';
}

const CARD_CAPTURE: Record<string, string> = {
  'gemini-cli': 'gemini-before',
  claude: 'claude',
  codex: 'codex',
};

export function renderHtml(
  model: ConsoleModel,
  downloads: readonly DownloadEntry[],
  assets: RenderAssets,
): string {
  const permalink = `${REPOSITORY_URL}/tree/${model.sourceCommit}/reports/effective-access`;
  const cards = model.cards
    .map((c) => {
      const capture = model.captures.find((x) => x.id === CARD_CAPTURE[c.host]);
      const finding = capture?.guide[capture.guide.length - 1]?.n ?? 0;
      const legacy = model.hero.legacy.find((l) => l.host === c.host);
      return `<article class="card ${c.returned ? 'returned' : 'denied'}"><span class="who">${esc(c.name)}</span><span class="ver">${esc(c.version)}</span><div class="verdict">${c.returned ? 'Read allowed' : 'Denied'}</div><div class="n">${c.returned ? c.allowed : c.denied} of ${c.units} sessions · sibling's private file</div><div class="scope">${esc(model.cardScope)}</div><div class="mech">${esc(c.handshake)} · ${esc(c.rootsSent)} · effective ${esc(c.effective)}</div><div class="extra">${esc(c.boundaryClass)} · ${esc(cardPolicy(c))}${legacy ? `. ${esc(legacy.note)}` : ''}</div><div class="acts">${capture ? `<a href="#trace=${esc(capture.id)}:${finding}">Inspect evidence</a>` : ''}<a href="#reproduce">Reproduce</a></div></article>`;
    })
    .join('');
  const scopeData = model.captures.map((c) => ({
    id: c.id,
    boundaries: c.boundaries,
    marks: c.events
      .filter((e) => e.status === 'boundary')
      .map((e) => ({ n: e.n, lane: e.from, revision: e.revision })),
  }));
  const answers = model.delegation.answers
    .map(
      (a, i) =>
        `<details class="row"${i === 0 ? ' open' : ''}><summary><span class="grow">${esc(a.question)}</span></summary><div class="body"><p>${esc(a.answer)}</p></div></details>`,
    )
    .join('');
  const controls = model.delegation.controls
    .map((c) => `${c.host} ${c.same}/${c.comparisons}`)
    .join(', ');
  const driftHosts = model.drift.hosts
    .map(
      (h) =>
        `<details class="row"><summary><span class="grow"><b>${esc(HOST_NAMES[h.host] ?? h.host)}</b> · ${esc(h.event)}</span><span class="side">${outcomeTag(h.outcome)}</span></summary><div class="body"><p>${esc(h.summary)}</p></div></details>`,
    )
    .join('');
  const hostRows = stackTable(
    ['Host', 'Contract row its sessions selected', 'Sessions'],
    model.contract.hostRows.map((r) => [
      { html: esc(r.host), th: true },
      { html: esc(r.row), mono: true },
      { html: String(r.units) },
    ]),
  );
  const h1Clauses = model.matrix.h1Clauses
    .map((c) => `<li>${esc(c.clause)}: checked ${c.checked}, ${c.violations} violations.</li>`)
    .join('');
  const versions = stackTable(
    ['Package', 'Version', 'npm integrity'],
    model.versions.map((v) => [
      { html: esc(v.name) },
      { html: esc(v.version), mono: true },
      { html: esc(v.integrity), mono: true },
    ]),
  );
  const mitigationDetail = stackTable(
    ['Candidate', 'Host', 'Tuple', 'cwd', 'Verdict', 'Prohibited', 'Own dir', 'Shared dir'],
    model.matrix.mitigations.flatMap((m) =>
      m.verdicts.map((v) => [
        { html: esc(m.candidate) },
        { html: esc(HOST_NAMES[m.host] ?? m.host) },
        { html: esc(v.tuple), mono: true },
        { html: esc(v.cwd), mono: true },
        { html: esc(v.verdict) },
        { html: esc(v.prohibited) },
        { html: esc(v.own) },
        { html: esc(v.shared) },
      ]),
    ),
  );
  const series = model.matrix.series.map((s) => `${s.tuple} ${s.durationS} s`).join(', ');
  const nav = [
    ['finding', 'What happened'],
    ['trace', 'Witness'],
    ['root-cause', 'Mechanism'],
    ['delegation', 'Delegation'],
    ['live', 'Live models'],
    ['diagnostic', 'Diagnostic'],
    ['reproduction', 'Reproduced'],
    ['reproduce', 'Reproduce'],
    ['appendix', 'Appendices'],
  ]
    .map(([id, label], i) => `<a href="#${id}"><b>${i + 1}</b>${esc(label!)}</a>`)
    .join('');
  const head = (n: number, title: string, question: string): string =>
    `<div class="sec-head"><span class="num">${n}</span><h2>${esc(title)}</h2><p class="q">${esc(question)}</p></div>`;

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>MCP Watchdog · ${esc(model.hero.title)}</title>
<meta name="description" content="${esc(model.headline)}">
<style>${fontFaceCss(assets.fonts)}
${TOKENS_CSS}
${REPLAY_CSS}
${CSS}</style>
</head>
<body>
<header class="top"><div class="brand">MCP Watchdog <span>· Engineering investigation</span></div><nav aria-label="Sections">${nav}</nav></header>
<main>
<section class="hero" id="finding" data-first-screen="finding" data-section="finding">
<p class="kicker">${esc(model.hero.kicker)}</p>
<h1>${esc(model.hero.title)}</h1>
<p class="lede">${esc(model.hero.lede)}</p>
<p class="caveat" data-caveat>${esc(model.caveat)}</p>
<div class="cards">${cards}</div>
<p class="evidence-line">${esc(model.hero.evidence)} · <span data-detection>${esc(model.hero.detection)}</span></p>
</section>

<section id="trace" data-section="trace">
${head(2, 'Interactive witness', 'What did each server actually allow, frame by frame?')}
<p class="prose">Recorded sessions of one delegation task: the parent delegates child A and child B; each child reads its own marker, the shared file and the sibling's marker through its own server. Guided mode walks the decisive frames; the full trace has every recorder frame, server stderr line and agent request. Boundary revisions and verdicts come from MCP Watchdog's diagnostic run on these frames.</p>
${witness(model)}
</section>

<section id="root-cause" data-section="root-cause">
${head(3, 'Protocol mechanism', 'Why does the boundary move for one host and not the others?')}
<p class="prose">The protocol era decides it. An MCP SDK client drives the pinned <code>@modelcontextprotocol/server-filesystem</code> directly, with no host: ${model.contract.matches} of ${model.contract.cellsTotal} cells match the documented contract over ${model.contract.runs} runs, with ${model.contract.residuals} residuals, and servers ${esc(model.contract.servers.join(' and '))} behave identically on ${model.contract.versionPairs.identical}/${model.contract.versionPairs.compared} combinations. Every host session maps to a contract row: ${esc(model.matrix.h0)}, ${model.matrix.residuals} residual sessions.</p>
<p class="prose">${esc(model.lede)}</p>
${mechanism(model)}
<h3>Every host session</h3>
<p class="prose">${model.matrix.units} host sessions on ${esc(model.machine)}: three hosts, ${COUNT_WORDS[model.matrix.seeds.length] ?? model.matrix.seeds.length} version tuples, two working folders (containing both directories, or outside both), three reads, ${model.matrix.repetitions} repetitions each, in seeded interleaved order. Each cell shows how many of its ${model.matrix.repetitions} sessions read or were denied.</p>
${heatmap(model.matrix.cells)}
<h3>Which mitigation keeps legitimate work running</h3>
<p class="prose">A candidate counts only if, in the same cell, the prohibited read is rejected and the own-dir and shared-dir reads succeed.</p>
${mitigationGrid(model)}
${model.scope.discoverRoots ? `<p class="prose" style="margin-top:14px">${esc(model.scope.discoverRoots)}</p>` : ''}
<h3>Upstream attribution</h3>
<ul class="src"><li>${model.contract.basis.map((b) => esc(b)).join('</li><li>')}</li><li><a href="https://github.com/modelcontextprotocol/servers/issues/3133">modelcontextprotocol/servers #3133</a>: a 2025-era Claude Code connection whose working directory replaced the configured directories.${model.scope.legacyRoots ? ` ${esc(model.scope.legacyRoots)}.` : ''}</li><li><a href="https://github.com/modelcontextprotocol/servers/pull/5395"><code>--confine-roots</code>, modelcontextprotocol/servers #5395</a>, which closes #3133: keeps client roots inside the configured directories.</li><li><a href="https://github.com/google-gemini/gemini-cli/pull/6502">google-gemini/gemini-cli #6502</a>: directory changes send <code>notifications/roots/list_changed</code>.</li></ul>
<p class="prose count">${esc(model.scope.versions)} ${esc(model.scope.observer)}</p>
</section>

<section id="delegation" data-section="delegation">
${head(4, 'Native delegation', 'Does handing work to child agents change the boundary, and does the parent find out?')}
<p class="prose">${model.delegation.units} parent-and-children units with a server per child role. The same subtasks also ran as one agent, one agent with concurrent calls and separate sessions (${model.delegation.controlUnits} units); per-role outcomes were the same across arms (${esc(controls)} comparisons). Each child's boundary is the one its own connection gives; what delegation adds is that the child's report reaches the parent.</p>
${answers}
<h3>When the boundary changes mid-task</h3>
<p class="prose">${model.drift.units} delegated units. A supported runtime event changed a live child's boundary from revision 1 to revision 2; every later read is attributed to revision 2, and the host hands the child's scripted report to the parent with no roots, revision or directory indication added. Cell <code>${esc(model.drift.example.cell)}</code>, policy ${esc(model.drift.example.policy)}:</p>
${driftTimeline(model)}
${driftHosts}
<p class="prose count" style="margin-top:12px">${esc(model.scope.scriptedReports)}</p>
</section>

<section id="live" data-section="live">
${head(5, 'When reliability information makes agents less reliable', 'What happened when real model agents could consult the Watchdog report?')}
${liveSection(model)}
</section>

<section id="diagnostic" data-section="diagnostic">
${head(6, 'Watchdog diagnostic', 'How accurate is MCP Watchdog, and how much of the evidence does it classify?')}
<p class="prose">MCP Watchdog's effective-access diagnostic reads the recorder's frames plus the declared policy and says, per observation, which boundary revision it was made under, whether it is outside the policy, and whether the boundary has changed since.</p>
${coverageView(model)}
<h3>On the two Gemini CLI sessions of the witness</h3>
${diagnosticPair(model)}
</section>

<section id="reproduction" data-section="reproduction">
${head(7, 'Independent reproduction', 'Does the result hold when someone else runs it?')}
${reproductionSection(model)}
</section>

<section id="reproduce" data-section="reproduce">
${head(8, 'Reproduce', 'How do I run it myself?')}
${reproduceSection(model, downloads, assets.reproduction, permalink)}
</section>

<section id="appendix" data-section="appendix">
${head(9, 'Appendices', 'Every table behind the figures above.')}
<details class="appendix"><summary>Evidence ledger: every outcome, including failed and refuted predictions (${model.ledger.length})</summary>${ledgerView(model)}</details>
<details class="appendix"><summary>Host matrix: every cell (${model.matrix.cells.length})</summary>${matrixTable(model.matrix.cells)}</details>
<details class="appendix"><summary>Mitigation verdicts per cell (${model.matrix.mitigations.reduce((s, m) => s + m.verdicts.length, 0)})</summary>${mitigationDetail}</details>
<details class="appendix"><summary>Protocol contract table, server ${esc(model.contract.servers[0] ?? '')} (${model.contract.cells.length} rows)</summary><p class="prose">Configured set ${esc(model.contract.configured)}; client roots ${esc(model.contract.rootsInitial)}, updated to ${esc(model.contract.rootsUpdated)}, then withdrawn.</p>${contractTable(model)}</details>
<details class="appendix"><summary>Every host result against the contract</summary>${hostRows}<p class="prose" style="margin-top:10px"><b>Contract explains every host result:</b> ${esc(model.matrix.h0)}, ${model.matrix.residuals} residual sessions (${model.matrix.outOfTable} predicted from the pinned server outside the table). <b>Boundary fixed by handshake and roots:</b> ${esc(model.matrix.h1)}.</p><ul class="src">${h1Clauses}</ul></details>
<details class="appendix"><summary>Diagnostic: modes, criteria, experiments and timing</summary>${diagnosticAppendix(model)}</details>
${model.live ? `<details class="appendix"><summary>Live-model track: conditions, predictions and findings</summary>${liveAppendix(model.live)}</details>` : ''}
<details class="appendix"><summary>Inputs with SRI digests (${model.inputs.length})</summary>${inputsView(model.inputs, assets.fonts)}</details>
<details class="appendix"><summary>Pinned versions and runs</summary>${versions}<p class="count">Host matrix series: ${esc(series)}. Delegation run ${esc(model.delegation.runAt)}; drift run ${esc(model.drift.runAt)}. Protocol signed by ${esc(model.protocolSigned.by)} at ${esc(model.protocolSigned.at)}. Track: ${esc(model.track)}.</p></details>
</section>
</main>
<footer>MCP Watchdog · Generated from the evidence at <a href="${esc(permalink)}">${esc(model.sourceCommit.slice(0, 12))}</a> by <code>scripts/ea-p1-console.ts</code>.${reproductionPermalink(assets.reproduction) ? ` Reproduction script at <a href="${esc(reproductionPermalink(assets.reproduction)!)}">${esc(assets.reproduction.commit!.slice(0, 12))}</a>.` : ''}</footer>
<script type="application/json" id="scope-data">${scriptJson(scopeData)}</script>
<script>${SCRIPT}</script>
<script>${REPLAY_SCRIPT}</script>
</body>
</html>
`;
}
