/**
 * Trace replay with an evidence inspector, for any recorded run.
 *
 * Input is plain data: lanes (the lifelines), traces of events between lanes,
 * a guided path of decisive events per trace, and per event the interpreted
 * fields, the raw record and how its actor was attributed. Nothing here knows
 * the experiment; a page adds domain views by listening for the
 * `replay:step` event the root element dispatches on every move
 * (`detail: { trace, n }`) and by passing per-trace HTML in `panels`, shown
 * only while that trace is selected.
 *
 * The page stays one standalone file: markup, CSS and the client script are
 * all strings, with no external requests.
 */

import { esc, scriptJson } from './html';
import { STATUS_ROLES, type StatusRole } from './tokens';

export interface ReplayLane {
  readonly id: string;
  readonly label: string;
  readonly short: string;
}

export interface ReplayEvent {
  /** Index into the trace's events; also the permalink id. */
  readonly n: number;
  readonly atMs: number;
  readonly from: string;
  readonly to: string | null;
  readonly label: string;
  readonly role: StatusRole | null;
  /** Filter category; one of the config's categories. */
  readonly category: string;
  /** Short tag after the label, e.g. a revision number. */
  readonly marker?: string | null;
  /** Drawn as a dot in the actor colour instead of a neutral one (e.g. agent requests). */
  readonly actor?: boolean;
  /** Where the event was measured, shown in the inspector. */
  readonly instrument: string;
  /** Interpreted fields, in display order. */
  readonly fields: ReadonlyArray<readonly [string, string]>;
  readonly raw: unknown;
  /** `basis` null: not attributed; `text` then says why. */
  readonly attribution: { readonly basis: 'observed' | 'inferred' | null; readonly text: string };
}

export interface ReplayTrace {
  readonly id: string;
  readonly label: string;
  readonly short: string;
  readonly guide: ReadonlyArray<{ n: number; step: string; caption: string }>;
  readonly events: readonly ReplayEvent[];
}

export interface ReplayConfig {
  readonly id: string;
  readonly inspectorId: string;
  /** URL fragment key: `#<hashKey>=<trace>:<n>`. */
  readonly hashKey: string;
  readonly ariaLabel: string;
  readonly lanes: readonly ReplayLane[];
  readonly categories: readonly string[];
  readonly traces: readonly ReplayTrace[];
  /** The role the "next" jump and its key go to, e.g. failed → "Next failure". */
  readonly focus: { readonly role: StatusRole; readonly label: string; readonly key: string };
  /** HTML above the body (e.g. a pairing statement); elements may carry `data-for="<trace ids>"`. */
  readonly header?: string;
  /** Per-trace HTML under the event list, e.g. a domain diagram that listens to `replay:step`. */
  readonly panels?: Readonly<Record<string, string>>;
}

const LANE_W = 34;

export const REPLAY_CSS = `
.console{background:var(--graphite);color:var(--c-text);border-radius:6px;padding:14px;margin:0 0 8px}
.console a{color:var(--cobalt-dk)}
.c-bar{display:flex;gap:12px;flex-wrap:wrap;align-items:center;justify-content:space-between;margin-bottom:10px}
.seg{display:flex;gap:2px;background:var(--graphite2);border-radius:5px;padding:2px;flex-wrap:wrap}
.seg button{min-height:40px;padding:0 12px;border:0;border-radius:4px;background:transparent;color:var(--c-muted);font:550 13.5px var(--sans);cursor:pointer}
.seg button[aria-selected=true],.seg button[aria-pressed=true]{background:var(--graphite3);color:#fff}
.c-body{display:grid;grid-template-columns:minmax(0,1fr) 360px;gap:14px;align-items:start}
.c-main{min-width:0;display:flex;flex-direction:column;gap:12px}
.guide-list{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:6px}
.guide-list[hidden]{display:none}
.guide-list li button{width:100%;text-align:left;display:grid;grid-template-columns:28px minmax(0,1fr);gap:4px 10px;padding:10px 12px;border:1px solid var(--graphite3);border-radius:5px;background:var(--graphite2);color:var(--c-text);cursor:pointer;font:15px/1.5 var(--sans);opacity:.62}
.guide-list li button[aria-current=true]{opacity:1;border-color:var(--cobalt-dk);background:#202a3e}
.guide-list .k{grid-row:span 2;font:600 13px var(--mono);color:var(--c-muted);padding-top:2px}
.guide-list .s{font-weight:650;font-size:14px}
.guide-list .s .lbl{font:12.5px var(--mono);color:var(--c-muted);font-weight:400;margin-left:8px}
.guide-list .c{grid-column:2;color:var(--c-text)}
.filters{display:flex;gap:6px;flex-wrap:wrap;align-items:center;font-size:13px;color:var(--c-muted)}
.filters button{min-height:36px;padding:0 10px;border-radius:4px;border:1px solid var(--graphite3);background:transparent;color:var(--c-muted);cursor:pointer;font:550 13px var(--sans)}
.filters button[aria-pressed=true]{background:var(--graphite3);color:#fff}
.events{background:var(--graphite2);border-radius:5px;max-height:520px;overflow:auto;margin-top:8px}
.lanes,.ev{display:grid;grid-template-columns:64px var(--lanes-w) minmax(0,1fr);align-items:center}
.lanes{position:sticky;top:0;background:var(--graphite2);border-bottom:1px solid var(--graphite3);z-index:1;font-size:10.5px;color:var(--c-muted);height:58px;overflow:hidden}
.lanes .cols{display:grid;grid-template-columns:repeat(var(--lanes-n),${LANE_W}px);height:100%}
.lanes .cols span{writing-mode:vertical-rl;transform:rotate(180deg);text-align:left;padding:4px 0;font-weight:600;line-height:${LANE_W}px;white-space:nowrap}
.ev{width:100%;border:0;border-bottom:1px solid #222b3c;background:transparent;text-align:left;cursor:pointer;min-height:30px;padding:0;font:13px var(--sans);color:var(--c-text)}
.ev:hover{background:#222c40}
.ev[aria-current=true]{background:#2a3754;box-shadow:inset 3px 0 0 var(--cobalt-dk)}
.ev .t{font:11.5px var(--mono);color:var(--c-muted);padding-left:8px}
.strip{position:relative;height:30px;--c:var(--c-muted)}
.strip i{position:absolute;top:0;bottom:0;width:1px;background:#2c3649}
.strip .dot{position:absolute;top:10px;width:10px;height:10px;border-radius:50%;background:var(--c);margin-left:12px}
.strip .bar{position:absolute;top:14px;height:2px;background:var(--c)}
.strip .bar.inferred{background:repeating-linear-gradient(90deg,var(--c) 0 4px,transparent 4px 7px)}
.strip .bar::after{content:"";position:absolute;top:-4px;border:5px solid transparent}
.strip .bar.r::after{right:-6px;border-left-color:var(--c)}
.strip .bar.l::after{left:-6px;border-right-color:var(--c)}
.ev.actor .strip{--c:var(--cobalt-dk)}
.ev .lbl{padding:4px 10px 4px 8px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ev.key .lbl::before{content:"◆ ";color:var(--cobalt-dk)}
.ev .mk{font:11px var(--mono);color:var(--c-muted);margin-left:6px}
${(['verified', 'changed', 'failed', 'unknown'] as const)
  .map(
    (r) =>
      `.ev.r-${r} .strip{--c:var(--${r}-dk)}.ev.r-${r} .lbl,.guide-list .r-${r} .s{color:var(--${r}-dk)}`,
  )
  .join('\n')}
.ev.r-failed .lbl{font-weight:600}
.ev.r-changed .strip .dot{border-radius:2px}
.inspector{background:var(--graphite2);border-radius:5px;padding:10px 12px;position:sticky;top:60px}
.inspector .nav{display:flex;gap:6px;align-items:center;flex-wrap:wrap;margin-bottom:10px}
.inspector .nav button{min-height:40px;min-width:40px;border:1px solid var(--graphite3);background:var(--graphite);color:var(--c-text);border-radius:4px;cursor:pointer;font:600 13.5px var(--sans);padding:0 10px}
.inspector .nav button:disabled{opacity:.4;cursor:default}
.inspector .pos{font:12px var(--mono);color:var(--c-muted);margin-left:auto}
.inspector .itabs{margin-bottom:8px}
.inspector dl{display:grid;grid-template-columns:88px minmax(0,1fr);gap:5px 8px;margin:0;font-size:13px}
.inspector dt{color:var(--c-muted)}
.inspector dd{margin:0;word-break:break-word}
.inspector pre{max-height:340px;overflow:auto;background:var(--graphite);border-radius:4px;padding:10px;margin:0;white-space:pre-wrap;word-break:break-word;font-size:12px;color:var(--c-text)}
.inspector .role{font-weight:650}
${(['verified', 'changed', 'failed', 'unknown'] as const).map((r) => `.inspector .role.${r}{color:var(--${r}-dk)}`).join('')}
.basis{font-weight:650}
.basis.observed{color:var(--verified-dk)}
.basis.inferred{color:var(--unknown-dk)}
.console .roles{color:var(--c-muted);margin:10px 0 0}
.console .roles b{color:var(--c-text);font-weight:600}
${(['verified', 'changed', 'failed', 'unknown'] as const).map((r) => `.console .sw-${r}{background:var(--${r}-dk)}`).join('')}
.keys{font-size:12.5px;color:var(--c-muted);margin:10px 0 0}
.console kbd{border-color:var(--graphite3);color:var(--c-text);background:var(--graphite2)}
@media (max-width:980px){
  .c-body{grid-template-columns:1fr}
  .inspector{position:static}
}
@media (max-width:760px){
  .console{padding:10px;margin:0 -8px}
  .lanes{display:none}
  .ev{grid-template-columns:58px minmax(0,1fr)}
  .ev .strip{display:none}
  .ev .lbl{white-space:normal}
}
`;

export const REPLAY_SCRIPT = `
(() => {
  const ROLE_LABEL = ${JSON.stringify(Object.fromEntries(Object.entries(STATUS_ROLES).map(([k, v]) => [k, v.label])))};
  const replays = [];
  function init(root) {
    const data = JSON.parse(document.getElementById(root.id + '-data').textContent);
    const insp = document.getElementById(data.inspectorId);
    const lane = Object.fromEntries(data.lanes.map((l) => [l.id, l.label]));
    const state = { trace: data.traces[0].id, mode: 'guided', index: 0, tab: 'interp', cats: new Set(data.categories) };
    const cur = () => data.traces.find((t) => t.id === state.trace);
    const field = (n) => insp.querySelector('[data-f=' + n + ']');
    const visible = (t) => state.mode === 'guided' ? t.guide.map((g) => g.n) : t.events.filter((e) => state.cats.has(e.category)).map((e) => e.n);
    const focusOf = (t) => t.events.filter((x) => x.role === data.focus.role).map((x) => x.n);
    function row(dl, k, v, cls) {
      const dt = document.createElement('dt'); dt.textContent = k;
      const dd = document.createElement('dd'); dd.textContent = v; if (cls) dd.className = cls;
      dl.append(dt, dd);
    }
    function render(opts) {
      const t = cur();
      const e = t.events[state.index];
      root.querySelectorAll('[data-trace-tab]').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.traceTab === t.id)));
      root.querySelectorAll('[data-mode]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.mode === state.mode)));
      root.querySelectorAll('[data-view]').forEach((v) => { v.hidden = v.dataset.view !== state.mode; });
      root.querySelectorAll('[data-for]').forEach((x) => { x.hidden = !x.dataset.for.split(' ').includes(t.id); });
      root.querySelectorAll('.events .ev').forEach((r) => { r.hidden = !state.cats.has(r.dataset.cat); });
      root.querySelectorAll('[aria-current=true]').forEach((x) => x.removeAttribute('aria-current'));
      root.querySelectorAll('[data-for="' + t.id + '"] [data-n="' + state.index + '"]').forEach((x) => {
        x.setAttribute('aria-current', 'true');
        if (opts && opts.scroll && !x.hidden && x.offsetParent) {
          const box = x.closest('.events');
          if (box && (x.offsetTop < box.scrollTop + 58 || x.offsetTop + x.offsetHeight > box.scrollTop + box.clientHeight)) box.scrollTop = Math.max(0, x.offsetTop - box.clientHeight / 2);
          const r = (box || x).getBoundingClientRect();
          if (opts.focus && (r.top < 56 || r.bottom > window.innerHeight)) (box || x).scrollIntoView({ block: 'nearest' });
        }
        if (opts && opts.focus && x.offsetParent) x.focus({ preventScroll: true });
      });
      const list = visible(t);
      const k = list.indexOf(state.index);
      field('pos').textContent = state.mode === 'guided' ? (k >= 0 ? 'step ' + (k + 1) + ' / ' + list.length : 'off the guided path') : 'event ' + (state.index + 1) + ' / ' + t.events.length;
      insp.querySelector('[data-go="-1"]').disabled = !list.some((n) => n < state.index);
      insp.querySelector('[data-go="1"]').disabled = !list.some((n) => n > state.index);
      insp.querySelector('[data-focus]').disabled = focusOf(t).length === 0;
      const dl = field('fields');
      dl.textContent = '';
      row(dl, 'event', e.label);
      if (e.role) row(dl, 'status', ROLE_LABEL[e.role], 'role ' + e.role);
      row(dl, 'time', '+' + (e.atMs / 1000).toFixed(3) + ' s');
      row(dl, 'instrument', e.instrument);
      row(dl, 'lifelines', lane[e.from] + (e.to ? ' \\u2192 ' + lane[e.to] : ''));
      for (const [fk, fv] of e.fields) row(dl, fk, fv);
      field('label').textContent = e.label;
      field('raw').textContent = JSON.stringify(e.raw, null, 2);
      const a = field('attribution');
      a.textContent = '';
      if (e.attribution.basis) {
        const s = document.createElement('span');
        s.className = 'basis ' + e.attribution.basis;
        s.textContent = e.attribution.basis;
        a.append(s, document.createTextNode(' \\u00b7 ' + e.attribution.text));
      } else a.textContent = e.attribution.text;
      insp.querySelectorAll('[data-itab]').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.itab === state.tab)));
      insp.querySelectorAll('[data-ipanel]').forEach((p) => { p.hidden = p.dataset.ipanel !== state.tab; });
      root.dispatchEvent(new CustomEvent('replay:step', { detail: { trace: t.id, n: state.index } }));
      if (opts && opts.hash) history.replaceState(null, '', '#' + data.hashKey + '=' + t.id + ':' + state.index);
    }
    function go(d) {
      const list = visible(cur());
      const next = d > 0 ? list.find((n) => n > state.index) : [...list].reverse().find((n) => n < state.index);
      if (next === undefined) return;
      state.index = next;
      render({ scroll: true, focus: true, hash: true });
    }
    function syncCats() { root.querySelectorAll('[data-cat-toggle]').forEach((b) => b.setAttribute('aria-pressed', String(state.cats.has(b.dataset.catToggle)))); }
    function nextFocus() {
      const t = cur();
      const v = focusOf(t);
      if (!v.length) return;
      const n = v.find((x) => x > state.index) ?? v[0];
      if (state.mode === 'guided' && !t.guide.some((g) => g.n === n)) state.mode = 'full';
      state.cats.add(t.events[n].category);
      syncCats();
      state.index = n;
      render({ scroll: true, focus: true, hash: true });
    }
    function select(id, n, mode) {
      state.trace = id;
      const t = cur();
      state.index = n === undefined ? (t.guide.length ? t.guide[0].n : 0) : Math.max(0, Math.min(t.events.length - 1, n));
      state.mode = mode || (n === undefined || t.guide.some((g) => g.n === state.index) ? 'guided' : 'full');
      render({ scroll: true });
    }
    root.querySelectorAll('[data-trace-tab]').forEach((b) => b.addEventListener('click', () => { select(b.dataset.traceTab, undefined, state.mode); render({ hash: true }); }));
    root.querySelectorAll('[data-mode]').forEach((b) => b.addEventListener('click', () => {
      state.mode = b.dataset.mode;
      const t = cur();
      if (state.mode === 'guided' && !t.guide.some((g) => g.n === state.index) && t.guide.length) state.index = t.guide[0].n;
      render({ scroll: true, hash: true });
    }));
    root.querySelectorAll('[data-cat-toggle]').forEach((b) => b.addEventListener('click', () => {
      const c = b.dataset.catToggle;
      if (state.cats.has(c) && state.cats.size > 1) state.cats.delete(c); else state.cats.add(c);
      syncCats();
      render({});
    }));
    root.querySelectorAll('[data-n]').forEach((b) => b.addEventListener('click', () => { state.index = Number(b.dataset.n); render({ hash: true }); }));
    insp.querySelectorAll('[data-go]').forEach((b) => b.addEventListener('click', () => go(Number(b.dataset.go))));
    insp.querySelector('[data-focus]').addEventListener('click', nextFocus);
    insp.querySelectorAll('[data-itab]').forEach((b) => b.addEventListener('click', () => { state.tab = b.dataset.itab; render({}); }));
    insp.querySelector('[data-copy]').addEventListener('click', (ev) => {
      const b = ev.currentTarget;
      const frag = '#' + data.hashKey + '=' + state.trace + ':' + state.index;
      history.replaceState(null, '', frag);
      const done = () => { b.textContent = 'Link copied'; setTimeout(() => { b.textContent = 'Copy link'; }, 1200); };
      if (navigator.clipboard) navigator.clipboard.writeText(location.href.split('#')[0] + frag).then(done, done); else done();
    });
    const inst = { root, active: false, keys: (ev) => {
      if (ev.key === 'ArrowRight' || ev.key === 'j') { ev.preventDefault(); go(1); }
      else if (ev.key === 'ArrowLeft' || ev.key === 'k') { ev.preventDefault(); go(-1); }
      else if (ev.key === data.focus.key) { ev.preventDefault(); nextFocus(); }
      else if (ev.key === 'g') { ev.preventDefault(); root.querySelector('[data-mode="' + (state.mode === 'guided' ? 'full' : 'guided') + '"]').click(); }
    } };
    if ('IntersectionObserver' in window) new IntersectionObserver((es) => { inst.active = es[0].isIntersecting; }, { threshold: 0.2 }).observe(root);
    const re = new RegExp('^#' + data.hashKey + '=([\\\\w-]+):(\\\\d+)$');
    inst.fromHash = (scroll) => {
      const m = re.exec(location.hash);
      if (!m || !data.traces.some((t) => t.id === m[1])) return false;
      select(m[1], Number(m[2]));
      if (scroll) (root.closest('section') || root).scrollIntoView({ block: 'start' });
      return true;
    };
    replays.push(inst);
    if (!inst.fromHash(true)) select(state.trace);
  }
  document.querySelectorAll('[data-replay]').forEach(init);
  window.addEventListener('hashchange', () => replays.forEach((r) => r.fromHash(true)));
  window.addEventListener('keydown', (ev) => {
    if (ev.metaKey || ev.ctrlKey || ev.altKey) return;
    const t = ev.target;
    if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
    const r = replays.find((x) => x.root.contains(t)) || replays.find((x) => x.active);
    if (r) r.keys(ev);
  });
})();
`;

function strip(lanes: readonly ReplayLane[], e: ReplayEvent): string {
  const index = (id: string): number => lanes.findIndex((l) => l.id === id);
  const grid = lanes.map((_, i) => `<i style="left:${i * LANE_W + LANE_W / 2}px"></i>`).join('');
  const from = index(e.from);
  if (e.to === null) {
    return `<span class="strip">${grid}<span class="dot" style="left:${from * LANE_W}px"></span></span>`;
  }
  const to = index(e.to);
  const left = Math.min(from, to) * LANE_W + LANE_W / 2;
  const width = Math.abs(to - from) * LANE_W;
  const inferred = e.attribution.basis === 'inferred' ? ' inferred' : '';
  return `<span class="strip">${grid}<span class="bar ${to > from ? 'r' : 'l'}${inferred}" style="left:${left}px;width:${width}px"></span></span>`;
}

function guideList(t: ReplayTrace, first: boolean): string {
  const items = t.guide
    .map((g, i) => {
      const e = t.events[g.n]!;
      return `<li><button type="button" class="${e.role ? `r-${e.role}` : ''}" data-n="${g.n}"><span class="k">${i + 1}</span><span class="s">${esc(g.step)}<span class="lbl">${esc(e.label)}</span></span><span class="c">${esc(g.caption)}</span></button></li>`;
    })
    .join('');
  return `<ol class="guide-list" data-for="${esc(t.id)}"${first ? '' : ' hidden'}>${items}</ol>`;
}

function eventRows(lanes: readonly ReplayLane[], t: ReplayTrace): string {
  const key = new Set(t.guide.map((g) => g.n));
  const rows = t.events
    .map((e) => {
      const cls = [e.actor ? 'actor' : '', e.role ? `r-${e.role}` : '', key.has(e.n) ? 'key' : '']
        .filter(Boolean)
        .join(' ');
      const mk = e.marker ? `<span class="mk">${esc(e.marker)}</span>` : '';
      return `<button type="button" class="ev ${cls}" data-n="${e.n}" data-cat="${esc(e.category)}"><span class="t">+${(e.atMs / 1000).toFixed(3)}</span>${strip(lanes, e)}<span class="lbl">${esc(e.label)}${mk}</span></button>`;
    })
    .join('');
  const cols = lanes.map((l) => `<span title="${esc(l.label)}">${esc(l.short)}</span>`).join('');
  return `<div class="events" data-for="${esc(t.id)}" hidden><div class="lanes"><span></span><span class="cols">${cols}</span><span style="padding-left:8px">event · ◆ guided step</span></div>${rows}</div>`;
}

/** Markup, data and the hooks the client script needs; include REPLAY_CSS and REPLAY_SCRIPT once per page. */
export function renderReplay(config: ReplayConfig): string {
  const first = config.traces[0]?.id ?? '';
  const tabs = config.traces
    .map(
      (t) =>
        `<button type="button" role="tab" data-trace-tab="${esc(t.id)}" aria-selected="${t.id === first}" title="${esc(t.label)}">${esc(t.short)}</button>`,
    )
    .join('');
  const panels = config.traces
    .map((t) => {
      const html = config.panels?.[t.id];
      return html
        ? `<div class="r-panel" data-for="${esc(t.id)}"${t.id === first ? '' : ' hidden'}>${html}</div>`
        : '';
    })
    .join('');
  const data = {
    inspectorId: config.inspectorId,
    hashKey: config.hashKey,
    lanes: config.lanes,
    categories: config.categories,
    focus: config.focus,
    traces: config.traces,
  };
  const focusKey = config.focus.key.toUpperCase();
  return `<div class="console" id="${esc(config.id)}" data-replay style="--lanes-n:${config.lanes.length};--lanes-w:${config.lanes.length * LANE_W}px">
<div class="c-bar"><div class="seg" role="tablist" aria-label="${esc(config.ariaLabel)}">${tabs}</div><div class="seg" role="group" aria-label="Replay mode"><button type="button" data-mode="guided" aria-pressed="true">Guided</button><button type="button" data-mode="full" aria-pressed="false">Full trace</button></div></div>
${config.header ?? ''}
<div class="c-body">
<div class="c-main">
<div data-view="guided">${config.traces.map((t) => guideList(t, t.id === first)).join('')}</div>
<div data-view="full" hidden><div class="filters" role="group" aria-label="Event filters">Show ${config.categories.map((k) => `<button type="button" data-cat-toggle="${esc(k)}" aria-pressed="true">${esc(k)}</button>`).join('')}</div>${config.traces.map((t) => eventRows(config.lanes, t)).join('')}</div>
${panels}
</div>
<aside class="inspector" id="${esc(config.inspectorId)}" aria-live="polite" aria-label="Evidence inspector">
<div class="nav"><button type="button" data-go="-1" aria-label="Previous event">←</button><button type="button" data-go="1" aria-label="Next event">→</button><button type="button" data-focus>${esc(config.focus.label)}</button><button type="button" data-copy>Copy link</button><span class="pos" data-f="pos"></span></div>
<div class="seg itabs" role="tablist" aria-label="Inspector view"><button type="button" role="tab" data-itab="interp" aria-selected="true">Interpreted</button><button type="button" role="tab" data-itab="raw" aria-selected="false">Raw JSON</button><button type="button" role="tab" data-itab="attr" aria-selected="false">Attribution</button></div>
<div data-ipanel="interp"><dl data-f="fields"></dl></div>
<div data-ipanel="raw" hidden><pre data-f="raw"></pre></div>
<div data-ipanel="attr" hidden><dl><dt>event</dt><dd data-f="label"></dd><dt>basis</dt><dd data-f="attribution"></dd></dl></div>
</aside>
</div>
<p class="keys">Keys while the replay is on screen: <kbd>←</kbd> <kbd>→</kbd> previous and next · <kbd>${esc(focusKey)}</kbd> ${esc(config.focus.label.toLowerCase())} · <kbd>G</kbd> guided or full · every event has a link: <code>#${esc(config.hashKey)}=trace:event</code></p>
</div>
<script type="application/json" id="${esc(config.id)}-data">${scriptJson(data)}</script>`;
}
