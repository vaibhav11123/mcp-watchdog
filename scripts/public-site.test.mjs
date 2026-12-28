import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { build } from './build-public-site.mjs';

test('deterministic public allowlist, immutable downloads, reachable links and correct claims', () => {
  const a = fs.mkdtempSync(path.join(os.tmpdir(), 'watchdog-site-'));
  const b = fs.mkdtempSync(path.join(os.tmpdir(), 'watchdog-site-'));
  try {
    const ma = build(a),
      mb = build(b);
    assert.deepEqual(ma, mb);
    assert.equal(Object.keys(ma.files).length, 29);
    assert.equal(ma.downloads.downloadCount, 5121);
    let home = fs.readFileSync(path.join(a, 'index.html'), 'utf8');
    assert.match(home, /5,121<\/strong>/);
    assert.match(home, /Open VSX downloads/);
    for (const p of Object.keys(ma.files)) {
      assert.equal(
        createHash('sha256')
          .update(fs.readFileSync(path.join(a, p)))
          .digest('hex'),
        ma.files[p],
      );
      if (p.startsWith('downloads/')) {
        const source = fs.readFileSync('reports/effective-access/console/' + p);
        assert.deepEqual(fs.readFileSync(path.join(a, p)), source);
        assert.deepEqual(
          fs.readFileSync(path.join(a, 'investigations/effective-access', p)),
          source,
        );
      }
      if (p.endsWith('.html') && !p.endsWith('report.html')) {
        const html = fs.readFileSync(path.join(a, p), 'utf8');
        for (const match of html.matchAll(/(?:href|src)="([^"]+)"/g)) {
          const href = match[1];
          if (/^https:|^#/.test(href)) continue;
          let dest = path.resolve(a, path.dirname(p), href.split('#')[0]);
          assert.ok(dest === a || dest.startsWith(a + path.sep), href);
          if (fs.existsSync(dest) && fs.statSync(dest).isDirectory())
            dest = path.join(dest, 'index.html');
          assert.ok(fs.existsSync(dest), p + ': ' + href);
        }
      }
    }
    const legacy = fs.readFileSync('reports/effective-access/console/index.html', 'utf8');
    const hosted = fs.readFileSync(
      path.join(a, 'investigations/effective-access/report.html'),
      'utf8',
    );
    assert.equal(
      hosted.replace('.guide-list[hidden]{display:none}\n', ''),
      legacy.replace('.guide-list[hidden]{display:none}\n', ''),
    );
    const claims = JSON.parse(fs.readFileSync(path.join(a, 'claims.json')));
    const boundary = claims.claims.find((c) => c.id === 'boundary-detection');
    assert.deepEqual([boundary.value, boundary.realHost, boundary.fixture], [80, 25, 55]);
    assert.throws(() => build(a), /empty/);
  } finally {
    for (const p of [a, b]) fs.rmSync(p, { recursive: true, force: true });
  }
});
test('reject wrong extension or malformed counter', () => {
  assert.throws(
    () =>
      build('/tmp/invalid-watchdog', {
        namespace: 'wrong',
        name: 'mcp-watchdog',
        version: '0.6.1',
        downloadCount: 900,
        observedAt: '2026-12-28',
      }),
    /identity/,
  );
});
