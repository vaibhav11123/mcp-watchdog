import fs from 'node:fs';
import path from 'node:path';
import { build, type BuildOptions } from 'esbuild';
import { describe, expect, it } from 'vitest';

const root = path.resolve(__dirname, '../../..');
const scripts = (
  JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')) as {
    scripts: Record<string, string>;
  }
).scripts;

/** The esbuild options of a package.json build script, so this test bundles exactly what ships. */
function optionsFrom(script: string): BuildOptions {
  const args = script.trim().split(/\s+/);
  expect(args[0]).toBe('esbuild');
  const opts: BuildOptions & { entryPoints: string[]; external: string[] } = {
    absWorkingDir: root,
    entryPoints: [],
    external: [],
    alias: {},
    write: false,
    metafile: true,
    logLevel: 'silent',
  };
  for (const arg of args.slice(1)) {
    if (!arg.startsWith('--')) opts.entryPoints.push(arg);
    else if (arg === '--bundle') opts.bundle = true;
    else if (arg.startsWith('--external:')) opts.external.push(arg.slice('--external:'.length));
    else if (arg.startsWith('--format=')) opts.format = arg.slice(9) as BuildOptions['format'];
    else if (arg.startsWith('--platform='))
      opts.platform = arg.slice(11) as BuildOptions['platform'];
    else if (arg.startsWith('--alias:')) {
      const [from, to] = arg.slice('--alias:'.length).split('=');
      opts.alias![from] = to;
    } else if (!arg.startsWith('--outfile=')) throw new Error(`unhandled esbuild flag ${arg}`);
  }
  return opts;
}

const RESEARCH = /(^|\/)packages\/(reliability-bench|detection-harness)\//;

describe('shipped bundles exclude the research packages', () => {
  for (const name of ['build:ext', 'build:cli']) {
    it(
      name,
      async () => {
        const result = await build(optionsFrom(scripts[name]));
        const inputs = Object.keys(result.metafile!.inputs).map((p) => p.replace(/\\/g, '/'));
        expect(inputs.length).toBeGreaterThan(10);
        expect(inputs.filter((p) => RESEARCH.test(p))).toEqual([]);
      },
      60_000,
    );
  }
});
