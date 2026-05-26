import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ModelAccessError, ModelAccessStore, decideAllowed } from '../src/config/model-access.js';

async function tempPath() {
  const dir = await mkdtemp(join(tmpdir(), 'win2claude-modelaccess-'));
  return { dir, path: join(dir, 'model-access.json'), cleanup: () => rm(dir, { recursive: true, force: true }) };
}

describe('ModelAccessStore', () => {
  it('defaults to all-mode (everything allowed)', async () => {
    const tmp = await tempPath();
    try {
      const store = new ModelAccessStore({ path: tmp.path });
      const config = await store.getConfig();
      assert.equal(config.mode, 'all');
      assert.deepEqual(config.list, []);
      assert.deepEqual(await store.isModelAllowed('any-model'), { allowed: true });
    } finally {
      await tmp.cleanup();
    }
  });

  it('allowlist mode allows only listed models', async () => {
    const tmp = await tempPath();
    try {
      const store = new ModelAccessStore({ path: tmp.path });
      await store.setConfig({ mode: 'allowlist', list: ['claude-opus-4-6'] });
      assert.equal((await store.isModelAllowed('claude-opus-4-6')).allowed, true);
      const denied = await store.isModelAllowed('gpt-5');
      assert.equal(denied.allowed, false);
      assert.equal(denied.code, 'model_not_in_allowlist');
    } finally {
      await tmp.cleanup();
    }
  });

  it('blocklist mode blocks listed models', async () => {
    const tmp = await tempPath();
    try {
      const store = new ModelAccessStore({ path: tmp.path });
      await store.setConfig({ mode: 'blocklist', list: ['gpt-5-xhigh'] });
      const denied = await store.isModelAllowed('gpt-5-xhigh');
      assert.equal(denied.allowed, false);
      assert.equal(denied.code, 'model_on_blocklist');
      assert.equal((await store.isModelAllowed('claude-opus-4-6')).allowed, true);
    } finally {
      await tmp.cleanup();
    }
  });

  it('inherits -thinking sibling for allowlist and blocklist', async () => {
    const tmp = await tempPath();
    try {
      const store = new ModelAccessStore({ path: tmp.path });
      await store.setConfig({ mode: 'allowlist', list: ['claude-opus-4-6'] });
      // Base on allowlist → -thinking variant inherits
      assert.equal((await store.isModelAllowed('claude-opus-4-6-thinking')).allowed, true);
      // Now flip to blocklist
      await store.setConfig({ mode: 'blocklist', list: ['claude-opus-4-6'] });
      assert.equal((await store.isModelAllowed('claude-opus-4-6-thinking')).allowed, false);
    } finally {
      await tmp.cleanup();
    }
  });

  it('addModel and removeModel persist deduplicated entries', async () => {
    const tmp = await tempPath();
    try {
      const store = new ModelAccessStore({ path: tmp.path });
      await store.setConfig({ mode: 'allowlist', list: [] });
      await store.addModel('m1');
      await store.addModel('m1');
      await store.addModel('m2');
      assert.deepEqual((await store.getConfig()).list, ['m1', 'm2']);
      await store.removeModel('m1');
      assert.deepEqual((await store.getConfig()).list, ['m2']);
    } finally {
      await tmp.cleanup();
    }
  });

  it('rejects invalid mode', async () => {
    const tmp = await tempPath();
    try {
      const store = new ModelAccessStore({ path: tmp.path });
      await assert.rejects(
        () => store.setConfig({ mode: 'whatever' }),
        error => error instanceof ModelAccessError && error.code === 'model_access_mode_invalid',
      );
    } finally {
      await tmp.cleanup();
    }
  });

  it('decideAllowed is a pure function for hot-path usage', () => {
    assert.deepEqual(decideAllowed({ mode: 'all', list: [] }, 'gpt-5'), { allowed: true });
    assert.equal(decideAllowed({ mode: 'allowlist', list: ['gpt-5'] }, 'gpt-5').allowed, true);
    assert.equal(decideAllowed({ mode: 'blocklist', list: ['gpt-5'] }, 'gpt-5').allowed, false);
  });

  it('isModelAllowedSync works once the store is loaded', async () => {
    const tmp = await tempPath();
    try {
      const store = new ModelAccessStore({ path: tmp.path });
      await store.setConfig({ mode: 'blocklist', list: ['gpt-5'] });
      await store.ensureLoaded();
      assert.equal(store.isModelAllowedSync('claude-opus-4-6').allowed, true);
      assert.equal(store.isModelAllowedSync('gpt-5').allowed, false);
    } finally {
      await tmp.cleanup();
    }
  });
});
