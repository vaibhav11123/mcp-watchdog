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
      'packages/core/src/**/*.ts',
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
      'scripts/measure/*.ts',
      'scripts/capabilities.ts',
      'scripts/distribution.ts',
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
  // The shipped extension and CLI bundle src/ and packages/core; research packages stay out.
  {
    files: ['src/**/*.ts', 'packages/core/src/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: [
                '**/reliability-bench/**',
                '@mcp-watchdog/reliability-bench',
                '**/detection-harness/**',
                '@mcp-watchdog/detection-harness',
              ],
              message:
                'Research packages stay out of the shipped extension and CLI. Move the capability into packages/core.',
            },
          ],
        },
      ],
    },
  },
  {
    files: ['packages/core/src/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            { name: 'vscode', message: 'packages/core must stay importable without vscode.' },
          ],
          patterns: [
            {
              group: [
                '**/reliability-bench/**',
                '@mcp-watchdog/reliability-bench',
                '**/detection-harness/**',
                '@mcp-watchdog/detection-harness',
                '../../../src/*',
                '../../../../src/*',
                '../../../../../src/*',
              ],
              message:
                'packages/core must not import the extension (src/) or the research packages.',
            },
          ],
        },
      ],
    },
  },
  {
    files: ['test/**/*.ts'],
    rules: {
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
    },
  },
);
