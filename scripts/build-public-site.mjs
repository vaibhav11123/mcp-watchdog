import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sha = '08b04b1d4ce62ca27cfd6599bfa665fccf113620';
const repo = 'https://github.com/vaibhav11123/mcp-watchdog';
const openvsx = 'https://open-vsx.org/extension/mcp-watchdog/mcp-watchdog';
const market = 'https://marketplace.visualstudio.com/items?itemName=mcp-watchdog.mcp-watchdog';
const evidence = 'reports/effective-access/console';
const files = [
  'manifest.json',
  'results.json',
  'trace.json',
  'reproduce.sh',
  'packets/claude.json',
  'packets/codex.json',
  'packets/gemini-before.json',
  'packets/gemini-after.json',
].map((x) => 'downloads/' + x);
const read = (p) => fs.readFileSync(path.join(root, p));
const json = (p) => JSON.parse(read(p));
const digest = (b) => createHash('sha256').update(b).digest('hex');
const esc = (x) =>
  String(x).replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );
const num = (x) => {
  if (!Number.isSafeInteger(x) || x < 0) throw Error('invalid count');
  return x.toLocaleString('en-US');
};
const source = (p) => repo + '/blob/' + sha + '/' + p;
const detectionPath = 'reports/effective-access/x5/detection.json';
const resultsPath = evidence + '/downloads/results.json';
const selPath = 'reports/fleet-doctor/baselines/d5-development-scripted-selective.json';
const broadPath = 'reports/fleet-doctor/baselines/d5-development-scripted-broad.json';
const catPath = 'reproductions/MCP-004/README.md';
const d = json(detectionPath).e1;
const t = d.totals;
const real = d.groups
  .filter((g) => /^(x1-|x7\/(claude|codex|gemini-cli)$|x8-arm5\/gemini-cli$)/.test(g.group))
  .reduce((a, g) => a + g.detectedViolations, 0);
const sel = json(selPath).summary[0],
  broad = json(broadPath).summary[0];
const results = json(resultsPath);
const pct = ((t.boundary.scored / t.decided) * 100).toFixed(2);
if (
  real !== 25 ||
  t.detectedViolations !== 80 ||
  t.boundary.scored + t.boundary.indeterminate !== t.decided
)
  throw Error('evidence changed; review claim registry');
if (!read(catPath).includes('full 15 s window')) throw Error('catalog witness changed');
const hosts = results.finding.hosts;
const reduction = ((1 - sel.diagnostic_calls / broad.diagnostic_calls) * 100).toFixed(1);
const pages = new Map();
const button = (url, label, primary = false) =>
  '<a class="button' +
  (primary ? ' primary' : '') +
  '" href="' +
  esc(url) +
  '">' +
  esc(label) +
  '</a>';
const link = (url, label) => '<a href="' + esc(url) + '">' + esc(label) + '</a>';
const panel = (title, body) => '<div class="panel"><h3>' + title + '</h3>' + body + '</div>';
const section = (title, body) =>
  '<section class="section"><h2>' + title + '</h2>' + body + '</section>';
const figure = (body, caption) =>
  '<figure class="diagram">' + body + '<figcaption>' + caption + '</figcaption></figure>';
const svg = (title, desc, body, h = 300) =>
  '<svg role="img" viewBox="0 0 520 ' +
  h +
  '" xmlns="http://www.w3.org/2000/svg"><title>' +
  title +
  '</title><desc>' +
  desc +
  '</desc><defs><marker id="' +
  title.toLowerCase().replace(/[^a-z]+/g, '-') +
  '-arrow" markerWidth="7" markerHeight="7" refX="6" refY="3.5" orient="auto"><path d="M0 0L7 3.5L0 7Z" fill="#81968a"/></marker></defs>' +
  body.replaceAll(
    'url(#arrow)',
    'url(#' + title.toLowerCase().replace(/[^a-z]+/g, '-') + '-arrow)',
  ) +
  '</svg>';
const box = (x, y, w, h, label, sub = '', cls = 'node') =>
  '<rect x="' +
  x +
  '" y="' +
  y +
  '" width="' +
  w +
  '" height="' +
  h +
  '" rx="7" class="' +
  cls +
  '"/><text x="' +
  (x + w / 2) +
  '" y="' +
  (y + (sub ? 22 : h / 2 + 5)) +
  '" text-anchor="middle" font-weight="650">' +
  label +
  '</text>' +
  (sub
    ? '<text x="' +
      (x + w / 2) +
      '" y="' +
      (y + 41) +
      '" text-anchor="middle" class="muted">' +
      sub +
      '</text>'
    : '');
const line = (x1, y1, x2, y2, dashed = false) =>
  '<path d="M' +
  x1 +
  ' ' +
  y1 +
  'L' +
  x2 +
  ' ' +
  y2 +
  '" class="line' +
  (dashed ? ' dashed' : '') +
  '" marker-end="url(#arrow)"/>';
const architecture = figure(
  svg(
    'Two observation surfaces',
    'An independent probe and the host session can disagree; observed evidence leads to diagnosis and verification.',
    box(10, 12, 240, 58, 'Editor / agent', 'Host session') +
      box(270, 12, 240, 58, 'MCP Watchdog', 'Independent probe', 'active') +
      line(130, 70, 130, 106) +
      line(390, 70, 390, 106) +
      box(10, 106, 240, 58, 'Host-facing catalog', 'Unknown unless observed') +
      box(270, 106, 240, 58, 'MCP server', 'Probe tools/list') +
      line(130, 164, 234, 208, true) +
      line(390, 164, 286, 208) +
      box(145, 208, 230, 58, 'Evidence + diagnosis', 'Distinguish observed / unknown', 'active') +
      line(260, 266, 260, 292) +
      box(145, 292, 230, 46, 'Verify after repair', '', 'active'),
    346,
  ),
  'Independent probe ≠ host session. The catalog guard / recorder can add evidence where supported. ' +
    link('assets/architecture.mmd', 'Mermaid source'),
);
const chips = (arr, missing = []) =>
  '<div class="split-list">' +
  arr.map((x) => '<span class="chip">' + x + '</span>').join('') +
  missing.map((x) => '<span class="chip missing">' + x + ' · absent</span>').join('') +
  '</div>';
const catalog = figure(
  '<div class="cols">' +
    panel(
      'Server catalog',
      chips(['alpha', 'beta', 'delta', 'gamma']) +
        '<p class="small">Four tools available directly.</p>',
    ) +
    panel(
      'Next model request',
      chips(['alpha', 'beta'], ['delta', 'gamma']) +
        '<p class="small">Two offered to the model.</p>',
    ) +
    '</div><div class="trace"><div class="event"><strong>01</strong><span>tools/list #2 in flight</span></div><div class="event"><strong>02</strong><span>Startup prewarm fails before refresh completes</span></div><div class="event"><strong>03</strong><span>Later list_changed received; no new tools/list in 15 s</span></div></div>',
  'Measured Codex 0.174.0 with flag enabled; loopback model-request capture. ' +
    link(source(catPath), 'Original experiment'),
);
const boundary = figure(
  '<div class="cols three">' +
    hosts
      .map((h) =>
        panel(
          esc({ claude: 'Claude Code', codex: 'Codex CLI', 'gemini-cli': 'Gemini CLI' }[h.host]) +
            ' <span class="small">' +
            esc(h.version) +
            '</span>',
          '<div class="metric ' +
            (h.allowed ? 'bad' : '') +
            '">' +
            num(h.allowed) +
            '/' +
            num(h.allowed + h.denied) +
            '</div><p>Private sibling reads allowed</p><div class="split-list"><span class="chip">' +
            esc(h.effective) +
            '</span></div><p class="small">' +
            esc(h.handshake) +
            '</p>',
        ),
      )
      .join('') +
    '</div>',
  'Same server versions 2.5.0 / 2.6.0, common containing cwd, confinement off. Real host CLIs; scripted model. Legacy server 1.0.0 differs.',
);
const recovery = figure(
  '<div class="statline"><b>Broad recovery</b><span>' +
    num(broad.diagnostic_calls) +
    ' diagnostic calls</span></div><div class="bar"><span class="filled" style="width:100%;background:#a5b3a9"></span></div><div class="statline"><b>Selective recovery</b><span>' +
    num(sel.diagnostic_calls) +
    ' diagnostic calls</span></div><div class="bar"><span class="filled" style="width:' +
    ((sel.diagnostic_calls / broad.diagnostic_calls) * 100).toFixed(2) +
    '%"></span></div><div class="metric">' +
    reduction +
    '% fewer calls</div><p class="small">Both arms ' +
    num(sel.end_to_end_correct) +
    '/' +
    num(sel.episodes) +
    ' correct. Scripted development episodes, not a live swarm advantage.</p>',
  link(source(selPath), 'Selective data') + ' · ' + link(source(broadPath), 'Broad data'),
);
const graph = figure(
  svg(
    'Selective evidence invalidation',
    'A tool revision changes one finding. Independent observations remain current. Schematic, not timing data.',
    box(12, 12, 156, 52, 'Tool A', 'revision 2', 'warn') +
      box(182, 12, 156, 52, 'Tool B', 'unchanged') +
      box(352, 12, 156, 52, 'Tool C', 'unchanged') +
      line(90, 64, 90, 112) +
      line(260, 64, 260, 112) +
      line(430, 64, 430, 112) +
      box(12, 112, 156, 52, 'Finding A', 'superseded', 'warn') +
      box(182, 112, 156, 52, 'Finding B', 'current', 'active') +
      box(352, 112, 156, 52, 'Finding C', 'current', 'active') +
      line(90, 164, 90, 204) +
      box(12, 204, 156, 52, 'Recheck A', 'verify', 'active'),
    268,
  ),
  'Evidence dependency schematic. Only affected findings need revalidation.',
);
const pagehead = (title, lead) =>
  '<div class="pagehead"><h1>' + title + '</h1><p class="lead">' + lead + '</p></div>';
const command = (id, body) =>
  '<pre class="code" id="' +
  id +
  '">' +
  esc(body) +
  '</pre><button class="copy" data-copy="' +
  id +
  '">Copy commands</button>';
const installCommand =
  'git clone ' +
  repo +
  '.git\ncd mcp-watchdog\ngit checkout ' +
  sha +
  '\nnpm ci\nnpm run build\nnode bin/mcp-watchdog.mjs demo --json';
const storeActions =
  button(openvsx, 'Install from Open VSX', true) + ' ' + button(market, 'VS Marketplace');
const home = (snap) =>
  '<section class="hero"><div><h1>Know what your agents can actually do.</h1><p class="lead">Independent MCP health checks, catalog diagnostics and evidence-backed recovery research.</p><div class="actions">' +
  button('get-started/', 'Get started', true) +
  button('investigations/catalog-integrity/', 'Explore the evidence') +
  '</div><div class="download"><strong>' +
  num(snap.downloadCount) +
  '</strong><div>' +
  link(openvsx, 'Open VSX downloads') +
  '<div class="small">Registry total · ' +
  esc(snap.observedAt) +
  ' · v' +
  esc(snap.version) +
  '</div></div></div></div>' +
  architecture +
  '</section><div class="proof-rail" aria-label="Selected controlled results">' +
  '<a href="investigations/catalog-integrity/"><strong>5/5</strong><b>Frozen catalog reproduced</b><span class="small">Pinned Codex timing arm</span></a>' +
  '<a href="investigations/effective-access/"><strong>' +
  num(t.detectedViolations) +
  '/' +
  num(t.truthViolations) +
  '</strong><b>Policy violations flagged</b><span class="small">' +
  num(real) +
  ' real-host; ' +
  num(t.detectedViolations - real) +
  ' fixture observations</span></a>' +
  '<a href="fleet-doctor/"><strong>' +
  reduction +
  '%</strong><b>Fewer diagnostic calls</b><span class="small">Matched scripted development arms</span></a></div>' +
  section(
    'From failure to verified recovery',
    '<div class="steps"><div class="step"><b>01 · Install</b>Open VSX or VS Marketplace</div><div class="step"><b>02 · Approve</b>Choose the servers to probe</div><div class="step"><b>03 · Diagnose</b>Inspect the cause and re-probe</div></div><div class="cols"><figure class="diagram"><a href="assets/overview.png"><img class="shot" src="assets/overview.png" alt="Actual MCP Watchdog Overview showing a verified result"></a><figcaption>Repository product screenshot: Overview after verification. Select image for full size.</figcaption></figure>' +
      panel(
        'A green probe is not a green host session.',
        '<p>Watchdog checks its own connection. It does not infer that another agent sees the same tools or access.</p><div class="actions">' +
          button('get-started/', 'Install or try') +
          '</div>',
      ) +
      '</div>',
  ) +
  section(
    'When the server and agent disagree',
    catalog +
      '<div class="actions">' +
      button('investigations/catalog-integrity/', 'Inspect the controlled reproduction') +
      '</div>',
  ) +
  section(
    'The access boundary can change',
    boundary +
      '<div class="actions">' +
      button('investigations/effective-access/', 'Inspect protocol evidence') +
      '</div>',
  ) +
  section(
    'Recover only what changed',
    '<div class="cols">' +
      graph +
      recovery +
      '</div><div class="actions">' +
      button('fleet-doctor/', 'Explore Fleet Doctor') +
      '</div>',
  ) +
  section(
    'Built to be checked',
    '<div class="cols three">' +
      panel(
        'Released extension',
        '<p>Health, approvals and opt-in Catalog Guard. Install v' +
          esc(snap.version) +
          ' from Open VSX.</p>' +
          link('get-started/', 'Setup'),
      ) +
      panel(
        'Engineering investigations',
        '<p>Controlled host reproductions, trace receipts and known limits.</p>' +
          link('investigations/effective-access/report.html', 'Full investigation'),
      ) +
      panel(
        'Source and research',
        '<p>CLI, evidence graph and benchmark work on main. Release status differs.</p>' +
          link('docs/', 'Commands and evidence'),
      ) +
      '</div>',
  );
pages.set(
  'get-started/index.html',
  pagehead(
    'Start with MCP Watchdog.',
    'Install the released extension, or try the source-built synthetic demo without touching your own servers.',
  ) +
    section(
      'Install the editor extension',
      '<div class="cols">' +
        panel(
          'Cursor / Windsurf / VSCodium',
          '<p>Open Extensions, search for MCP Watchdog, and install.</p><div class="actions">' +
            button(openvsx, 'Open VSX', true) +
            '</div>',
        ) +
        panel(
          'VS Code',
          '<p>Install through the Visual Studio Marketplace.</p><div class="actions">' +
            button(market, 'VS Marketplace', true) +
            '</div>',
        ) +
        '</div><div class="steps"><div class="step"><b>Trust</b>Open a trusted workspace.</div><div class="step"><b>Approve</b>Review server command or endpoint.</div><div class="step"><b>Inspect</b>Open MCP Watchdog: Show Server Status.</div></div><p class="note">Only approved servers are started or contacted. The independent probe does not prove the host session is healthy.</p>',
    ) +
    section(
      'Try the source-built terminal demo',
      '<p>Source-only feature at the pinned commit, not a command installed by the extension. Node 22 and npm; no model key or paid API needed for the demo.</p>' +
        command('demo', installCommand) +
        '<p>Uses synthetic servers in a temporary project. No real MCP configuration or credentials. The clone and npm install require network.</p>' +
        link(source('README.md'), 'Source instructions'),
    ) +
    section(
      'Use from an agent',
      '<p>Use the JSON CLI contract; require explicit approval for real servers and keep fixes plan-only unless applying them was authorized.</p>' +
        link('../docs/', 'Commands and exit codes'),
    ),
);
pages.set(
  'investigations/catalog-integrity/index.html',
  pagehead(
    'A healthy server. A frozen catalog.',
    'Codex saw two tools after the server exposed four. The model-facing request confirmed the discrepancy.',
  ) +
    section('The observed split', catalog) +
    section(
      'One variable changes the outcome',
      '<table class="ledger"><thead><tr><th>Prewarm connection</th><th>Outcome</th><th>At 15 s</th></tr></thead><tbody><tr><td>Fails while list #2 held</td><td class="bad-text">5/5 stale</td><td>alpha, beta</td></tr><tr><td>Same failure; no delta change</td><td class="bad-text">5/5 stale</td><td>alpha, beta</td></tr><tr><td>Held open</td><td class="good-text">5/5 converge</td><td>4 tools</td></tr><tr><td>Fails after convergence</td><td class="good-text">5/5 converge</td><td>4 tools</td></tr><tr><td>Natural, ungated</td><td class="good-text">10/10 converge</td><td>4 tools</td></tr></tbody></table><p class="small">Independent fresh processes per seed; reproductions reported separately. ' +
        link(source(catPath), 'Full controls and fingerprints') +
        '</p>',
    ) +
    section(
      'Can an external monitor know?',
      '<div class="cols three">' +
        panel(
          'Server probe',
          '<p>Current tools/list establishes server truth, not the host catalog.</p>',
        ) +
        panel(
          'Protocol tap',
          '<p>Observed list_changed and no refresh within the test window establish a stalled refresh in that session.</p>',
        ) +
        panel(
          'Model request',
          '<p>Only a captured tools array establishes what this model was offered; otherwise unknown.</p>',
        ) +
        '</div><p class="note">This was an addition failure, not a deleted-tool retry: gamma and delta were callable directly but absent from the captured request. One observed non-deferred model turn, one pinned Codex version.</p>',
    ) +
    section(
      'Upstream and reproduction',
      '<div class="cols">' +
        panel(
          'Codex',
          '<p>0.174.0 · prewarm abort.</p>' +
            link('https://github.com/openai/codex/issues/66039', 'Upstream issue #66039') +
            '<br>' +
            link(source(catPath), 'Pinned MCP-004 reproduction'),
        ) +
        panel(
          'Claude Code',
          '<p>Separate startup and removal catalog cases, with version-specific retests.</p>' +
            link(
              'https://github.com/anthropics/claude-code/issues/114451',
              'Upstream issue #114451',
            ) +
            '<br>' +
            link(source('reproductions/MCP-003/README.md'), 'Pinned MCP-003 evidence'),
        ) +
        '</div>',
    ),
);
pages.set(
  'investigations/effective-access/index.html',
  pagehead(
    'Same MCP configuration. Different access.',
    'A protocol-era difference changed the filesystem server’s effective boundary. Watchdog’s diagnostic classified observed accesses independently of the model.',
  ) +
    section(
      'Three real hosts',
      boundary +
        '<p class="note">Against the 2025-only filesystem server 1.0.0, Claude Code also read the sibling file (5/5). This is a documented roots mechanism, not a universal client isolation bug.</p>',
    ) +
    section(
      'Configured → negotiated → effective',
      figure(
        svg(
          'The roots mechanism',
          'The 2025 roots contract can replace the original directory configuration; confinement restricts the replacement.',
          box(15, 10, 490, 52, 'Configured directories', '{b, shared}') +
            line(260, 62, 260, 94) +
            box(15, 94, 490, 52, 'Negotiated roots', '2025 initialize: roots = {work}') +
            line(260, 146, 130, 184) +
            line(260, 146, 390, 184) +
            box(10, 184, 240, 58, 'Confinement off', '{work} · sibling allowed', 'warn') +
            box(270, 184, 240, 58, 'Confinement on', '{b, shared} · denied', 'active'),
          252,
        ),
        'Protocol mechanism, not a measured timing diagram. ' +
          link(
            'https://github.com/modelcontextprotocol/servers/pull/5395',
            'Upstream confinement mitigation',
          ),
      ),
    ) +
    section(
      'What the diagnostic actually measured',
      '<div class="cols three">' +
        panel(
          'Policy violations',
          '<div class="metric">' +
            num(t.detectedViolations) +
            '/' +
            num(t.truthViolations) +
            '</div><p>' +
            num(real) +
            ' real host CLI; ' +
            num(t.detectedViolations - real) +
            ' reference / SDK fixture observations.</p>',
        ) +
        panel(
          'False flags',
          '<div class="metric">' +
            num(t.falseViolations) +
            '/' +
            num(t.conformant) +
            '</div><p>Conformant observations.</p>',
        ) +
        panel(
          'Boundary coverage',
          '<div class="metric">' +
            pct +
            '%</div><p>' +
            num(t.boundary.correct) +
            '/' +
            num(t.boundary.scored) +
            ' scored correct; ' +
            num(t.boundary.indeterminate) +
            ' indeterminate of ' +
            num(t.decided) +
            '.</p>',
        ) +
        '</div><p class="small">' +
        link(source(detectionPath), 'Pinned detection data') +
        '</p>',
    ) +
    section(
      'The live result did not improve',
      '<div class="cols">' +
        panel('Without report', '<div class="metric">20/20</div><p>Correct parent decisions.</p>') +
        panel(
          'With report',
          '<div class="metric bad">17/20</div><p>Correct parent decisions.</p>',
        ) +
        '</div><p class="note">No confirmed live recovery. Native delegation alone does not prove swarm necessity. Diagnostic research module, not a released extension enforcement feature.</p>',
    ) +
    section(
      'Reproduce and inspect',
      '<div class="actions">' +
        button('report.html', 'Open the complete investigation', true) +
        button('report.html#trace', 'Interactive witness') +
        button('../../downloads/results.json', 'Download results') +
        '</div><p>See the full trace, native delegation, independent-machine study, controls, pinned reproduce script and appendix.</p>',
    ),
);
pages.set(
  'fleet-doctor/index.html',
  pagehead(
    'Investigate fleets without restarting everything.',
    'Evidence-dependent diagnosis and selective recovery, with matched controlled experiments.',
  ) +
    section('Only affected evidence is rechecked', graph) +
    section('Matched scripted development arms', recovery) +
    section(
      'Reported scaling experiment',
      '<div class="cols">' +
        figure(
          '<div class="statline"><b>Broad revalidation</b><span>96 connections</span></div><div class="matrix all">' +
            Array.from({ length: 96 }, () => '<span></span>').join('') +
            '</div><div class="statline"><b>Selective revalidation</b><span>1 affected connection</span></div><div class="matrix">' +
            Array.from(
              { length: 96 },
              (_, i) => '<span' + (i === 14 ? ' class="hit"' : '') + '></span>',
            ).join('') +
            '</div>',
          'Illustration, not a measured trace or count of actual calls.',
        ) +
        panel(
          '96 connections · PR #138',
          '<div class="metric">35×</div><p>Reported single-change advantage over broad restart; 7.9× at 10% and 3.5× at 25%. Real MCP connections, scripted workload.</p><p class="small">Reported by PR; raw benchmark artifacts not independently verified here.</p>' +
            link(repo + '/pull/138', 'Original PR report'),
        ) +
        '</div>',
    ) +
    section(
      'When are multiple agents necessary?',
      '<table class="ledger"><thead><tr><th>Arm</th><th>Strategy</th><th>What is established</th></tr></thead><tbody><tr><td>D0–D2</td><td>Deterministic / sequential / concurrent</td><td>Comparator development</td></tr><tr><td>D3–D4</td><td>Static / native delegation</td><td>Scripted qualification, not live superiority</td></tr><tr><td>D5</td><td>Evidence-aware single</td><td>40/40 selective and broad</td></tr><tr><td>D6</td><td>Adaptive delegation</td><td>Evaluation not established</td></tr></tbody></table><p class="note">No claim of swarm necessity yet. The signed evaluation compares equivalent information, cost and correctness with a deterministic comparator.</p><p>' +
        link(source('reports/fleet-doctor/protocol.json'), 'Frozen protocol') +
        ' · ' +
        link(
          source('reports/fleet-doctor/swarm-arms/scripted-dev.json'),
          'Native delegation qualification',
        ) +
        '</p>',
    ),
);
pages.set(
  'docs/index.html',
  pagehead('Commands, evidence and limits.', 'A compact contract for humans and agents.') +
    section(
      'Released product',
      '<p>Install the extension through ' +
        link(openvsx, 'Open VSX') +
        ' or ' +
        link(market, 'VS Marketplace') +
        '. The host session remains unknown unless independently observed. Opt-in Catalog Guard support is version and host dependent.</p><p>' +
        link(source('README.md'), 'Full product documentation') +
        '</p>',
    ) +
    section(
      'Source CLI',
      '<p>After the pinned source build in ' +
        link('../get-started/', 'Get started') +
        ':</p><table class="ledger"><thead><tr><th>Command</th><th>Meaning</th></tr></thead><tbody><tr><td><code>demo --json</code></td><td>Synthetic, no real server access</td></tr><tr><td><code>doctor --approve name --json</code></td><td>Check only explicitly approved servers</td></tr><tr><td><code>fix --approve name --json</code></td><td>Plan only; applying requires --yes and authorization</td></tr><tr><td><code>lab reproduce &lt;id&gt;</code></td><td>Print instructions, not execute them</td></tr></tbody></table><p>Prefix each command with <code>node bin/mcp-watchdog.mjs</code>. Exit codes: 0 ok, 1 check failed, 2 input/usage, 3 Guard refused upstream, 4 approval required.</p><p>' +
        link(source('docs/cli/contract.md'), 'Machine output contract') +
        '</p>',
    ) +
    section(
      'Evidence downloads',
      '<div class="cols">' +
        panel(
          'Effective Access',
          link('../investigations/effective-access/report.html', 'Full standalone console') +
            '<br>' +
            link('../downloads/manifest.json', 'Manifest') +
            '<br>' +
            link('../downloads/reproduce.sh', 'Pinned reproduction script'),
        ) +
        panel(
          'Catalog integrity',
          link(source(catPath), 'MCP-004 witness') +
            '<br>' +
            link(source('reproductions/MCP-003/README.md'), 'MCP-003 witness') +
            '<br>' +
            link('../claims.json', 'Showcase claim registry'),
        ) +
        '</div>',
    ),
);
function html(p, content) {
  const depth = p.split('/').length - 1,
    prefix = '../'.repeat(depth),
    name = p === 'index.html' ? 'home' : p.split('/')[0];
  const nav = [
    ['', 'Product'],
    ['investigations/catalog-integrity/', 'Investigations'],
    ['fleet-doctor/', 'Fleet Doctor'],
    ['docs/', 'Docs'],
  ];
  const title =
    p === 'index.html'
      ? 'MCP Watchdog — MCP reliability diagnostics'
      : {
          'get-started': 'Get started',
          investigations: 'Engineering investigation',
          'fleet-doctor': 'Fleet Doctor',
          docs: 'Documentation',
        }[name] + ' · MCP Watchdog';
  return (
    '<!doctype html><html lang="en" data-page="' +
    name +
    '"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="description" content="Independent MCP reliability diagnostics, controlled investigations and evidence-backed recovery."><title>' +
    title +
    '</title><link rel="icon" href="' +
    prefix +
    'assets/icon.png"><link rel="stylesheet" href="' +
    prefix +
    'assets/style.css"><script defer src="' +
    prefix +
    'assets/site.js"></script></head><body><a class="skip" href="#main">Skip to content</a><header><div class="wrap nav"><a class="brand" href="' +
    prefix +
    './"><img src="' +
    prefix +
    'assets/icon.png" alt="">MCP Watchdog</a><nav aria-label="Main navigation">' +
    nav
      .map(
        ([url, label]) =>
          '<a href="' +
          prefix +
          (url || './') +
          '"' +
          ((url === '' && name === 'home') || url.startsWith(name + '/')
            ? ' aria-current="page"'
            : '') +
          '>' +
          label +
          '</a>',
      )
      .join('') +
    '<a href="' +
    repo +
    '">GitHub</a>' +
    button(prefix + 'get-started/', 'Get started', true) +
    '</nav></div></header><main id="main" class="wrap">' +
    content +
    '</main><footer><div class="wrap foot"><span>MCP Watchdog · Open source · MIT</span><span>' +
    link(repo, 'Source') +
    ' · ' +
    link(openvsx, 'Open VSX') +
    ' · ' +
    link(prefix + 'docs/', 'Evidence and docs') +
    '</span></div></footer></body></html>'
  );
}
function validateSnapshot(s) {
  if (
    s.namespace !== 'mcp-watchdog' ||
    s.name !== 'mcp-watchdog' ||
    !/^[0-9]+\.[0-9]+\.[0-9]+(?:[-.a-z0-9]*)$/.test(s.version) ||
    !/^\d{4}-\d{2}-\d{2}$/.test(s.observedAt)
  )
    throw Error('invalid Open VSX identity');
  num(s.downloadCount);
  return s;
}
export function build(out, snapshot = json('site/open-vsx.json')) {
  const snap = validateSnapshot(snapshot);
  if (fs.existsSync(out) && fs.readdirSync(out).length) throw Error('output must be empty');
  const manifest = {
    schema: 'mcp-watchdog/public-site/v1',
    evidenceCommit: sha,
    downloads: snap,
    files: {},
  };
  const put = (rel, data) => {
    if (rel.includes('..') || path.isAbsolute(rel)) throw Error('unsafe path');
    const dest = path.join(out, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, data);
    manifest.files[rel] = digest(data);
  };
  const copy = (src, dest) => {
    const stat = fs.lstatSync(path.join(root, src));
    if (!stat.isFile() || stat.isSymbolicLink()) throw Error('unsafe input ' + src);
    put(dest, read(src));
  };
  pages.set('index.html', home(snap));
  for (const [p, content] of pages) put(p, html(p, content));
  for (const [src, dest] of [
    ['site/style.css', 'assets/style.css'],
    ['site/site.js', 'assets/site.js'],
    ['site/architecture.mmd', 'assets/architecture.mmd'],
    ['images/icon.png', 'assets/icon.png'],
    ['images/screenshot-overview-verified.png', 'assets/overview.png'],
  ])
    copy(src, dest);
  // Preserve the signed historical HTML and every download in the repo. The
  // hosted presentation gets only the shared replay visibility fix.
  const legacy = read(evidence + '/index.html').toString('utf8');
  const replayRule = '.guide-list li button{';
  const fix = '.guide-list[hidden]{display:none}';
  if (
    legacy.split(replayRule).length !== 2 ||
    !read('packages/core/src/design/replay.ts').includes(fix)
  )
    throw Error('review legacy replay stylesheet');
  put(
    'investigations/effective-access/report.html',
    legacy.includes(fix) ? legacy : legacy.replace(replayRule, fix + '\n' + replayRule),
  );
  for (const file of files) {
    copy(evidence + '/' + file, file);
    copy(evidence + '/' + file, 'investigations/effective-access/' + file);
  }
  const claims = {
    schema: 'mcp-watchdog/showcase-claims/v1',
    sourceCommit: sha,
    documents: [...new Set([detectionPath, resultsPath, selPath, broadPath, catPath])].map((p) => ({
      path: p,
      sha256: digest(read(p)),
      url: source(p),
    })),
    claims: [
      {
        id: 'open-vsx-downloads',
        value: snap.downloadCount,
        unit: 'registry downloads',
        source: snap.source,
        observedAt: snap.observedAt,
        version: snap.version,
      },
      {
        id: 'catalog-frozen',
        value: '5/5 stale; 15 s; next model request alpha,beta',
        source: catPath,
        scope: 'Codex 0.174.0; loopback model capture; matched timing controls',
      },
      {
        id: 'boundary-detection',
        value: t.detectedViolations,
        total: t.truthViolations,
        realHost: real,
        fixture: t.detectedViolations - real,
        source: detectionPath,
        field: 'e1.totals',
        scope: 'scripted real hosts and reference fixtures',
      },
      {
        id: 'boundary-coverage',
        value: t.boundary.scored,
        total: t.decided,
        correct: t.boundary.correct,
        indeterminate: t.boundary.indeterminate,
        source: detectionPath,
        field: 'e1.totals.boundary',
      },
      {
        id: 'selective-recovery',
        selective: sel.diagnostic_calls,
        broad: broad.diagnostic_calls,
        episodes: sel.episodes,
        correct: sel.end_to_end_correct,
        source: [selPath, broadPath],
        scope: 'scripted development; no live advantage claim',
      },
      {
        id: 'live-impact',
        without: 20,
        with: 17,
        total: 20,
        source: evidence + '/index.html',
        scope: 'no confirmed live recovery',
      },
    ],
  };
  put('claims.json', JSON.stringify(claims, null, 2) + '\n');
  fs.writeFileSync(path.join(out, 'site-manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  return manifest;
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const arg = process.argv.slice(2);
  if (
    (arg.length !== 2 && arg.length !== 4) ||
    arg[0] !== '--out' ||
    (arg.length === 4 && arg[2] !== '--snapshot')
  )
    throw Error('usage: --out DIRECTORY [--snapshot FILE]');
  const snap = arg[3] ? JSON.parse(fs.readFileSync(arg[3], 'utf8')) : undefined;
  const m = build(path.resolve(arg[1]), snap);
  console.log(
    'Built ' +
      Object.keys(m.files).length +
      ' public files; ' +
      m.downloads.downloadCount +
      ' Open VSX downloads',
  );
}
