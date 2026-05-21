import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  ACCOUNT_STATUS,
  WindsurfAccountScheduler,
  accountCounts,
  isSelectableAccount,
  retryAfterToMs,
} from '../src/backends/windsurf-account-scheduler.js';

const NOW = new Date('2026-05-20T00:00:00Z');

describe('Windsurf account scheduler', () => {
  it('selects active accounts in least-recently-used order', () => {
    const scheduler = new WindsurfAccountScheduler({ clock: () => NOW });
    const accounts = [
      { id: 'a', status: 'active', lastUsedAt: '2026-05-20T00:00:10Z' },
      { id: 'b', status: 'active', lastUsedAt: '2026-05-19T00:00:00Z' },
      { id: 'c', status: 'active', lastUsedAt: null },
    ];

    assert.equal(scheduler.selectAccount(accounts).id, 'c');
    accounts[2].lastUsedAt = NOW.toISOString();
    assert.equal(scheduler.selectAccount(accounts).id, 'b');
  });

  it('does not select auth_error, disabled, or error accounts', () => {
    const scheduler = new WindsurfAccountScheduler({ clock: () => NOW });
    const accounts = [
      { id: 'a', status: ACCOUNT_STATUS.AUTH_ERROR },
      { id: 'b', status: ACCOUNT_STATUS.DISABLED },
      { id: 'c', status: ACCOUNT_STATUS.ERROR },
    ];

    assert.equal(scheduler.selectAccount(accounts), null);
    assert.deepEqual(accountCounts(accounts, NOW), { total: 3, active: 0, error: 3 });
  });

  it('skips cooldown accounts until cooldownUntil has passed', () => {
    const future = { id: 'future', status: 'cooldown', cooldownUntil: '2026-05-20T00:01:00Z' };
    const past = { id: 'past', status: 'cooldown', cooldownUntil: '2026-05-19T23:59:00Z' };

    assert.equal(isSelectableAccount(future, NOW), false);
    assert.equal(isSelectableAccount(past, NOW), true);
  });

  it('records rate limits as cooldowns with retry-after support', () => {
    const scheduler = new WindsurfAccountScheduler({ clock: () => NOW });
    const updated = scheduler.recordRateLimit({ id: 'a', status: 'active' }, '5', NOW);

    assert.equal(updated.status, 'cooldown');
    assert.equal(updated.cooldownUntil, '2026-05-20T00:00:05.000Z');
    assert.equal(updated.lastError.type, 'rate_limited');
    assert.equal(retryAfterToMs('Wed, 20 May 2026 00:00:10 GMT', NOW), 10_000);
  });

  it('preserves the upstream rate-limit message on cooldown state', () => {
    const scheduler = new WindsurfAccountScheduler({ clock: () => NOW });
    const error = Object.assign(new Error('daily quota exhausted'), {
      status: 429,
      code: 'failed_precondition',
    });
    const updated = scheduler.recordRateLimit({ id: 'a', status: 'active' }, null, NOW, error);

    assert.equal(updated.status, 'cooldown');
    assert.equal(updated.lastError.type, 'rate_limited');
    assert.equal(updated.lastError.message, 'daily quota exhausted');
    assert.equal(updated.lastError.status, 429);
    assert.equal(updated.lastError.code, 'failed_precondition');
  });

  it('records auth failures as terminal auth_error state', () => {
    const scheduler = new WindsurfAccountScheduler({ clock: () => NOW });
    const updated = scheduler.recordAuthFailure({ id: 'a', status: 'active' }, new Error('expired'), NOW);

    assert.equal(updated.status, 'auth_error');
    assert.equal(updated.lastError.type, 'auth_error');
    assert.equal(updated.lastError.message, 'expired');
  });

  it('records transient failures without permanently isolating the account', () => {
    const scheduler = new WindsurfAccountScheduler({ clock: () => NOW });
    const updated = scheduler.recordTransientFailure({ id: 'a', status: 'active' }, new Error('network'), NOW);

    assert.equal(updated.status, 'active');
    assert.equal(updated.lastError.type, 'transient');
    assert.equal(isSelectableAccount(updated, NOW), true);
  });

  it('does not always pick the same account after success updates', () => {
    const scheduler = new WindsurfAccountScheduler({ clock: () => NOW });
    const accounts = [
      { id: 'a', status: 'active', lastUsedAt: null },
      { id: 'b', status: 'active', lastUsedAt: null },
    ];

    const first = scheduler.selectAccount(accounts);
    Object.assign(first, scheduler.recordSuccess(first, NOW));
    const second = scheduler.selectAccount(accounts);
    assert.notEqual(second.id, first.id);
  });
});
