import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createProxyServer } from '../src/server.js';
import { createWindsurfConnectPoolBackend } from '../src/backends/windsurf-connect-pool.js';
import { encodeConnectFrame, gzipPayload } from '../src/protocol/windsurf/connect-frame.js';
import {
  writeMessageField,
  writeStringField,
  writeVarintField,
} from '../src/protocol/windsurf/protobuf-wire.js';

async function startServer(backend) {
  const server = createProxyServer({ backend });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    base: `http://127.0.0.1:${port}`,
    close: () => new Promise(resolve => server.close(resolve)),
  };
}

async function jsonFetch(url, options = {}) {
  const res = await fetch(url, {
    headers: { 'content-type': 'application/json', ...(options.headers || {}) },
    ...options,
  });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
}

function activeAccount() {
  return {
    id: 'acc_stats',
    email: 'stats@example.com',
    status: 'active',
    tier: 'Pro',
    jwt: 'jwt.stats',
  };
}

function messageBody() {
  return {
    model: 'claude-opus-4.6',
    max_tokens: 32,
    messages: [{ role: 'user', content: 'hello stats' }],
  };
}

async function connectTextResponse(text = 'ok') {
  const payload = Buffer.concat([
    writeStringField(1, 'bot_stats'),
    writeStringField(3, text),
    writeMessageField(7, usagePayload()),
    writeVarintField(5, 2),
  ]);
  return new Response(Buffer.concat([
    encodeConnectFrame(await gzipPayload(payload), { compressed: true }),
    encodeConnectFrame(Buffer.from('{}'), { flags: 0x03 }),
  ]), {
    status: 200,
    headers: { 'content-type': 'application/connect+proto' },
  });
}

function usagePayload() {
  return Buffer.concat([
    writeVarintField(2, 11),
    writeVarintField(3, 7),
    writeStringField(7, 'provider-stats'),
    writeStringField(9, 'claude-opus-4-6'),
  ]);
}

describe('dashboard stats routes', () => {
  it('records /v1/messages traffic and resets stats', async () => {
    const backend = createWindsurfConnectPoolBackend({
      accounts: [activeAccount()],
      accountStore: false,
      useDefaultStore: false,
      async fetchImpl() {
        return connectTextResponse('stats ok');
      },
    });
    const server = await startServer(backend);
    try {
      const before = await jsonFetch(`${server.base}/dashboard/api/stats`);
      assert.equal(before.status, 200);
      assert.equal(before.json.totalRequests, 0);

      const msg = await jsonFetch(`${server.base}/v1/messages`, {
        method: 'POST',
        headers: { authorization: 'Bearer test', 'anthropic-version': '2023-06-01' },
        body: JSON.stringify(messageBody()),
      });
      assert.equal(msg.status, 200);
      assert.equal(msg.json.content[0].text, 'stats ok');

      const after = await jsonFetch(`${server.base}/dashboard/api/stats`);
      assert.equal(after.json.totalRequests, 1);
      assert.equal(after.json.successCount, 1);
      assert.equal(after.json.modelCounts['claude-opus-4-6'].requests, 1);
      assert.equal(after.json.accountCounts.acc_stats.requests, 1);
      assert.equal(after.json.tokenTotals.output, 7);

      const reset = await jsonFetch(`${server.base}/dashboard/api/stats`, { method: 'DELETE' });
      assert.equal(reset.status, 200);
      assert.equal(reset.json.success, true);

      const empty = await jsonFetch(`${server.base}/dashboard/api/stats`);
      assert.equal(empty.json.totalRequests, 0);
    } finally {
      await server.close();
      backend.close();
    }
  });
});
