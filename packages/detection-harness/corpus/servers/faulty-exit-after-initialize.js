#!/usr/bin/env node
/**
 * Faulty: completes the handshake, then exits before answering anything else.
 * Ground truth: spawn.closed.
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
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: message.id,
          result: {
            protocolVersion: '2025-06-18',
            capabilities: { tools: {} },
            serverInfo: { name: 'corpus-faulty-exit', version: '1.0.0' },
          },
        })}\n`,
      );
      setTimeout(() => process.exit(1), 50);
    }
  }
});
process.stdin.on('end', () => process.exit(0));
