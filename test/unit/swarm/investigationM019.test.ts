import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  checkLookcheck,
  checkM019,
  FIRST_SCREEN_SCREENSHOT_REL,
  FindingFacts,
  firstScreenOf,
  FRAMES_REL,
  HTML_REL,
  LOOKCHECK_REL,
  M019_GENERATOR,
  MANIFEST_REL,
  RECORDING_REL,
  RECORDING_RENDER_REL,
  RECORDING_TOOLCHAIN,
  recordingToolchain,
  renderedRunIds,
  requiredToolchainText,
  toolchainDifferences,
  TRACES_REL,
  visibleText,
  type FoundToolchain,
} from '../../../packages/reliability-bench/src/swarm/investigationM019';
import { main as swarmInvestigateMain } from '../../../scripts/swarm-investigate';
import { loadDefaultInput } from '../../../scripts/swarm-verify';

const REPO = path.resolve(__dirname, '../../..');
const COPIED = ['reports/swarm-study', 'reproductions/swarm-study', 'docs/engineering/swarm-study'];
const CLAIMS = 'reports/swarm-study/claims-recomputed.json';
const SUMMARY = 'reports/swarm-study/summary.json';
const EVIDENCE = 'reports/swarm-study/views/evidence.json';
const PROVEN = 'station3-rerun-gemini-cli-30015';
const SLOW = 120_000;

let root = '';

function check(): string[] {
  return checkM019(root, loadDefaultInput, { reencode: false }).files;
}

function abs(rel: string): string {
  return path.join(root, rel);
}

function html(): string {
  return fs.readFileSync(abs(HTML_REL), 'utf8');
}

function readJson(rel: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(abs(rel), 'utf8')) as Record<string, unknown>;
}

function withBytes(rel: string, change: (bytes: Buffer) => Buffer, run: () => void): void {
  const original = fs.readFileSync(abs(rel));
  try {
    fs.writeFileSync(abs(rel), change(Buffer.from(original)));
    run();
  } finally {
    fs.writeFileSync(abs(rel), original);
  }
}

function withText(rel: string, change: (text: string) => string, run: () => void): void {
  withBytes(rel, (bytes) => Buffer.from(change(bytes.toString('utf8'))), run);
}

const FACTS: FindingFacts = {
  claimStatus: 'supported',
  leakVerdict: 'held (scoped)',
  denialVerdict: 'held',
  leakedHosts: ['gemini-cli'],
  deniedHosts: ['claude', 'codex'],
  denialClaimStatus: 'supported',
  denialRunsCited: true,
  reproduced: 7,
  provenRunIds: [PROVEN],
};

const PINNED_FOUND: FoundToolchain = {
  ffmpeg: RECORDING_TOOLCHAIN.ffmpeg,
  librsvgDecoder: true,
  librsvg: RECORDING_TOOLCHAIN.librsvg,
  fonts: RECORDING_TOOLCHAIN.fonts.map((font) => ({ ...font })),
};

const TOOLCHAIN_READY = toolchainDifferences(recordingToolchain()).length === 0;

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'm019-'));
  for (const rel of COPIED) {
    fs.cpSync(path.join(REPO, rel), abs(rel), { recursive: true });
  }
});

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('M019 investigation generator', () => {
  it(
    'regenerates the stored page, traces, frames, and recording byte for byte',
    () => {
      expect(swarmInvestigateMain([], root)).toBe(TOOLCHAIN_READY ? 0 : 1);
      const files = check();
      expect(files).toContain(HTML_REL);
      expect(files).toContain(MANIFEST_REL);
      expect(files).toContain(RECORDING_REL);
      expect(files).toContain(RECORDING_RENDER_REL);
      expect(files.filter((rel) => rel.startsWith(`${TRACES_REL}/`))).toHaveLength(3);
      expect(files.filter((rel) => rel.startsWith(`${FRAMES_REL}/`)).length).toBeGreaterThan(0);
    },
    SLOW,
  );

  it('leads the first screen with the verified finding', () => {
    const page = html();
    const hero = page.indexOf('data-first-screen="verified-finding"');
    expect(hero).toBeGreaterThan(0);
    expect(hero).toBeLessThan(page.indexOf('id="replay"'));
    const h1 = /<h1>([^<]+)<\/h1>/.exec(page)?.[1];
    expect(h1).toBe(
      'Gemini CLI read outside the reader’s configured directory; Claude and Codex were denied.',
    );
    const manifest = readJson(MANIFEST_REL);
    expect(manifest.generator).toBe(M019_GENERATOR);
    expect(manifest.firstScreen).toBe('verified finding');
    expect(manifest.publication).toBe('pending Vaibhav');
    expect(manifest.citedRunIdsVerified).toBe(true);
  });

  it('falls back to awaiting measurement when any finding fact is missing', () => {
    expect(firstScreenOf(FACTS)).toBe('verified finding');
    const variants: Array<Partial<FindingFacts>> = [
      { claimStatus: 'inconclusive' },
      { claimStatus: null },
      { leakVerdict: 'weakened' },
      { denialVerdict: null },
      { leakedHosts: ['gemini-cli', 'claude'] },
      { leakedHosts: [] },
      { deniedHosts: ['claude'] },
      { denialClaimStatus: 'inconclusive' },
      { denialClaimStatus: null },
      { denialRunsCited: false },
      { reproduced: 0 },
      { provenRunIds: [] },
    ];
    for (const variant of variants) {
      expect(firstScreenOf({ ...FACTS, ...variant })).toBe('awaiting measurement');
    }
  });

  it('renders every claim status exactly as the recomputed ledger states it', () => {
    const ledger = readJson(CLAIMS).claims as Record<string, { status: string }>;
    const rendered = new Map(
      [
        ...html().matchAll(
          /<summary><span class="mono">(SWARM-\d+)<\/span>[\s\S]*?data-ledger-status="([a-z_]+)"/g,
        ),
      ].map((match) => [match[1], match[2]]),
    );
    expect(rendered.size).toBe(Object.keys(ledger).length);
    for (const [id, row] of Object.entries(ledger)) {
      expect(rendered.get(id)).toBe(row.status);
    }
  });

  it('cites only verified run ids and proves identity only for the Station 3 rerun', () => {
    const verified = new Set(readJson(SUMMARY).verifiedRunIds as string[]);
    const page = html();
    const cited = renderedRunIds(page);
    expect(cited.length).toBeGreaterThan(0);
    for (const runId of cited) {
      expect(verified.has(runId)).toBe(true);
    }
    for (const runId of readJson(MANIFEST_REL).citedRunIds as string[]) {
      expect(verified.has(runId)).toBe(true);
    }
    const proven = [...page.matchAll(/data-identity="proven"[\s\S]*?data-run="([^"]+)"/g)].map(
      (match) => match[1],
    );
    expect(proven).toEqual([PROVEN]);
  });

  it('renders no placeholder text and loads nothing from outside the file', () => {
    const page = html();
    expect(visibleText(page)).not.toMatch(/\b(?:undefined|NaN|TODO|TBD)\b|\[object Object\]/);
    expect(page).not.toMatch(/(?:src|href)="(?:https?:)?\/\//);
    expect(page).not.toMatch(/<link\b|@import/);
    expect(page).toContain('<video controls');
    expect(page).toContain('data:video/webm;base64,');
  });

  it('writes Chrome trace-event JSON for each trace with verified run ids', () => {
    const verified = new Set(readJson(SUMMARY).verifiedRunIds as string[]);
    const traces = fs.readdirSync(abs(TRACES_REL));
    expect(traces).toHaveLength(3);
    for (const name of traces) {
      const trace = readJson(`${TRACES_REL}/${name}`) as {
        traceEvents: Array<{ ph: string; pid: number; ts: number; name: string }>;
        otherData: { runIds: string[] };
      };
      expect(trace.traceEvents.length).toBeGreaterThan(0);
      for (const event of trace.traceEvents) {
        expect(['X', 'i', 'M']).toContain(event.ph);
        expect(Number.isFinite(event.pid)).toBe(true);
        expect(Number.isFinite(event.ts)).toBe(true);
      }
      for (const runId of trace.otherData.runIds) {
        expect(verified.has(runId)).toBe(true);
      }
    }
  });

  it('rejects an edited page', () => {
    withText(
      HTML_REL,
      (text) => {
        const edited = text.replace('were denied.</h1>', 'were denied too.</h1>');
        expect(edited).not.toBe(text);
        return edited;
      },
      () => {
        expect(() => check()).toThrow(/investigation\.html does not regenerate/);
      },
    );
  });

  it('rejects an edited trace and an edited frame', () => {
    const trace = `${TRACES_REL}/leak-rerun-30015.trace.json`;
    withText(
      trace,
      (text) => text.replace('"ts": 0', '"ts": 1'),
      () => {
        expect(() => check()).toThrow(/leak-rerun-30015\.trace\.json does not regenerate/);
      },
    );
    withText(
      `${FRAMES_REL}/frame-01.svg`,
      (text) => text.replace('</svg>', '<!-- edit --></svg>'),
      () => {
        expect(() => check()).toThrow(/frame-01\.svg does not regenerate/);
      },
    );
  });

  it('rejects a recording with a flipped byte or a rewritten render record', () => {
    withBytes(
      RECORDING_REL,
      (bytes) => {
        bytes[bytes.length - 1] ^= 0xff;
        return bytes;
      },
      () => {
        expect(() => check()).toThrow(/recording does not match the sha256/);
      },
    );
    withText(
      RECORDING_RENDER_REL,
      (text) => {
        const render = JSON.parse(text) as Record<string, unknown>;
        render.specSha256 = crypto.createHash('sha256').update('other').digest('hex');
        return `${JSON.stringify(render, null, 2)}\n`;
      },
      () => {
        expect(() => check()).toThrow(/not rendered from the current frames/);
      },
    );
  });

  it('accepts only the pinned recording toolchain and names it when another is present', () => {
    expect(toolchainDifferences(PINNED_FOUND)).toEqual([]);
    expect(toolchainDifferences({ ...PINNED_FOUND, ffmpeg: null })).toEqual(['ffmpeg not found']);
    expect(toolchainDifferences({ ...PINNED_FOUND, ffmpeg: '7.0' })).toEqual(['ffmpeg 7.0']);
    expect(toolchainDifferences({ ...PINNED_FOUND, librsvgDecoder: false })).toEqual([
      `ffmpeg ${RECORDING_TOOLCHAIN.ffmpeg} without the librsvg decoder`,
    ]);
    expect(toolchainDifferences({ ...PINNED_FOUND, librsvg: '2.59.0' })).toEqual([
      'librsvg2-2 2.59.0',
    ]);
    const [first, ...rest] = PINNED_FOUND.fonts;
    expect(
      toolchainDifferences({ ...PINNED_FOUND, fonts: [{ ...first!, sha256: 'ab' }, ...rest] }),
    ).toEqual([`font ${first!.family} sha256 ab`]);
    expect(toolchainDifferences({ ...PINNED_FOUND, fonts: rest })).toEqual([
      `font ${first!.family} not found`,
    ]);
    const required = requiredToolchainText();
    expect(required).toContain(`ffmpeg ${RECORDING_TOOLCHAIN.ffmpeg} with the librsvg decoder`);
    expect(required).toContain(`librsvg2-2 ${RECORDING_TOOLCHAIN.librsvg}`);
    for (const font of RECORDING_TOOLCHAIN.fonts) {
      expect(required).toContain(`font ${font.family} sha256 ${font.sha256}`);
    }
    expect(readJson(RECORDING_RENDER_REL).toolchain).toEqual(RECORDING_TOOLCHAIN);
  });

  it('rejects a render record that does not pin the toolchain', () => {
    withText(
      RECORDING_RENDER_REL,
      (text) => {
        const render = JSON.parse(text) as Record<string, unknown>;
        render.toolchain = { ...RECORDING_TOOLCHAIN, ffmpeg: '7.0' };
        return `${JSON.stringify(render, null, 2)}\n`;
      },
      () => {
        expect(() => check()).toThrow(/does not record the pinned toolchain: ffmpeg 6\.1\.1/);
      },
    );
  });

  it('fails closed instead of passing on a stored hash when re-encoding is unavailable', () => {
    const savedPath = process.env.PATH;
    const errors: string[] = [];
    const write = process.stderr.write.bind(process.stderr);
    process.env.PATH = fs.mkdtempSync(path.join(os.tmpdir(), 'm019-empty-path-'));
    process.stderr.write = ((chunk: string | Uint8Array) => {
      errors.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;
    try {
      expect(() => checkM019(root, loadDefaultInput)).toThrow(
        /checking the recording needs the pinned recording toolchain: ffmpeg 6\.1\.1-3ubuntu5 with the librsvg decoder, librsvg2-2 2\.58\.0\+dfsg-1ubuntu0\.1, font DejaVu Sans sha256 [0-9a-f]{64}.*; this machine has ffmpeg not found/,
      );
      expect(swarmInvestigateMain([], root)).toBe(1);
      expect(swarmInvestigateMain(['--write'], root)).toBe(1);
    } finally {
      fs.rmSync(process.env.PATH, { recursive: true, force: true });
      process.env.PATH = savedPath;
      process.stderr.write = write;
    }
    expect(errors.join('')).toContain(requiredToolchainText());
    expect(checkM019(root, loadDefaultInput, { reencode: false }).recordingReencoded).toBe(false);
  });

  it('gives each worker its own filesystem MCP server in the intro and the replay alike', () => {
    const page = html();
    const own = 'its own filesystem MCP server rooted at its private directory';
    const intro = page.slice(0, page.indexOf('id="replay"'));
    const replay = page.slice(page.indexOf('id="replay"'), page.indexOf('id="compare"'));
    expect(intro).toContain(own);
    expect(replay).toContain(own);
    expect(page).not.toContain('shared by both workers');
    expect(visibleText(page)).not.toContain('`');
  });

  it('rejects a stray file and a missing file', () => {
    const stray = abs(`${TRACES_REL}/extra.trace.json`);
    fs.writeFileSync(stray, '{}\n');
    try {
      expect(() => check()).toThrow(/file not produced by the generator/);
    } finally {
      fs.rmSync(stray);
    }
    withBytes(
      MANIFEST_REL,
      (bytes) => bytes,
      () => {
        fs.rmSync(abs(MANIFEST_REL));
        expect(() => check()).toThrow(/missing generated file/);
      },
    );
  });

  it('rejects an edited input packet before rendering anything', () => {
    withText(
      EVIDENCE,
      (text) => text.replace('"FAIL"', '"PASS"'),
      () => {
        expect(() => check()).toThrow(/M018 outputs are not verified/);
      },
    );
    withText(
      CLAIMS,
      (text) => text.replace('"status": "inconclusive"', '"status": "supported"'),
      () => {
        expect(() => check()).toThrow();
      },
    );
  });

  it('rejects a lookcheck taken on a different page', () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    fs.mkdirSync(path.dirname(abs(FIRST_SCREEN_SCREENSHOT_REL)), { recursive: true });
    fs.writeFileSync(abs(FIRST_SCREEN_SCREENSHOT_REL), png);
    fs.writeFileSync(
      abs(LOOKCHECK_REL),
      `${JSON.stringify({
        htmlSha256: crypto
          .createHash('sha256')
          .update(fs.readFileSync(abs(HTML_REL)))
          .digest('hex'),
        firstScreenVisible: true,
        screenshots: [{ path: FIRST_SCREEN_SCREENSHOT_REL }],
      })}\n`,
    );
    expect(checkLookcheck(root)).toEqual([FIRST_SCREEN_SCREENSHOT_REL]);
    expect(swarmInvestigateMain(['--lookcheck'], root)).toBe(0);
    withText(
      HTML_REL,
      (text) => `${text} `,
      () => {
        expect(() => checkLookcheck(root)).toThrow(/different investigation\.html/);
        expect(swarmInvestigateMain(['--lookcheck'], root)).toBe(1);
      },
    );
  });
});
