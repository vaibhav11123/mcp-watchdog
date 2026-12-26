import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { main, readHostVersion } from '../../scripts/host-version';

const repoRoot = path.resolve(__dirname, '..', '..');

interface Predicate {
  name: string;
  kind: string;
  argv?: string[];
  field?: string;
  equals?: unknown;
}

function m016Predicate(name: string): Predicate {
  const spec = JSON.parse(
    fs.readFileSync(path.join(repoRoot, 'reports/swarm-study/factory/gates.json'), 'utf8'),
  ) as { gates: Record<string, { predicates: Predicate[] }> };
  const found = spec.gates.M016?.predicates.find((item) => item.name === name);
  if (!found) throw new Error(`M016 has no ${name} predicate`);
  return found;
}

function cloudInstallVar(name: string): string {
  const text = fs.readFileSync(path.join(repoRoot, '.cursor/cloud-install.sh'), 'utf8');
  const match = new RegExp(`^${name}="([^"]+)"$`, 'm').exec(text);
  if (!match) throw new Error(`cloud-install.sh does not set ${name}`);
  return match[1]!;
}

describe('readHostVersion', () => {
  it('returns the first non-empty stdout line and the exit status', () => {
    const found = readHostVersion(process.execPath, [
      '-e',
      'process.stdout.write("\\n  acyclic 0.1.5  \\nmore\\n")',
    ]);
    expect(found).toEqual({ binary: process.execPath, version: 'acyclic 0.1.5', status: 0 });
  });

  it('keeps a failing status so the gate predicate fails', () => {
    const found = readHostVersion(process.execPath, [
      '-e',
      'process.stdout.write("acyclic 0.1.5\\n"); process.exit(3)',
    ]);
    expect(found.status).toBe(3);
  });

  it('reports a missing binary as status 127 with no version', () => {
    const found = readHostVersion(path.join(repoRoot, 'no-such-host-binary'));
    expect(found).toMatchObject({ version: null, status: 127 });
  });

  it('prints one JSON line for commandJsonEquals', () => {
    const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const status = main([process.execPath, '-e', 'console.log("acyclic 0.0.8")']);
      expect(status).toBe(0);
      expect(JSON.parse(String(write.mock.calls[0]?.[0]))).toEqual({
        binary: process.execPath,
        version: 'acyclic 0.0.8',
      });
    } finally {
      write.mockRestore();
    }
  });
});

describe('M016 acyclic pin', () => {
  it('requires the exact version cloud-install.sh provisions', () => {
    const predicate = m016Predicate('acyclic_binary_present');
    expect(predicate.kind).toBe('commandJsonEquals');
    expect(predicate.argv).toEqual(['npx', 'tsx', 'scripts/host-version.ts', 'acyclic']);
    expect(predicate.field).toBe('version');
    expect(predicate.equals).toBe(`acyclic ${cloudInstallVar('ACYCLIC_VERSION')}`);
  });

  it('rejects the @acyclic-labs/cli swarm client that also installs `acyclic`', () => {
    expect(m016Predicate('acyclic_binary_present').equals).not.toBe('acyclic 0.0.8');
  });

  it('pins the tarball and native binary by sha256', () => {
    expect(cloudInstallVar('ACYCLIC_TGZ_SHA256')).toMatch(/^[0-9a-f]{64}$/);
    expect(cloudInstallVar('ACYCLIC_BIN_SHA256_LINUX_X64_GNU')).toMatch(/^[0-9a-f]{64}$/);
    expect(cloudInstallVar('ACYCLIC_TGZ_URL')).toBe(
      'https://registry.npmjs.org/@acyclic-labs/plugin/-/plugin-${ACYCLIC_VERSION}.tgz',
    );
  });
});
