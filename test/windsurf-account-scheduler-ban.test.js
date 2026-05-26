import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  ACCOUNT_STATUS,
  BAN_SIGNAL_THRESHOLD,
  BAN_SIGNAL_WINDOW_MS,
  INTERNAL_ERROR_THRESHOLD,
  INTERNAL_QUARANTINE_MS,
  WindsurfAccountScheduler,
  isSelectableAccount,
} from '../src/backends/windsurf-account-scheduler.js';

const T0 = new Date('2026-05-25T00:00:00Z');

function activeAccount(extra = {}) {
  return {
    id: 'acc-1',
    status: 'active',
    tier: 'Pro',
    credentials: { jwt: 'jwt' },
    ...extra,
  };
}

describe('Windsurf scheduler ban signal + quarantine', () => {
  it('flips status to banned after threshold ban-signal hits within the window', () => {
    const scheduler = new WindsurfAccountScheduler();
    let account = activeAccount();
    for (let i = 0; i < BAN_SIGNAL_THRESHOLD; i += 1) {
      account = scheduler.recordBanSignal(account, new Error('banned'), new Date(T0.getTime() + i * 1000));
    }
    assert.equal(account.status, ACCOUNT_STATUS.BANNED);
    assert.equal(account._banSignalCount, 0);
  });

  it('resets the ban window when more than the window has passed', () => {
    const scheduler = new WindsurfAccountScheduler();
    let account = activeAccount();
    account = scheduler.recordBanSignal(account, new Error('banned'), T0);
    account = scheduler.recordBanSignal(
      account,
      new Error('banned'),
      new Date(T0.getTime() + BAN_SIGNAL_WINDOW_MS + 1000),
    );
    assert.equal(account.status, ACCOUNT_STATUS.ACTIVE);
    assert.equal(account._banSignalCount, 1);
  });

  it('quarantines the account after consecutive internal errors', () => {
    const scheduler = new WindsurfAccountScheduler();
    let account = activeAccount();
    for (let i = 0; i < INTERNAL_ERROR_THRESHOLD; i += 1) {
      account = scheduler.recordInternalError(account, new Error('boom'), new Date(T0.getTime() + i * 1000));
    }
    assert.equal(account.status, ACCOUNT_STATUS.COOLDOWN);
    const until = new Date(account.modelCooldowns.__all__).getTime();
    assert.ok(until >= T0.getTime() + INTERNAL_QUARANTINE_MS - 5000);
  });

  it('isSelectableAccount excludes banned and quarantined accounts', () => {
    const banned = activeAccount({ status: 'banned' });
    assert.equal(isSelectableAccount(banned, T0), false);

    const quarantined = activeAccount({
      modelCooldowns: { __all__: new Date(T0.getTime() + 60_000).toISOString() },
    });
    assert.equal(isSelectableAccount(quarantined, T0), false);

    // Still active for an account whose quarantine has expired.
    const expired = activeAccount({
      modelCooldowns: { __all__: new Date(T0.getTime() - 60_000).toISOString() },
    });
    assert.equal(isSelectableAccount(expired, T0), true);
  });
});
