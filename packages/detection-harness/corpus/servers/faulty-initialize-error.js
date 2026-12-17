#!/usr/bin/env node
/**
 * Faulty: answers initialize with a JSON-RPC error instead of a result.
 * Ground truth: generic (handshake refused).
 */
let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let nl = buffer.indexOf('\n');
  while (nl >= 0) {
    const line = buffer.slice(0, nl).trim();
    buffer = buffer.slice(nl + 1);
    nl = buffer.indexOf('\n');
    if (!line) continue;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      continue;
    }
    if (message.method === 'initialize' && message.id !== undefined) {
      process.stdout.write(
        `${JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32600, message: 'initialize refused by server policy' } })}\n`,
      );
    }
  }
});
process.stdin.on('end', () => process.exit(0));
