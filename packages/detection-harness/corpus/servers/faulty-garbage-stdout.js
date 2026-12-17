#!/usr/bin/env node
/**
 * Faulty: prints human text on stdout instead of JSON-RPC. Ground truth: generic
 * (a protocol-level mess rather than a clean transport failure).
 */
process.stdout.write('Starting corpus server...\n');
process.stdout.write('Listening on stdio (not really)\n');
process.stdin.resume();
process.stdin.on('data', () => {
  process.stdout.write('still not JSON\n');
});
process.stdin.on('end', () => process.exit(0));
