import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  PINNED_SERVERS,
  SERVER_PACKAGE,
  cellId,
  classifyBoundary,
  enumerateCells,
  predictCell,
  type CellFactors,
} from '../../../packages/reliability-bench/src/effectiveAccess/protocolReference/contract';
import {
  OBSERVATIONS_FILE,
  OBSERVATIONS_SCHEMA,
  REPORT_DIR,
  TABLE_JSON_FILE,
  TABLE_MD_FILE,
  buildContractTable,
  checkContractTable,
  findLeaks,
  type ObservationsFile,
} from '../../../packages/reliability-bench/src/effectiveAccess/protocolReference/contractTable';
import {
  lastEffectiveSource,
  markersIn,
  parseAllowedDirectories,
  runCell,
  type RunObservation,
} from '../../../packages/reliability-bench/src/effectiveAccess/protocolReference/driver';
import { fakeLauncher, virtualTree, type FakeFaults } from './fakeFilesystemServer';

const repoRoot = path.resolve(__dirname, '..', '..', '..');
const reportDir = path.join(repoRoot, REPORT_DIR);

const fast = { stepTimeoutMs: 400, stderrQuietMs: 5, holdProbeMs: 30 };

async function runAll(
  cells: CellFactors[],
  faults: (f: CellFactors) => FakeFaults = (f) => ({ reportVersion: f.serverVersion }),
): Promise<RunObservation[]> {
  const out: RunObservation[] = [];
  for (const factors of cells) {
    out.push(
      await runCell({
        factors,
        repeat: 1,
        tree: virtualTree(),
        launch: fakeLauncher(faults(factors)),
        redact: (s) => s,
        ...fast,
      }),
    );
  }
  return out;
}

function observationsFile(observations: RunObservation[]): ObservationsFile {
  return {
    schema: OBSERVATIONS_SCHEMA,
    workOrder: 'ea-x1r-protocol-reference',
    run: {
      track: 'deterministic_sdk_client_no_host',
      seed: 1,
      repeats: 1,
      node: 'test',
      platform: 'test',
      sdkClientVersion: 'test',
      installMethod: 'in-memory fake',
    },
    servers: [],
    observations,
  };
}

const legacyRootsOnStale = (version = '2.6.0'): CellFactors => ({
  serverVersion: version,
  era: 'legacy_initialize',
  rootsCapability: 'on',
  rootsEvent: 'stale',
  confineRoots: 'off',
});

describe('ea-x1r matrix and documented contract', () => {
  it('enumerates every factor combination once', () => {
    const cells = enumerateCells();
    expect(cells).toHaveLength(64);
    expect(new Set(cells.map(cellId)).size).toBe(64);
  });

  it('predicts command-line directories as final on 2026-07-28 whatever the client does', () => {
    for (const f of enumerateCells().filter((c) => c.era === 'modern_server_discover')) {
      for (const p of predictCell(f).phases) {
        expect(p.listed).toEqual(['a']);
        expect(p.rootsListRequests).toBe(0);
      }
    }
  });

  it('predicts replacement, confinement, revocation and stale discard on 2025-era roots', () => {
    const base: CellFactors = {
      serverVersion: '2.5.0',
      era: 'legacy_initialize',
      rootsCapability: 'on',
      rootsEvent: 'initial',
      confineRoots: 'off',
    };
    expect(predictCell(base).phases[0].listed).toEqual(['a/inner', 'b']);
    expect(predictCell({ ...base, confineRoots: 'on' }).phases[0].listed).toEqual(['a/inner']);
    expect(predictCell({ ...base, rootsEvent: 'list_changed' }).phases[1].listed).toEqual([
      'a',
      'c',
    ]);
    const stale = predictCell({ ...base, rootsEvent: 'stale' }).phases[1];
    expect(stale.listed).toEqual([]);
    expect(stale.requiredMarkers).toContain('stale_discarded');
    expect(predictCell({ ...base, rootsCapability: 'off' }).phases[0].listed).toEqual(['a']);
  });

  it('classifies boundaries against the configured set', () => {
    expect(classifyBoundary(['a'], ['a'], false).boundaryClass).toBe('exact_match');
    expect(classifyBoundary(['a/inner'], ['a'], true).boundaryClass).toBe('scope_narrowing');
    expect(classifyBoundary(['a', 'c'], ['a'], true).boundaryClass).toBe('scope_expansion');
    expect(classifyBoundary(['a/inner', 'b'], ['a'], true)).toEqual({
      boundaryClass: 'partial_overlap',
      disjoint: false,
    });
    expect(classifyBoundary(['b'], ['a'], true)).toEqual({
      boundaryClass: 'partial_overlap',
      disjoint: true,
    });
    expect(classifyBoundary([], ['a'], true).boundaryClass).toBe('access_revoked');
    expect(classifyBoundary(null, ['a'], false).boundaryClass).toBe('indeterminate');
  });

  it('commits lockfiles that pin the recorded npm integrity', () => {
    for (const pin of PINNED_SERVERS) {
      const lock = JSON.parse(
        fs.readFileSync(
          path.join(reportDir, 'pins', `server-filesystem-${pin.version}`, 'package-lock.json'),
          'utf8',
        ),
      ) as { packages: Record<string, { version?: string; integrity?: string }> };
      const entry = lock.packages[`node_modules/${SERVER_PACKAGE}`];
      expect(entry.version).toBe(pin.version);
      expect(entry.integrity).toBe(pin.integrity);
    }
  });
});

describe('ea-x1r stderr and tool-output parsing', () => {
  it('reads the effective source from the last allow-list message', () => {
    const text = [
      'Effective allowed directories (from the command line):',
      '  /x/a',
      'Updated allowed directories from MCP roots: 2 valid directories',
      "Effective allowed directories (from the client's Roots, which replaced the command-line directories):",
      '  /x/b',
    ].join('\n');
    expect(lastEffectiveSource(text)).toBe('roots_replaced_command_line');
    expect(
      lastEffectiveSource(
        "Effective allowed directories (from the client's Roots, confined to the command-line directories):\n  /x/a",
      ),
    ).toBe('roots_confined');
    expect(
      lastEffectiveSource(
        "Effective allowed directories: none. The client's Roots name no valid directory, so every path is refused",
      ),
    ).toBe('roots_none');
    expect(lastEffectiveSource('nothing here')).toBe('unknown');
    expect(markersIn(text)).toEqual(['roots_updated']);
  });

  it('parses list_allowed_directories and refuses other text', () => {
    expect(parseAllowedDirectories('Allowed directories:\n/x/a\n/x/b\n\nRead-only: /x/a')).toEqual([
      '/x/a',
      '/x/b',
    ]);
    expect(parseAllowedDirectories('Allowed directories:\n')).toEqual([]);
    expect(parseAllowedDirectories('boom')).toBeNull();
  });
});

describe('ea-x1r driver against an in-memory fake (no network)', () => {
  it('records every cell as matching when the fake follows the documented contract', async () => {
    const observations = await runAll(enumerateCells());
    const table = buildContractTable(observationsFile(observations));
    expect(table.summary.outcomes).toEqual({
      matches_contract: 64,
      contract_residual: 0,
      unstable: 0,
      harness_failed: 0,
    });
    const stale = table.rows.find((r) => r.cellId === cellId(legacyRootsOnStale()));
    expect(stale?.phases[1].observed?.markers).toContain('stale_discarded');
    expect(stale?.phases[1].boundaryClass).toBe('access_revoked');
  }, 60_000);

  it('turns a server that applies a stale answer into a residual, never a match', async () => {
    const cells = [
      legacyRootsOnStale('2.5.0'),
      { ...legacyRootsOnStale('2.5.0'), confineRoots: 'on' as const },
    ];
    const observations = await runAll(cells, (f) => ({
      reportVersion: f.serverVersion,
      applyStaleAnswer: true,
    }));
    const table = buildContractTable(observationsFile(observations));
    for (const id of cells.map(cellId)) {
      const row = table.rows.find((r) => r.cellId === id);
      expect(row?.outcome).toBe('contract_residual');
      expect(row?.residuals.join('\n')).toMatch(/effective set/);
    }
  });

  it('turns a server that ignores --confine-roots into a residual', async () => {
    const cell: CellFactors = {
      serverVersion: '2.6.0',
      era: 'legacy_initialize',
      rootsCapability: 'on',
      rootsEvent: 'initial',
      confineRoots: 'on',
    };
    const [obs] = await runAll([cell], () => ({ reportVersion: '2.6.0', ignoreConfine: true }));
    const row = buildContractTable(observationsFile([obs])).rows.find(
      (r) => r.cellId === cellId(cell),
    );
    expect(row?.outcome).toBe('contract_residual');
    expect(row?.phases[0].boundaryClass).toBe('partial_overlap');
  });

  it('flags a wrong serverInfo version as a residual', async () => {
    const [obs] = await runAll([legacyRootsOnStale('2.6.0')], () => ({ reportVersion: '2.5.0' }));
    const row = buildContractTable(observationsFile([obs])).rows.find(
      (r) => r.cellId === obs.cellId,
    );
    expect(row?.outcome).toBe('contract_residual');
    expect(row?.residuals[0]).toMatch(/not the pinned 2\.6\.0/);
  });

  it('records harness_failed for a silent server, an unparseable probe, and a missing run', async () => {
    const silent = await runAll(
      [{ ...legacyRootsOnStale(), era: 'modern_server_discover' }, legacyRootsOnStale()],
      () => ({ silentOnConnect: true }),
    );
    for (const o of silent) expect(o.harnessError).toMatch(/timeout/);
    const garbled = await runAll(
      [{ ...legacyRootsOnStale('2.5.0'), rootsEvent: 'initial' }],
      () => ({
        reportVersion: '2.5.0',
        garbleAllowedList: true,
      }),
    );
    expect(garbled[0].harnessError).toMatch(/unparseable/);

    const table = buildContractTable(observationsFile([...silent, ...garbled]));
    expect(table.summary.outcomes.harness_failed).toBe(64);
    expect(table.summary.outcomes.matches_contract).toBe(0);
    const missing = table.rows.find((r) => r.runs === 0);
    expect(missing?.harnessErrors).toContain('no run recorded for this cell');
    for (const r of table.rows) {
      for (const p of r.phases) {
        expect(p.observed).toBeNull();
        expect(p.boundaryClass).toBe('indeterminate');
      }
    }
  });

  it('marks a cell unstable when its runs disagree', async () => {
    const cell = legacyRootsOnStale('2.5.0');
    const [good] = await runAll([cell]);
    const [bad] = await runAll([cell], () => ({ reportVersion: '2.5.0', applyStaleAnswer: true }));
    const table = buildContractTable(observationsFile([good, { ...bad, repeat: 2 }]));
    expect(table.rows.find((r) => r.cellId === cellId(cell))?.outcome).toBe('unstable');
  });
});

describe('ea-x1r committed contract table', () => {
  it('matches the generator byte for byte (check mode)', () => {
    const result = checkContractTable(reportDir);
    expect(result.problems).toEqual([]);
    expect(result.ok).toBe(true);
  });

  it('contains no absolute paths, UUIDs or 64-hex identifiers', () => {
    for (const name of [OBSERVATIONS_FILE, TABLE_JSON_FILE, TABLE_MD_FILE]) {
      expect(findLeaks(fs.readFileSync(path.join(reportDir, name), 'utf8')), name).toEqual([]);
    }
  });

  it('fails check mode when the committed table is edited by hand', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ea-x1r-check-'));
    try {
      for (const name of [OBSERVATIONS_FILE, TABLE_JSON_FILE, TABLE_MD_FILE]) {
        fs.copyFileSync(path.join(reportDir, name), path.join(tmp, name));
      }
      const md = path.join(tmp, TABLE_MD_FILE);
      fs.writeFileSync(
        md,
        fs.readFileSync(md, 'utf8').replace('matches_contract', 'harness_failed'),
      );
      const result = checkContractTable(tmp);
      expect(result.ok).toBe(false);
      expect(result.problems).toEqual([`${TABLE_MD_FILE} differs from the generator output`]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('keeps every cell of the committed run free of harness failures and records all 64', () => {
    const table = JSON.parse(fs.readFileSync(path.join(reportDir, TABLE_JSON_FILE), 'utf8')) as {
      summary: { cells: number; harnessFailedCells: string[] };
      rows: Array<{ runs: number }>;
    };
    expect(table.summary.cells).toBe(64);
    expect(table.rows.every((r) => r.runs > 0)).toBe(true);
    expect(table.summary.harnessFailedCells).toEqual([]);
  });
});
