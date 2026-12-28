#!/usr/bin/env node
/**
 * Install the packed CLI tarball the way a customer would, with no clone and no dev deps,
 * and prove it runs, keeps env/header values out of its output, upgrades and uninstalls
 * cleanly. Never publishes and never touches the network: npm runs --offline against an
 * empty cache with an unroutable registry.
 *
 *   node scripts/check-cli-tarball.mjs [--json-out <file>]
 *
 * Steps: stage + content gate + pack (scripts/pack-cli.mjs) -> global install into a temp
 * prefix with a temp HOME/USERPROFILE -> --help, --version, doctor (healthy and failing
 * configs against a dependency-free fixture MCP server) -> demo (its bundled synthetic
 * servers) -> uninstall -> upgrade over an
 * older tarball -> uninstall -> assert nothing is left behind.
 */
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { startHttpFixture } from './fixture-mcp-plain.mjs';
import {
  CLI_BIN_NAME,
  PACK_ALLOWLIST,
  ROOT,
  checkPackResult,
  isEntryPoint,
  pack,
  packDryRun,
  readBudget,
  readRootManifest,
  runNpm,
  stage,
} from './pack-cli.mjs';

const isWin = process.platform === 'win32';
const failures = [];
const notes = [];
const timings = {};

function check(ok, message) {
  if (!ok) failures.push(message);
  return ok;
}

function log(message) {
  process.stderr.write(`check-cli-tarball: ${message}\n`);
}

/** Child env with no npm/node settings leaking in from the caller (npm run sets many). */
function isolatedEnv(tmp) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (/^npm_/i.test(k) || /^(NODE_PATH|NODE_OPTIONS|NODE_EXTRA_CA_CERTS)$/i.test(k)) continue;
    env[k] = v;
  }
  const home = path.join(tmp, 'home');
  const pathKey = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH';
  Object.assign(env, {
    HOME: home,
    USERPROFILE: home,
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    XDG_CONFIG_HOME: path.join(home, '.config'),
    XDG_CACHE_HOME: path.join(home, '.cache'),
    [pathKey]: [path.dirname(process.execPath), env[pathKey]].filter(Boolean).join(path.delimiter),
  });
  return env;
}

function npmEnv(tmp) {
  return {
    ...isolatedEnv(tmp),
    npm_config_prefix: path.join(tmp, 'prefix'),
    npm_config_cache: path.join(tmp, 'npm-cache'),
    npm_config_userconfig: path.join(tmp, 'home', '.npmrc'),
    npm_config_globalconfig: path.join(tmp, 'npmrc-global'),
    npm_config_registry: 'http://127.0.0.1:9/',
    npm_config_offline: 'true',
    npm_config_audit: 'false',
    npm_config_fund: 'false',
    npm_config_update_notifier: 'false',
    npm_config_loglevel: 'warn',
    TMP: path.join(tmp, 'npm-tmp'),
    TEMP: path.join(tmp, 'npm-tmp'),
    TMPDIR: path.join(tmp, 'npm-tmp'),
  };
}

function cliEnv(tmp) {
  const cliTmp = path.join(tmp, 'cli-tmp');
  return { ...isolatedEnv(tmp), TMP: cliTmp, TEMP: cliTmp, TMPDIR: cliTmp };
}

function globalLayout(prefix) {
  return isWin
    ? {
        pkgDir: path.join(prefix, 'node_modules', 'mcp-watchdog'),
        shim: path.join(prefix, `${CLI_BIN_NAME}.cmd`),
        shims: ['', '.cmd', '.ps1'].map((ext) => path.join(prefix, `${CLI_BIN_NAME}${ext}`)),
      }
    : {
        pkgDir: path.join(prefix, 'lib', 'node_modules', 'mcp-watchdog'),
        shim: path.join(prefix, 'bin', CLI_BIN_NAME),
        shims: [path.join(prefix, 'bin', CLI_BIN_NAME)],
      };
}

function listFiles(dir, base = dir) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...listFiles(p, base));
    else out.push(path.relative(base, p).replace(/\\/g, '/'));
  }
  return out.sort();
}

/** Run the installed bin shim (async: the HTTP fixture shares this event loop). */
function runShim(shim, args, { cwd, env }) {
  return new Promise((resolve) => {
    const started = performance.now();
    const quote = (s) => (/[\s"&|<>^]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);
    const child = isWin
      ? spawn(quote(shim), args.map(quote), { cwd, env, shell: true, windowsHide: true })
      : spawn(shim, args, { cwd, env });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => (stdout += c));
    child.stderr.on('data', (c) => (stderr += c));
    const timer = setTimeout(() => child.kill(), 60_000);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, ms: Math.round(performance.now() - started) });
    });
  });
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

async function waitGone(pid, ms = 5_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (!alive(pid)) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return !alive(pid);
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function npmGlobal(tmp, args) {
  const started = performance.now();
  const res = runNpm([...args, '--global', '--offline', '--ignore-scripts'], {
    cwd: tmp,
    env: npmEnv(tmp),
  });
  return { ...res, ms: Math.round(performance.now() - started) };
}

function install(tmp, tarball, label) {
  const res = npmGlobal(tmp, ['install', tarball]);
  check(res.status === 0, `${label}: npm install exited ${res.status}: ${res.stderr.trim()}`);
  return res;
}

function uninstallAndAssertClean(tmp, label) {
  const prefix = path.join(tmp, 'prefix');
  const layout = globalLayout(prefix);
  const res = npmGlobal(tmp, ['uninstall', 'mcp-watchdog']);
  check(res.status === 0, `${label}: npm uninstall exited ${res.status}: ${res.stderr.trim()}`);
  for (const s of layout.shims) check(!fs.existsSync(s), `${label}: bin shim left behind: ${s}`);
  check(!fs.existsSync(layout.pkgDir), `${label}: package dir left behind: ${layout.pkgDir}`);
  const leftovers = listFiles(prefix);
  check(leftovers.length === 0, `${label}: files left in prefix: ${leftovers.join(', ')}`);
  return res;
}

function assertNoSecrets(label, run, sentinels) {
  for (const s of sentinels) {
    check(!run.stdout.includes(s) && !run.stderr.includes(s), `${label}: printed a secret value`);
  }
}

async function main() {
  const jsonOutIdx = process.argv.indexOf('--json-out');
  const jsonOut = jsonOutIdx > 0 ? path.resolve(process.argv[jsonOutIdx + 1]) : undefined;
  const version = readRootManifest().version;
  const gitBefore = gitStatus();

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-watchdog-cli-pkg-'));
  for (const d of ['home', 'prefix', 'npm-cache', 'npm-tmp', 'cli-tmp', 'packs', 'work']) {
    fs.mkdirSync(path.join(tmp, d), { recursive: true });
  }
  fs.writeFileSync(path.join(tmp, 'home', '.npmrc'), '');
  fs.writeFileSync(path.join(tmp, 'npmrc-global'), '');
  const http = await startHttpFixture();
  const result = {
    platform: `${process.platform}-${process.arch}`,
    node: process.version,
    version,
  };

  try {
    // 1. Stage, gate and pack the release tarball.
    const staged = await stage();
    for (const p of staged.bundle.problems) check(false, p);
    const dry = packDryRun(staged.dir);
    for (const p of checkPackResult(dry, readBudget())) check(false, `content gate: ${p}`);
    const current = pack(staged.dir, path.join(tmp, 'packs'));
    result.package = {
      files: current.files.map((f) => ({ path: f.path, size: f.size })),
      entryCount: current.entryCount,
      tarballBytes: current.size,
      unpackedBytes: current.unpackedSize,
    };
    log(
      `packed ${path.basename(current.tarball)} (${current.size} B, ${current.entryCount} files)`,
    );

    // An older build for the upgrade check: lower prerelease version plus a file the release
    // no longer ships, which must disappear when the release is installed over it.
    const base = await stage({
      dir: path.join(tmp, 'base-stage'),
      version: `${version}-upgrade-base.0`,
      extraFiles: { 'dist/legacy-only.txt': 'removed in the next version\n' },
    });
    const baseTgz = pack(base.dir, path.join(tmp, 'packs')).tarball;

    const prefix = path.join(tmp, 'prefix');
    const layout = globalLayout(prefix);

    // 2. Fresh install, offline, empty cache.
    const fresh = install(tmp, current.tarball, 'fresh install');
    timings.installOfflineMs = fresh.ms;
    check(fs.existsSync(layout.shim), `fresh install: no bin shim at ${layout.shim}`);
    check(
      JSON.stringify(listFiles(layout.pkgDir)) === JSON.stringify([...PACK_ALLOWLIST].sort()),
      `fresh install: installed files ${listFiles(layout.pkgDir).join(', ')} != allowlist`,
    );
    check(
      !fs.existsSync(path.join(layout.pkgDir, 'node_modules')),
      'fresh install: npm installed dependencies (the package must have none)',
    );

    const env = cliEnv(tmp);
    const empty = path.join(tmp, 'work', 'empty');
    fs.mkdirSync(empty);

    // 3. --help (first run after install: cold latency).
    const help = await runShim(layout.shim, ['--help'], { cwd: empty, env });
    timings.firstHelpMs = help.ms;
    check(help.code === 0, `--help exited ${help.code}: ${help.stderr.trim()}`);
    check(help.stdout.includes('mcp-watchdog'), '--help did not print usage');
    const help2 = await runShim(layout.shim, ['--help'], { cwd: empty, env });
    timings.warmHelpMs = help2.ms;

    // 4. --version: optional until the CLI contract adds it; if it prints a version, it must match.
    const ver = await runShim(layout.shim, ['--version'], { cwd: empty, env });
    const verLine = ver.stdout.trim().split(/\r?\n/)[0] ?? '';
    if (/^v?\d+\.\d+\.\d+/.test(verLine)) {
      check(ver.code === 0, `--version exited ${ver.code}`);
      check(verLine.replace(/^v/, '') === version, `--version printed ${verLine}, want ${version}`);
      result.versionFlag = 'present';
    } else {
      result.versionFlag = 'absent';
      notes.push(`--version is not implemented yet (exit ${ver.code}; output is doctor JSON)`);
    }

    // 5. doctor against the fixture: healthy config (stdio + HTTP) and a failing config.
    const sentinels = [
      `wd-env-${randomBytes(12).toString('hex')}`,
      `wd-hdr-${randomBytes(12).toString('hex')}`,
    ];
    const fixtureCopy = path.join(tmp, 'work', 'fixture-mcp-plain.mjs');
    fs.copyFileSync(path.join(ROOT, 'scripts', 'fixture-mcp-plain.mjs'), fixtureCopy);
    const pidFile = path.join(tmp, 'work', 'fixture.pid');
    const stdioServer = {
      command: process.execPath,
      args: [fixtureCopy, '--pid-file', pidFile],
      env: { FIXTURE_TOKEN: sentinels[0] },
    };
    const httpServer = {
      type: 'http',
      url: http.url,
      headers: { Authorization: `Bearer ${sentinels[1]}`, 'X-Api-Key': sentinels[1] },
    };

    const healthyDir = path.join(tmp, 'work', 'healthy');
    fs.mkdirSync(healthyDir);
    fs.writeFileSync(
      path.join(healthyDir, '.mcp.json'),
      JSON.stringify({ mcpServers: { 'fixture-stdio': stdioServer, 'fixture-http': httpServer } }),
    );
    const requestsBefore = http.requests;
    const ok = await runShim(layout.shim, ['doctor', '--approve', 'all'], {
      cwd: healthyDir,
      env,
    });
    timings.doctorHealthyMs = ok.ms;
    const okJson = parseJson(ok.stdout);
    check(okJson !== undefined, `doctor (healthy): stdout is not JSON: ${ok.stdout.slice(0, 300)}`);
    check(ok.code === 0, `doctor (healthy) exited ${ok.code}: ${ok.stdout.slice(0, 300)}`);
    check(okJson?.ok === true, 'doctor (healthy): ok !== true');
    const okStates = Object.fromEntries((okJson?.servers ?? []).map((s) => [s.name, s.state]));
    check(
      okStates['fixture-stdio'] === 'healthy' && okStates['fixture-http'] === 'healthy',
      `doctor (healthy): server states ${JSON.stringify(okStates)}`,
    );
    check(http.requests > requestsBefore, 'doctor (healthy): HTTP fixture saw no requests');
    assertNoSecrets('doctor (healthy)', ok, sentinels);
    const pid = Number(fs.existsSync(pidFile) ? fs.readFileSync(pidFile, 'utf8') : NaN);
    check(Number.isInteger(pid), 'doctor (healthy): stdio fixture never started');
    if (Number.isInteger(pid)) {
      check(await waitGone(pid), `doctor (healthy): stdio fixture pid ${pid} still running`);
    }

    const failingDir = path.join(tmp, 'work', 'failing');
    fs.mkdirSync(failingDir);
    fs.writeFileSync(
      path.join(failingDir, '.mcp.json'),
      JSON.stringify({
        mcpServers: {
          'fixture-stdio': stdioServer,
          missing: { command: 'definitely-not-a-binary-wd', env: { FIXTURE_TOKEN: sentinels[0] } },
          refused: {
            type: 'http',
            url: `http://127.0.0.1:${await freePort()}/mcp`,
            headers: httpServer.headers,
          },
        },
      }),
    );
    fs.rmSync(pidFile, { force: true });
    const bad = await runShim(layout.shim, ['doctor', '--approve', 'all'], {
      cwd: failingDir,
      env,
    });
    timings.doctorFailingMs = bad.ms;
    const badJson = parseJson(bad.stdout);
    check(
      badJson !== undefined,
      `doctor (failing): stdout is not JSON: ${bad.stdout.slice(0, 300)}`,
    );
    check(bad.code === 1, `doctor (failing) exited ${bad.code}, want 1`);
    check(badJson?.ok === false, 'doctor (failing): ok !== false');
    const badServers = Object.fromEntries((badJson?.servers ?? []).map((s) => [s.name, s]));
    check(
      badServers['fixture-stdio']?.state === 'healthy',
      'doctor (failing): fixture not healthy',
    );
    for (const name of ['missing', 'refused']) {
      const s = badServers[name];
      check(
        s && s.state !== 'healthy' && typeof s.causeId === 'string',
        `doctor (failing): ${name} not reported as failed with a cause: ${JSON.stringify(s)}`,
      );
    }
    assertNoSecrets('doctor (failing)', bad, sentinels);
    const pid2 = Number(fs.existsSync(pidFile) ? fs.readFileSync(pidFile, 'utf8') : NaN);
    if (Number.isInteger(pid2)) {
      check(await waitGone(pid2), `doctor (failing): stdio fixture pid ${pid2} still running`);
    }

    // 5b. demo: its synthetic servers ship inside the bundle and run from the installed package.
    const homeBefore = listFiles(path.join(tmp, 'home'));
    const demo = await runShim(layout.shim, ['demo'], { cwd: empty, env });
    timings.demoMs = demo.ms;
    const demoJson = parseJson(demo.stdout);
    check(demo.code === 0, `demo exited ${demo.code}: ${demo.stdout.slice(0, 300)} ${demo.stderr}`);
    check(
      demoJson?.command === 'demo' && demoJson?.simulation === true,
      'demo: not a demo document',
    );
    check(demoJson?.verification?.outcome === 'resolved', 'demo: fix did not verify');
    check(
      demoJson?.cleanup?.tempDirRemoved === true && demoJson?.cleanup?.processesLeftRunning === 0,
      `demo: cleanup ${JSON.stringify(demoJson?.cleanup)}`,
    );
    check(listFiles(empty).length === 0, `demo wrote into its cwd: ${listFiles(empty).join(', ')}`);
    check(
      JSON.stringify(listFiles(path.join(tmp, 'home'))) === JSON.stringify(homeBefore),
      'demo changed the home directory',
    );

    const cliTmpLeft = listFiles(path.join(tmp, 'cli-tmp'));
    check(cliTmpLeft.length === 0, `CLI left temp files: ${cliTmpLeft.join(', ')}`);

    // 6. Uninstall leaves no shim, no package dir and no files in the prefix.
    timings.uninstallMs = uninstallAndAssertClean(tmp, 'uninstall').ms;

    // 7. Upgrade: install the older build, then the release over it.
    install(tmp, baseTgz, 'upgrade base install');
    check(
      fs.existsSync(path.join(layout.pkgDir, 'dist', 'legacy-only.txt')),
      'upgrade base install: legacy file missing (base build did not install)',
    );
    const baseHelp = await runShim(layout.shim, ['--help'], { cwd: empty, env });
    check(baseHelp.code === 0, `upgrade base --help exited ${baseHelp.code}`);
    timings.upgradeInstallMs = install(tmp, current.tarball, 'upgrade').ms;
    const installedVersion = parseJson(
      fs.readFileSync(path.join(layout.pkgDir, 'package.json'), 'utf8'),
    )?.version;
    check(
      installedVersion === version,
      `upgrade: installed version ${installedVersion}, want ${version}`,
    );
    check(
      JSON.stringify(listFiles(layout.pkgDir)) === JSON.stringify([...PACK_ALLOWLIST].sort()),
      `upgrade: installed files ${listFiles(layout.pkgDir).join(', ')} != allowlist`,
    );
    const upHelp = await runShim(layout.shim, ['--help'], { cwd: empty, env });
    check(upHelp.code === 0, `upgrade --help exited ${upHelp.code}`);
    uninstallAndAssertClean(tmp, 'upgrade uninstall');
  } finally {
    await http.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }

  check(!fs.existsSync(tmp), `temp dir not removed: ${tmp}`);
  const gitAfter = gitStatus();
  if (gitBefore !== undefined) {
    check(gitAfter === gitBefore, `repo working tree changed:\n${gitAfter}`);
  }

  result.timings = timings;
  result.notes = notes;
  result.failures = failures;
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  if (jsonOut) fs.writeFileSync(jsonOut, `${JSON.stringify(result, null, 2)}\n`);
  for (const n of notes) log(`note: ${n}`);
  if (failures.length > 0) {
    log(`FAIL\n${failures.map((f) => `  - ${f}`).join('\n')}`);
    process.exit(1);
  }
  log('OK');
}

/** `git status --porcelain` of the repo, or undefined outside a git checkout. */
function gitStatus() {
  const res = spawnSync('git', ['status', '--porcelain'], {
    cwd: ROOT,
    encoding: 'utf8',
    windowsHide: true,
  });
  return res.error || res.status !== 0 ? undefined : res.stdout;
}

if (isEntryPoint(import.meta.url)) {
  main().catch((err) => {
    log(err instanceof Error ? (err.stack ?? err.message) : String(err));
    process.exit(1);
  });
}
