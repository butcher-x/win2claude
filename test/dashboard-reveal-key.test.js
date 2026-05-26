import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createWindsurfAccountAdmin } from '../src/backends/windsurf-account-admin.js';

describe('dashboard reveal-key safety', () => {
  it('rejects account key reveal by default and only returns masked metadata when enabled', async () => {
    const previous = process.env.WIN2CLAUDE_ALLOW_REVEAL_KEY;
    const admin = createWindsurfAccountAdmin({
      accountPool: {
        accounts: [{
          id: 'acc_1',
          status: 'active',
          credentials: { apiKey: 'sk-ws-super-secret' },
          keyRotatedAt: '2026-05-25T00:00:00.000Z',
        }],
        async loadAccounts() {},
      },
    });
    try {
      delete process.env.WIN2CLAUDE_ALLOW_REVEAL_KEY;
      const denied = await admin.revealAccountKey('acc_1');
      assert.equal(denied.status, 403);
      assert.equal(denied.body.code, 'reveal_key_disabled');

      process.env.WIN2CLAUDE_ALLOW_REVEAL_KEY = '1';
      const allowed = await admin.revealAccountKey('acc_1');
      assert.equal(allowed.status, 200);
      assert.equal(allowed.body.apiKey_masked, '***cret');
      assert.equal(allowed.body.apiKey_last4, 'cret');
      assert.equal(allowed.body.rotatedAt, '2026-05-25T00:00:00.000Z');
      assert.equal(JSON.stringify(allowed.body).includes('sk-ws-super-secret'), false);
    } finally {
      if (previous == null) delete process.env.WIN2CLAUDE_ALLOW_REVEAL_KEY;
      else process.env.WIN2CLAUDE_ALLOW_REVEAL_KEY = previous;
    }
  });
});
