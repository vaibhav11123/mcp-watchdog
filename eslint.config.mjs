import eslint from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  eslint.configs.recommended,
  ...tseslint.configs.recommended,
  {
    ignores: ['dist/**', 'out-test/**', 'coverage/**', 'mcp-watchdog-test/**'],
  },
  {
    files: [
      'src/**/*.ts',
      'packages/reliability-bench/src/**/*.ts',
      'packages/detection-harness/src/**/*.ts',
      'scripts/reliability-bench.ts',
      'scripts/swarm-gate.ts',
      'scripts/swarm-measure.ts',
      'scripts/factory-dev.ts',
      'scripts/swarm-verify.ts',
      'scripts/swarm-preflight.ts',
      'scripts/swarm-bench.ts',
      'scripts/swarm-discover.ts',
      'scripts/swarm-replay.ts',
      'scripts/swarm-compare.ts',
      'scripts/swarm-report.ts',
      'scripts/swarm-investigate.ts',
    ],
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
    },
  },
  {
    files: ['test/**/*.ts'],
    rules: {
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
    },
  },
);
