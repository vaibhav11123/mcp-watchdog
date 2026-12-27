import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  PALETTE,
  REPLAY_CSS,
  REPLAY_SCRIPT,
  ROLE_ORDER,
  STATUS_ROLES,
  TOKENS_CSS,
  renderReplay,
  roleLegend,
  roleTag,
  type ReplayConfig,
} from '../../../packages/reliability-bench/src/console';

const KIT = path.resolve(__dirname, '../../../packages/reliability-bench/src/console');

function config(): ReplayConfig {
  const ev = (n: number, role: 'failed' | 'changed' | null) => ({
    n,
    atMs: n * 100,
    from: 'agent',
    to: n % 2 ? 'service' : null,
    label: `event ${n}`,
    role,
    category: n % 2 ? 'call' : 'state',
    instrument: 'recorder',
    fields: [['detail', `value ${n}`]] as Array<[string, string]>,
    raw: { n, payload: '<b>&' },
    attribution: { basis: n % 2 ? ('observed' as const) : null, text: 'test' },
  });
  return {
    id: 'runs',
    inspectorId: 'runs-inspector',
    hashKey: 'run',
    ariaLabel: 'Runs',
    lanes: [
      { id: 'agent', label: 'Agent', short: 'A' },
      { id: 'service', label: 'Service', short: 'S' },
    ],
    categories: ['call', 'state'],
    traces: [
      {
        id: 'r1',
        label: 'Run one',
        short: 'One',
        guide: [
          { n: 0, step: 'Start', caption: 'starts' },
          { n: 3, step: 'Fail', caption: 'fails' },
        ],
        events: [ev(0, null), ev(1, 'changed'), ev(2, null), ev(3, 'failed')],
      },
      { id: 'r2', label: 'Run two', short: 'Two', guide: [], events: [ev(0, null)] },
    ],
    focus: { role: 'failed', label: 'Next failure', key: 'f' },
    header: '<p data-for="r1">only run one</p>',
    panels: { r2: '<div class="extra-view">domain view</div>' },
  };
}

describe('report console kit', () => {
  it('maps the four status roles onto the palette', () => {
    expect(ROLE_ORDER).toEqual(['verified', 'changed', 'failed', 'unknown']);
    expect(STATUS_ROLES.verified.fg).toBe(PALETTE.verdigris);
    expect(STATUS_ROLES.failed.fg).toBe(PALETTE.crimson);
    expect(STATUS_ROLES.unknown.fg).toBe(PALETTE.amber);
    expect(STATUS_ROLES.changed.fg).toBe(PALETTE.violet);
    const fgs = ROLE_ORDER.map((r) => STATUS_ROLES[r].fg);
    expect(new Set(fgs).size).toBe(4);
    expect(fgs).not.toContain(PALETTE.cobalt);
    for (const r of ROLE_ORDER) {
      expect(TOKENS_CSS).toContain(`--${r}:${STATUS_ROLES[r].fg}`);
      expect(TOKENS_CSS).toContain(`.tag.${r}{`);
    }
    expect(roleTag('changed', 'a<b')).toBe('<span class="tag changed">a&lt;b</span>');
    expect(roleTag(null, 'x')).toBe('<span class="tag plain">x</span>');
    expect(roleLegend({ failed: 'bad', verified: 'good' })).toMatch(
      /sw-verified.*Verified.*sw-failed.*Failed/,
    );
  });

  it('renders a replay from plain data with its hooks and an escaped data block', () => {
    const html = renderReplay(config());
    expect(html).toContain('id="runs" data-replay');
    expect(html).toContain('--lanes-n:2;--lanes-w:68px');
    expect(html.match(/data-trace-tab=/g)).toHaveLength(2);
    expect(html).toContain('<ol class="guide-list" data-for="r1">');
    expect(html).toContain('<ol class="guide-list" data-for="r2" hidden>');
    expect(html).toMatch(/class="ev r-changed" data-n="1" data-cat="call"/);
    expect(html).toMatch(/class="ev r-failed key" data-n="3"/);
    expect(html).toContain('<div class="r-panel" data-for="r2" hidden>');
    expect(html).toContain('id="runs-inspector"');
    expect(html).toContain('<button type="button" data-focus>Next failure</button>');
    expect(html).toContain('<kbd>F</kbd> next failure');
    expect(html).toContain('<code>#run=trace:event</code>');
    const json = /<script type="application\/json" id="runs-data">(.*?)<\/script>/s.exec(html)![1]!;
    expect(json).not.toMatch(/<b>/);
    const data = JSON.parse(json) as { hashKey: string; traces: Array<{ events: unknown[] }> };
    expect(data.hashKey).toBe('run');
    expect(data.traces[0]!.events).toHaveLength(4);
  });

  it('ships a self-contained client with no external requests', () => {
    for (const text of [REPLAY_SCRIPT, REPLAY_CSS, TOKENS_CSS]) {
      expect(text).not.toMatch(/https?:\/\//);
      expect(text).not.toMatch(/\bimport\(|fetch\(|XMLHttpRequest/);
    }
    expect(() => new Function(REPLAY_SCRIPT)).not.toThrow();
    expect(REPLAY_SCRIPT).toContain("new CustomEvent('replay:step'");
  });

  it('knows nothing about effective access', () => {
    for (const file of fs.readdirSync(KIT)) {
      const text = fs.readFileSync(path.join(KIT, file), 'utf8');
      expect(text).not.toMatch(/effectiveAccess|from '\.\.\//);
      expect(text).not.toMatch(/boundary|violation|gemini|confine/i);
    }
  });
});
