import { configDefaults, defineConfig } from 'vitest/config';

// The FD-13 simulator gate is CPU-bound for tens of seconds per file. It runs as a later
// group, after every other unit test, so it never slows timing-sensitive tests beside it.
const SIMULATOR_GATE = ['test/unit/fleet-doctor/recovery/{gate-*,mutations}.test.ts'];

export default defineConfig({
  test: {
    environment: 'node',
    // Fixture repos must not pick up the developer's git config: commit signing there can
    // stall each commit for tens of seconds, and hooks or fsmonitor change what tests see.
    env: { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
    coverage: {
      provider: 'v8',
      include: ['src/monitor.ts', 'src/config-core.ts'],
      thresholds: {
        lines: 85,
        functions: 85,
        branches: 80,
        statements: 85,
      },
    },
    projects: [
      {
        extends: true,
        test: {
          name: 'unit',
          include: ['test/unit/**/*.test.ts'],
          exclude: [...configDefaults.exclude, ...SIMULATOR_GATE],
        },
      },
      {
        extends: true,
        test: {
          name: 'simulator-gate',
          include: SIMULATOR_GATE,
          sequence: { groupOrder: 1 },
        },
      },
    ],
  },
});
