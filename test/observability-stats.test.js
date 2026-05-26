import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createStatsRecorder } from '../src/observability/stats.js';
import { createJsonStore } from '../src/persistence/json-store.js';

function fakeClock(start = '2026-05-25T00:00:00Z') {
  const state = { value: new Date(start).getTime() };
  return {
    advance(ms) { state.value += ms; },
    set(date) { state.value = new Date(date).getTime(); },
    now: () => new Date(state.value),
  };
}

describe('observability stats recorder', () => {
  it('counts total/success/error and per-model latency percentiles', () => {
    const clock = fakeClock();
    const stats = createStatsRecorder({ clock: clock.now });
    stats.record({ model: 'opus', accountId: 'acc-1', ok: true, durationMs: 100 });
    stats.record({ model: 'opus', accountId: 'acc-1', ok: true, durationMs: 200 });
    stats.record({ model: 'opus', accountId: 'acc-1', ok: false, durationMs: 50 });
    const snap = stats.getSnapshot();
    assert.equal(snap.totalRequests, 3);
    assert.equal(snap.successCount, 2);
    assert.equal(snap.errorCount, 1);
    assert.equal(snap.successRate, Number(((2 / 3) * 100).toFixed(2)));
    const opus = snap.modelCounts.opus;
    assert.equal(opus.requests, 3);
    assert.equal(opus.success, 2);
    assert.equal(opus.errors, 1);
    assert.equal(opus.avgMs > 0, true);
    assert.equal(opus.p50Ms > 0, true);
    assert.equal(snap.accountCounts['acc-1'].requests, 3);
  });

  it('aggregates hourly buckets keyed by UTC hour', () => {
    const clock = fakeClock('2026-05-25T01:30:00Z');
    const stats = createStatsRecorder({ clock: clock.now });
    stats.record({ model: 'm', ok: true, durationMs: 10 });
    clock.advance(20 * 60 * 1000); // still 01:xx UTC
    stats.record({ model: 'm', ok: false, durationMs: 10 });
    clock.set('2026-05-25T02:05:00Z');
    stats.record({ model: 'm', ok: true, durationMs: 10 });
    const snap = stats.getSnapshot();
    assert.equal(snap.hourlyBuckets.length, 2);
    assert.equal(snap.hourlyBuckets[0].hour, '2026-05-25T01:00:00.000Z');
    assert.equal(snap.hourlyBuckets[0].requests, 2);
    assert.equal(snap.hourlyBuckets[0].errors, 1);
    assert.equal(snap.hourlyBuckets[1].hour, '2026-05-25T02:00:00.000Z');
  });

  it('records cascade_breakdown token totals when present', () => {
    const stats = createStatsRecorder();
    stats.record({
      model: 'm',
      ok: true,
      durationMs: 10,
      usage: {
        cascade_breakdown: {
          fresh_input_tokens: 100,
          cache_read_tokens: 50,
          cache_write_tokens: 20,
          output_tokens: 80,
        },
      },
    });
    const snap = stats.getSnapshot();
    assert.equal(snap.tokenTotals.fresh_input, 100);
    assert.equal(snap.tokenTotals.cache_read, 50);
    assert.equal(snap.tokenTotals.cache_write, 20);
    assert.equal(snap.tokenTotals.output, 80);
    assert.equal(snap.tokenTotals.total, 250);
    assert.equal(snap.tokenTotals.requests_with_usage, 1);
  });

  it('falls back to OpenAI/Anthropic usage fields when cascade_breakdown missing', () => {
    const stats = createStatsRecorder();
    stats.record({
      model: 'm',
      ok: true,
      durationMs: 10,
      usage: {
        prompt_tokens: 200,
        prompt_tokens_details: { cached_tokens: 60 },
        cache_creation_input_tokens: 30,
        completion_tokens: 70,
      },
    });
    const snap = stats.getSnapshot();
    assert.equal(snap.tokenTotals.fresh_input, 140);
    assert.equal(snap.tokenTotals.cache_read, 60);
    assert.equal(snap.tokenTotals.cache_write, 30);
    assert.equal(snap.tokenTotals.output, 70);
  });

  it('reset clears counters but keeps the recorder usable', () => {
    const stats = createStatsRecorder();
    stats.record({ model: 'm', ok: true, durationMs: 1 });
    stats.recordPolicyBlocked();
    stats.recordRateLimited();
    stats.reset();
    const snap = stats.getSnapshot();
    assert.equal(snap.totalRequests, 0);
    assert.equal(snap.policyBlockedCount, 0);
    assert.equal(snap.rateLimitedCount, 0);
    stats.record({ model: 'm', ok: true, durationMs: 1 });
    assert.equal(stats.getSnapshot().totalRequests, 1);
  });

  it('persists snapshot through a JsonStore on flush', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'win2claude-stats-'));
    try {
      const store = createJsonStore({ path: join(dir, 'stats.json'), defaultValue: {} });
      const stats = createStatsRecorder({ store, saveDebounceMs: 5 });
      await stats.ready();
      stats.record({ model: 'm', ok: true, durationMs: 10 });
      await stats.flush();
      const reloaded = createStatsRecorder({ store: createJsonStore({ path: join(dir, 'stats.json'), defaultValue: {} }) });
      await reloaded.ready();
      assert.equal(reloaded.getSnapshot().totalRequests, 1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
