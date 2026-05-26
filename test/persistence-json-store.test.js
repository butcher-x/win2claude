import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { JsonStore, JsonStoreError, createJsonStore } from '../src/persistence/json-store.js';

async function tempPath(filename = 'data.json') {
  const dir = await mkdtemp(join(tmpdir(), 'win2claude-jsonstore-'));
  return {
    dir,
    path: join(dir, filename),
    cleanup: () => rm(dir, { recursive: true, force: true }),
  };
}

describe('JsonStore', () => {
  it('initializes a missing file with defaultValue and private permissions', async () => {
    const tmp = await tempPath();
    try {
      const store = new JsonStore({
        path: tmp.path,
        defaultValue: { hello: 'world' },
      });
      const value = await store.load();
      assert.deepEqual(value, { hello: 'world' });

      const file = await stat(tmp.path);
      const dir = await stat(tmp.dir);
      assert.equal(file.mode & 0o777, 0o600);
      assert.equal(dir.mode & 0o777, 0o700);

      const onDisk = JSON.parse(await readFile(tmp.path, 'utf8'));
      assert.deepEqual(onDisk, { hello: 'world' });
    } finally {
      await tmp.cleanup();
    }
  });

  it('round-trips values across instances', async () => {
    const tmp = await tempPath();
    try {
      const writer = createJsonStore({ path: tmp.path, defaultValue: { items: [] } });
      await writer.set({ items: [1, 2, 3], note: 'abc' });

      const reader = createJsonStore({ path: tmp.path, defaultValue: { items: [] } });
      const value = await reader.get();
      assert.deepEqual(value, { items: [1, 2, 3], note: 'abc' });
    } finally {
      await tmp.cleanup();
    }
  });

  it('serializes concurrent writes', async () => {
    const tmp = await tempPath();
    try {
      const store = new JsonStore({ path: tmp.path, defaultValue: { counter: 0 } });
      await store.load();
      await Promise.all(
        Array.from({ length: 10 }, (_, index) =>
          store.patch(value => ({ ...value, counter: (value.counter || 0) + 1, last: index })),
        ),
      );
      const value = await store.get();
      assert.equal(value.counter, 10);
      const onDisk = JSON.parse(await readFile(tmp.path, 'utf8'));
      assert.equal(onDisk.counter, 10);
    } finally {
      await tmp.cleanup();
    }
  });

  it('returns deep clones so external mutation cannot corrupt state', async () => {
    const tmp = await tempPath();
    try {
      const store = new JsonStore({ path: tmp.path, defaultValue: { list: [] } });
      await store.set({ list: [{ id: 1 }] });

      const view = await store.get();
      view.list.push({ id: 2 });
      view.list[0].id = 999;

      const fresh = await store.get();
      assert.deepEqual(fresh, { list: [{ id: 1 }] });
    } finally {
      await tmp.cleanup();
    }
  });

  it('rejects damaged JSON without overwriting it', async () => {
    const tmp = await tempPath();
    try {
      await writeFile(tmp.path, '{not-json', { mode: 0o600 });
      const store = new JsonStore({ path: tmp.path, defaultValue: {} });
      await assert.rejects(
        () => store.load(),
        error => error instanceof JsonStoreError && error.code === 'json_store_invalid_json',
      );
      assert.equal(await readFile(tmp.path, 'utf8'), '{not-json');
    } finally {
      await tmp.cleanup();
    }
  });

  it('runs validate on load, set, and patch', async () => {
    const tmp = await tempPath();
    try {
      const validate = (value) => {
        if (!value || typeof value.count !== 'number') {
          throw new JsonStoreError('count required', 'invalid_value');
        }
        return { ...value, count: Math.max(0, value.count) };
      };
      const store = new JsonStore({ path: tmp.path, defaultValue: { count: 0 }, validate });
      await store.set({ count: -5 });
      assert.equal((await store.get()).count, 0);

      await assert.rejects(() => store.set({ wrong: true }), /count required/);
      assert.equal((await store.get()).count, 0);
    } finally {
      await tmp.cleanup();
    }
  });

  it('supports plain values via patch returning a fresh object', async () => {
    const tmp = await tempPath();
    try {
      const store = new JsonStore({ path: tmp.path, defaultValue: { value: 1 } });
      const next = await store.patch(() => ({ value: 42 }));
      assert.deepEqual(next, { value: 42 });
      assert.deepEqual(await store.get(), { value: 42 });
    } finally {
      await tmp.cleanup();
    }
  });

  it('handles ENOENT by initializing on disk before first save', async () => {
    const tmp = await tempPath('nested/data.json');
    try {
      const store = new JsonStore({
        path: tmp.path,
        defaultValue: { ready: true },
      });
      const value = await store.load();
      assert.deepEqual(value, { ready: true });
      const onDisk = JSON.parse(await readFile(tmp.path, 'utf8'));
      assert.deepEqual(onDisk, { ready: true });
    } finally {
      await tmp.cleanup();
    }
  });
});
