import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  ACCOUNT_STATUS,
  WindsurfAccountScheduler,
  accountCounts,
  isDroughtMode,
  isModelAllowedForAccount,
  isSelectableAccount,
  quotaScore,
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

  it('reserves RPM and inflight when an account is acquired', () => {
    const scheduler = new WindsurfAccountScheduler({ clock: () => NOW, tierRpm: { unknown: 1 } });
    const account = { id: 'a', status: 'active', tier: 'unknown' };

    const reservationId = scheduler.reserveAccount(account, NOW);

    assert.equal(account._inflight, 1);
    assert.equal(account._rpmHistory.length, 1);
    assert.equal(isSelectableAccount(account, NOW, { tierRpm: scheduler.tierRpm }), false);
    assert.equal(scheduler.refundReservation(account, reservationId, NOW), true);
    assert.equal(account._rpmHistory.length, 0);
    scheduler.releaseAccount(account);
    assert.equal(account._inflight, 0);
  });

  it('keeps active account counts separate from temporary RPM eligibility', () => {
    const scheduler = new WindsurfAccountScheduler({ clock: () => NOW, tierRpm: { unknown: 1 } });
    const account = { id: 'a', status: 'active', tier: 'unknown' };

    scheduler.reserveAccount(account, NOW);

    assert.deepEqual(accountCounts([account], NOW, {
      detailed: true,
      tierRpm: scheduler.tierRpm,
      rpmWindowMs: scheduler.rpmWindowMs,
    }), {
      total: 1,
      active: 1,
      error: 0,
      eligible: 0,
      model_limited: 0,
    });
  });

  it('balances inflight accounts before LRU', () => {
    const scheduler = new WindsurfAccountScheduler({ clock: () => NOW });
    const busy = { id: 'busy', status: 'active', lastUsedAt: '2026-05-19T00:00:00Z', _inflight: 2 };
    const idle = { id: 'idle', status: 'active', lastUsedAt: '2026-05-20T00:00:00Z', _inflight: 0 };

    assert.equal(scheduler.selectAccount([busy, idle]).id, 'idle');
  });

  it('cleans stale inflight reservations without touching fresh ones', () => {
    const scheduler = new WindsurfAccountScheduler({ clock: () => NOW, staleInflightMs: 1_000 });
    const old = { id: 'old', _inflight: 2, _inflightAt: NOW.getTime() - 5_000 };
    const fresh = { id: 'fresh', _inflight: 1, _inflightAt: NOW.getTime() };

    assert.equal(scheduler.cleanupStaleInflight([old, fresh], NOW), 1);
    assert.equal(old._inflight, 0);
    assert.equal(fresh._inflight, 1);
  });

  it('filters by model capability, blocklist, and model cooldown', () => {
    const account = {
      id: 'a',
      status: 'active',
      capabilities: { models: ['claude-opus-4-6'] },
      blockedModels: ['claude-opus-4-6-thinking'],
      modelCooldowns: { 'claude-opus-4-6': '2026-05-20T00:01:00Z' },
    };

    assert.equal(isModelAllowedForAccount(account, 'claude-opus-4-6'), true);
    assert.equal(isModelAllowedForAccount(account, 'claude-sonnet-4-6'), false);
    assert.equal(isModelAllowedForAccount(account, 'claude-opus-4-6-thinking'), false);
    assert.equal(isSelectableAccount(account, NOW, { modelUid: 'claude-opus-4-6' }), false);
    assert.equal(isSelectableAccount(account, NOW, { modelUid: 'claude-sonnet-4-6' }), false);
  });

  it('records model rate limits without account-wide cooldown', () => {
    const scheduler = new WindsurfAccountScheduler({ clock: () => NOW });
    const updated = scheduler.recordRateLimit({ id: 'a', status: 'active' }, '5', NOW, null, { modelUid: 'claude-opus-4-6' });

    assert.equal(updated.status, 'active');
    assert.equal(updated.cooldownUntil || null, null);
    assert.equal(updated.modelCooldowns['claude-opus-4-6'], '2026-05-20T00:00:05.000Z');
  });

  it('scores quota and enters drought only when all known eligible accounts are low', () => {
    assert.equal(quotaScore({ credits: { dailyPercent: 20, weeklyPercent: 8 } }), 8);
    assert.equal(quotaScore({}), 100);
    assert.equal(isDroughtMode([{ id: 'a', status: 'active' }], { now: NOW }), false);
    assert.equal(isDroughtMode([
      { id: 'a', status: 'active', credits: { weeklyPercent: 4 } },
      { id: 'b', status: 'active', credits: { dailyPercent: 3, weeklyPercent: 4 } },
    ], { now: NOW, threshold: 5 }), true);
    assert.equal(isDroughtMode([
      { id: 'a', status: 'active', credits: { weeklyPercent: 4 } },
      { id: 'b', status: 'active', credits: { weeklyPercent: 6 } },
    ], { now: NOW, threshold: 5 }), false);
  });
});
