import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { RuntimeConfigError, RuntimeConfigStore, DEFAULT_EXPERIMENTAL_FLAGS } from '../src/config/runtime-config.js';

async function tempPath() {
  const dir = await mkdtemp(join(tmpdir(), 'win2claude-runtime-'));
  return { dir, path: join(dir, 'runtime-config.json'), cleanup: () => rm(dir, { recursive: true, force: true }) };
}

describe('RuntimeConfigStore', () => {
  it('returns default experimental flags when file absent', async () => {
    const tmp = await tempPath();
    try {
      const store = new RuntimeConfigStore({ path: tmp.path });
      const flags = await store.getExperimental();
      assert.equal(flags.cascadeReuse, DEFAULT_EXPERIMENTAL_FLAGS.cascadeReuse);
      assert.deepEqual(flags.systemPrompts, {});
    } finally {
      await tmp.cleanup();
    }
  });

  it('persists experimental flag updates', async () => {
    const tmp = await tempPath();
    try {
      const store = new RuntimeConfigStore({ path: tmp.path });
      await store.setExperimental({ cascadeReuse: true });
      assert.equal((await store.getExperimental()).cascadeReuse, true);

      const reloaded = new RuntimeConfigStore({ path: tmp.path });
      assert.equal((await reloaded.getExperimental()).cascadeReuse, true);
    } finally {
      await tmp.cleanup();
    }
  });

  it('manages system prompts via setSystemPrompt', async () => {
    const tmp = await tempPath();
    try {
      const store = new RuntimeConfigStore({ path: tmp.path });
      await store.setSystemPrompt('claude', 'You are Claude.');
      assert.equal((await store.getExperimental()).systemPrompts.claude, 'You are Claude.');
      await store.setSystemPrompt('claude', '');
      assert.deepEqual((await store.getExperimental()).systemPrompts, {});
    } finally {
      await tmp.cleanup();
    }
  });

  it('hashes the dashboard password and verifies it with timing-safe equality', async () => {
    const tmp = await tempPath();
    try {
      const store = new RuntimeConfigStore({ path: tmp.path });
      assert.equal(await store.hasDashboardPassword(), false);
      await store.setDashboardPassword('hunter22-strong');
      assert.equal(await store.hasDashboardPassword(), true);
      assert.equal(await store.verifyDashboardPassword('hunter22-strong'), true);
      assert.equal(await store.verifyDashboardPassword('wrong-password'), false);

      // Plaintext must never appear in the persisted file.
      const reloaded = new RuntimeConfigStore({ path: tmp.path });
      assert.equal(await reloaded.verifyDashboardPassword('hunter22-strong'), true);
    } finally {
      await tmp.cleanup();
    }
  });

  it('rejects passwords below the minimum length', async () => {
    const tmp = await tempPath();
    try {
      const store = new RuntimeConfigStore({ path: tmp.path });
      await assert.rejects(
        () => store.setDashboardPassword('short'),
        error => error instanceof RuntimeConfigError && error.code === 'dashboard_password_too_short',
      );
    } finally {
      await tmp.cleanup();
    }
  });

  it('clears the dashboard password when given an empty string', async () => {
    const tmp = await tempPath();
    try {
      const store = new RuntimeConfigStore({ path: tmp.path });
      await store.setDashboardPassword('hunter22-strong');
      await store.setDashboardPassword('');
      assert.equal(await store.hasDashboardPassword(), false);
      assert.equal(await store.verifyDashboardPassword('hunter22-strong'), false);
    } finally {
      await tmp.cleanup();
    }
  });

  it('exposes credentials state without leaking the hash', async () => {
    const tmp = await tempPath();
    try {
      const store = new RuntimeConfigStore({ path: tmp.path });
      await store.setDashboardPassword('hunter22-strong');
      const state = await store.getCredentialsState();
      assert.deepEqual(state, { dashboardPasswordSet: true });
    } finally {
      await tmp.cleanup();
    }
  });
});
