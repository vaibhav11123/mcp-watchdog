/**
 * Fleet Doctor recovery (FD-12): E3 selective invalidation over the evidence
 * graph, the broad-restart ablation, and the hook that `inspect_history` and
 * `revalidate` call.
 *
 * Lab-only. Pure: no I/O, no `vscode`, no runtime dependency.
 */
export * from './plan';
export * from './engine';
export * from './hook';
export * as simulator from './simulator';
