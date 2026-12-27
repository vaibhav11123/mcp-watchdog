import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  DEFAULT_LAUNCHERS,
  EpisodeController,
  type ServerLauncher,
} from '../../../packages/reliability-bench/src/fleetDoctor/controller';
import { smallManifest } from './smallManifest';

const REPO = path.resolve(__dirname, '../../..');
const STARTUP_DELAY_MS = 1_500;

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-slow-start-'));
const preload = path.join(dir, 'slow-start.cjs');
fs.writeFileSync(
  preload,
  `const end = Date.now() + ${STARTUP_DELAY_MS};\nwhile (Date.now() < end) {}\n`,
);

/** The default synthetic server, made to block before it reads stdin (a loaded machine). */
const slowSynthetic: ServerLauncher = (ctx) => {
  const launch = DEFAULT_LAUNCHERS['fd-synthetic'](ctx);
  return { ...launch, args: ['--require', preload, ...launch.args] };
};

async function c04After(opts: { connectTimeoutMs?: number }) {
  const ctl = new EpisodeController({
    manifest: smallManifest(),
    repoRoot: REPO,
    callTimeoutMs: 300,
    launchers: { 'fd-synthetic': slowSynthetic },
    ...opts,
  });
  try {
    await ctl.start();
    return ctl.connection('c04').snapshot();
  } finally {
    await ctl.close();
    fs.rmSync(ctl.root, { recursive: true, force: true });
  }
}

describe('fleet episode controller: server start-up under load', () => {
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('waits for a slow server start instead of recording the connection as down', async () => {
    const snap = await c04After({});
    expect(snap.alive).toBe(true);
    expect(snap.handshake).toMatchObject({ error: false });
    expect(snap.access.effective).toEqual(['ws/c04']);
    expect(snap.catalog.host).toEqual(snap.catalog.authoritative);
  }, 60_000);

  it('control: a start-up deadline shorter than the start-up records it as down', async () => {
    const snap = await c04After({ connectTimeoutMs: 300 });
    expect(snap.handshake).toBeNull();
    expect(snap.access.effective).toBeNull();
  }, 60_000);
});
