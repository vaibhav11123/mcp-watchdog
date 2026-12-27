/**
 * Fleet Doctor evidence dependency graph (FD-11): `fleet-evidence/v1`
 * observations as leaves, `fleet-finding/v1` findings as derived nodes, with
 * the signed evidence states Current, Superseded, Indeterminate and
 * Contradicted.
 *
 * Lab-only. Pure: no I/O, no `vscode`, no runtime dependency.
 */
export * from './types';
export * from './dimensions';
export * from './timeline';
export * from './state';
export * from './graph';
