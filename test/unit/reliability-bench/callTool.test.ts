import { describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { createAsyncAggregator } from '../../../packages/reliability-bench/src/fixtures/asyncAggregator';
import { resolveCodexBinary } from '../../../packages/reliability-bench/src/adapters/codex';

describe('aggregator tools/call', () => {
  it('invokes registered tools and rejects unknown names', async () => {
    const agg = await createAsyncAggregator({ holdListUntilRelease: false });
    const client = new Client({ name: 't', version: '1' }, { capabilities: {} });
    await client.connect(agg.clientTransport);
    try {
      await agg.registerTool({ name: 'gamma' });
      const ok = await client.callTool({ name: 'gamma', arguments: {} });
      expect(ok.isError).toBeFalsy();
      const text = Array.isArray(ok.content) ? ok.content[0] : undefined;
      expect(text && 'text' in text ? text.text : '').toBe('ok:gamma');

      const bad = await client.callTool({ name: 'missing', arguments: {} });
      expect(bad.isError).toBe(true);
    } finally {
      await client.close();
      await agg.close();
    }
  });
});

describe('codex binary resolver', () => {
  it('returns null when CODEX_BIN points at a missing path', async () => {
    const prev = process.env.CODEX_BIN;
    process.env.CODEX_BIN = '/tmp/mcp-watchdog-no-such-codex-binary';
    try {
      await expect(resolveCodexBinary()).resolves.toBeNull();
    } finally {
      if (prev === undefined) delete process.env.CODEX_BIN;
      else process.env.CODEX_BIN = prev;
    }
  });
});
