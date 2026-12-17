#!/usr/bin/env node
/** Faulty: exits 1 before serving anything. Ground truth: spawn.closed. */
process.stderr.write('corpus-faulty-exit: fatal: configuration rejected at startup\n');
process.exit(1);
