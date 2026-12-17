#!/usr/bin/env node
/**
 * Faulty: keeps the pipe open and never answers a single JSON-RPC request.
 * Ground truth: transport.timeout (the client must time out, not hang forever).
 */
process.stdin.resume();
process.stdin.on('data', () => {
  /* swallow input; never reply */
});
process.stdin.on('end', () => process.exit(0));
