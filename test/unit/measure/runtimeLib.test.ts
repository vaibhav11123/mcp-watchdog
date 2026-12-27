import { describe, expect, it } from 'vitest';
import {
  addedEntries,
  buildFleetConfig,
  contextCost,
  descendantsOf,
  fleetSize,
  isLoopback,
  median,
  parseHarnessArgs,
  parseProcStat,
  parsePsTable,
  parseStraceNetwork,
  parseVmRssKb,
  percentile,
  spillPath,
  summarize,
} from '../../../scripts/measure/runtimeLib';

describe('statistics', () => {
  it('median handles odd, even and empty input', () => {
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 3, 2])).toBe(2.5);
    expect(median([])).toBeNull();
  });

  it('percentile uses nearest rank', () => {
    const v = Array.from({ length: 20 }, (_, i) => i + 1);
    expect(percentile(v, 95)).toBe(19);
    expect(percentile(v, 100)).toBe(20);
    expect(percentile([7], 50)).toBe(7);
  });

  it('summarize rounds and reports n', () => {
    expect(summarize([10.04, 20.06, 30])).toEqual({
      n: 3,
      median: 20.1,
      min: 10,
      max: 30,
      p95: 30,
      mean: 20,
    });
    expect(summarize([]).median).toBeNull();
  });
});

describe('contextCost', () => {
  it('counts utf8 bytes, non-empty lines and approximate tokens', () => {
    expect(contextCost('')).toEqual({ bytes: 0, lines: 0, approxTokens: 0 });
    expect(contextCost('{"a":1}\n')).toEqual({ bytes: 8, lines: 1, approxTokens: 2 });
    expect(contextCost('—').bytes).toBe(3);
  });

  it('recognises the CLI spill pointer only', () => {
    expect(spillPath('{"ok":false,"spilled":true,"path":"/w/.mcp-watchdog/last-run.json"}\n')).toBe(
      '/w/.mcp-watchdog/last-run.json',
    );
    expect(spillPath('{"ok":true,"servers":[]}')).toBeNull();
    expect(spillPath('mcp-watchdog — usage')).toBeNull();
  });
});

describe('buildFleetConfig', () => {
  const paths = {
    nodePath: '/usr/bin/node',
    fixturePath: '/repo/scripts/measure/stdio-fixture-server.mjs',
    marker: 'mwd-measure-abc',
    httpUrl: 'http://127.0.0.1:4000/mcp',
    refusedUrl: 'http://127.0.0.1:4001/mcp',
  };

  it('builds ordinal names for every server kind', () => {
    const spec = { healthy: 2, hang: 1, missingBinary: 1, refusedHttp: 1, http: 1 };
    const cfg = buildFleetConfig(spec, paths);
    expect(Object.keys(cfg.mcpServers)).toEqual([
      'ok-000',
      'ok-001',
      'hang-000',
      'missing-000',
      'refused-000',
      'http-000',
    ]);
    expect(fleetSize(spec)).toBe(6);
    expect(cfg.mcpServers['ok-000']).toEqual({
      command: '/usr/bin/node',
      args: [paths.fixturePath, '--marker', 'mwd-measure-abc', '--mode', 'ok'],
    });
    expect(cfg.mcpServers['hang-000']).toMatchObject({ args: expect.arrayContaining(['hang']) });
    expect(cfg.mcpServers['refused-000']).toEqual({ type: 'http', url: paths.refusedUrl });
  });

  it('never puts env or headers into the config', () => {
    const cfg = buildFleetConfig({ healthy: 3, http: 1 }, paths);
    expect(JSON.stringify(cfg)).not.toMatch(/"env"|"headers"/);
  });

  it('requires URLs for HTTP kinds', () => {
    expect(() =>
      buildFleetConfig({ healthy: 0, http: 1 }, { ...paths, httpUrl: undefined }),
    ).toThrow(/httpUrl/);
    expect(() =>
      buildFleetConfig({ healthy: 0, refusedHttp: 1 }, { ...paths, refusedUrl: undefined }),
    ).toThrow(/refusedUrl/);
  });
});

describe('process tables', () => {
  it('parses /proc stat with spaces and parentheses in comm', () => {
    expect(parseProcStat('4242 (node (worker) x) S 4100 4242 4242 0 -1')).toEqual({
      pid: 4242,
      ppid: 4100,
      command: 'node (worker) x',
    });
    expect(parseProcStat('garbage')).toBeNull();
  });

  it('parses ps output', () => {
    const t = parsePsTable(
      '  1     0  1200 /sbin/launchd\n 50     1 40960 node cli.js --marker m\nbad line\n',
    );
    expect(t).toEqual([
      { pid: 1, ppid: 0, rssKb: 1200, command: '/sbin/launchd' },
      { pid: 50, ppid: 1, rssKb: 40960, command: 'node cli.js --marker m' },
    ]);
  });

  it('finds all descendants, not the root or unrelated processes', () => {
    const table = [
      { pid: 10, ppid: 1 },
      { pid: 11, ppid: 10 },
      { pid: 12, ppid: 10 },
      { pid: 13, ppid: 11 },
      { pid: 20, ppid: 1 },
    ];
    expect([...descendantsOf(10, table)].sort()).toEqual([11, 12, 13]);
    expect(descendantsOf(99, table).size).toBe(0);
  });

  it('reads VmRSS', () => {
    expect(parseVmRssKb('Name:\tnode\nVmRSS:\t   65432 kB\nThreads: 7\n')).toBe(65432);
    expect(parseVmRssKb('Name:\tzombie\n')).toBeNull();
  });
});

describe('parseStraceNetwork', () => {
  it('classifies inet, inet6 and unix connects and counts inet sockets once', () => {
    const log = [
      '100 socket(AF_UNIX, SOCK_STREAM|SOCK_CLOEXEC, 0) = 3',
      '100 connect(3, {sa_family=AF_UNIX, sun_path="/var/run/nscd/socket"}, 110) = -1 ENOENT',
      '100 socket(AF_INET, SOCK_STREAM|SOCK_CLOEXEC|SOCK_NONBLOCK, IPPROTO_IP) = 21',
      '100 connect(21, {sa_family=AF_INET, sin_port=htons(3921), sin_addr=inet_addr("127.0.0.1")}, 16 <unfinished ...>',
      '101 <... connect resumed>) = -1 EINPROGRESS (Operation now in progress)',
      '102 socket(AF_INET6, SOCK_STREAM, IPPROTO_IP) = 22',
      '102 connect(22, {sa_family=AF_INET6, sin6_port=htons(443), sin6_flowinfo=htonl(0), inet_pton(AF_INET6, "2606:4700::1", &sin6_addr), sin6_scope_id=0}, 28) = 0',
    ].join('\n');
    const n = parseStraceNetwork(log);
    expect(n.inetSocketCalls).toBe(2);
    expect(n.unixConnects).toBe(1);
    expect(n.inetConnects).toEqual([
      { family: 'inet', address: '127.0.0.1', port: 3921, loopback: true },
      { family: 'inet6', address: '2606:4700::1', port: 443, loopback: false },
    ]);
    expect(n.loopbackConnects).toBe(1);
    expect(n.externalConnects).toBe(1);
  });

  it('reports zero for a log with no network calls', () => {
    expect(parseStraceNetwork('100 +++ exited with 0 +++\n')).toEqual({
      inetSocketCalls: 0,
      inetConnects: [],
      unixConnects: 0,
      loopbackConnects: 0,
      externalConnects: 0,
    });
  });

  it('isLoopback covers v4, v6 and mapped addresses', () => {
    expect(isLoopback('127.0.0.1')).toBe(true);
    expect(isLoopback('127.1.2.3')).toBe(true);
    expect(isLoopback('::1')).toBe(true);
    expect(isLoopback('::ffff:127.0.0.1')).toBe(true);
    expect(isLoopback('10.0.0.1')).toBe(false);
    expect(isLoopback('::ffff:8.8.8.8')).toBe(false);
  });
});

describe('addedEntries and args', () => {
  it('lists only new entries', () => {
    expect(addedEntries(['a', 'b/'], ['a', 'b/', 'b/c', '.mcp-watchdog/'])).toEqual([
      '.mcp-watchdog/',
      'b/c',
    ]);
  });

  it('parses harness flags and caps --quick', () => {
    expect(parseHarnessArgs([])).toEqual({
      repeats: 5,
      coldRepeats: 3,
      dropCaches: false,
      quick: false,
    });
    expect(
      parseHarnessArgs([
        '--repeats',
        '9',
        '--cold-repeats',
        '0',
        '--drop-caches',
        '--only',
        'help,stdio-1',
      ]),
    ).toEqual({
      repeats: 9,
      coldRepeats: 0,
      dropCaches: true,
      quick: false,
      only: ['help', 'stdio-1'],
    });
    expect(parseHarnessArgs(['--quick']).repeats).toBe(2);
    expect(() => parseHarnessArgs(['--repeats', '0'])).toThrow(/positive/);
    expect(() => parseHarnessArgs(['--bogus'])).toThrow(/Unknown/);
  });
});
