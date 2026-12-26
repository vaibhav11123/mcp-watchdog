import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/unit/**/*.test.ts'],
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
  },
});
