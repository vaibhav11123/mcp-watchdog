#!/usr/bin/env node
/**
 * Faulty: answers initialize with a protocol revision no client supports.
 * Ground truth: protocol.incompatible. Hand-rolled JSON-RPC so the revision is
 * exactly what this fixture says, not what the SDK would negotiate.
 */
let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let newline = buffer.indexOf('\n');
  while (newline >= 0) {
    const line = buffer.slice(0, newline).trim();
    buffer = buffer.slice(newline + 1);
    newline = buffer.indexOf('\n');
    if (!line) continue;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      continue;
    }
    if (message.method === 'initialize') {
      const response = {
        jsonrpc: '2.0',
        id: message.id,
        result: {
          protocolVersion: '1900-01-01',
          capabilities: { tools: {} },
          serverInfo: { name: 'corpus-faulty-protocol', version: '1.0.0' },
        },
      };
      process.stdout.write(`${JSON.stringify(response)}\n`);
    } else if (typeof message.id === 'number' || typeof message.id === 'string') {
      process.stdout.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: message.id,
          error: { code: -32601, message: 'method not found' },
        })}\n`,
      );
    }
  }
});
process.stdin.on('end', () => process.exit(0));
