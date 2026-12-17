#!/usr/bin/env node
/**
 * Faulty: completes the handshake, then never answers ping. Ground truth:
 * transport.timeout (distinct from faulty-hang.js, which never answers at all).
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
            serverInfo: { name: 'corpus-faulty-hang-after-init', version: '1.0.0' },
          },
        })}\n`,
      );
    }
  }
});
process.stdin.on('end', () => process.exit(0));
