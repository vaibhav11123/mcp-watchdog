#!/usr/bin/env node
/** Faulty: closes stdin immediately, so the client's write goes nowhere. Ground truth: spawn.closed. */
process.stdin.destroy();
setTimeout(() => process.exit(0), 50);
