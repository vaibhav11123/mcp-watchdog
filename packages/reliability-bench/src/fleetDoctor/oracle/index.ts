/**
 * Fleet Doctor independent hidden oracle (FD-06, `fleet-oracle-v1`).
 * Lab-only. Importable without the vscode module.
 */
export * from './history';
export * from './ingest';
export * from './canary';
export * from './truth';
export * from './score';
export * from './bundle';
export * from './corpus';
export * from './mutants';
export { parseScorerArgs, readRunDir, runScorer } from './main';
export { runScorerProcess, type ScorerProcessResult } from './process';
