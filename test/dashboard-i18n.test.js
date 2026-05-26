import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

const DASHBOARD_DIR = join(process.cwd(), 'public', 'dashboard');

describe('dashboard i18n bundles', () => {
  it('keeps zh-CN and en keys in sync', async () => {
    const zh = await readJson('i18n/zh-CN.json');
    const en = await readJson('i18n/en.json');

    assert.deepEqual(Object.keys(en).sort(), Object.keys(zh).sort());
    for (const [key, value] of Object.entries(en)) {
      assert.equal(typeof value, 'string', key);
      assert.notEqual(value.trim(), '', key);
      assert.equal(typeof zh[key], 'string', key);
      assert.notEqual(zh[key].trim(), '', key);
    }
  });

  it('translates flat bundle keys at runtime', async () => {
    const previousFetch = globalThis.fetch;
    const previousLocalStorage = globalThis.localStorage;
    globalThis.localStorage = storageMock({ dashboard_locale: 'zh-CN' });
    globalThis.fetch = async (url) => {
      const locale = String(url).includes('/en.json') ? 'en' : 'zh-CN';
      return new Response(JSON.stringify(await readJson(`i18n/${locale}.json`)), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };
    try {
      const i18n = await import(`../public/dashboard/i18n.js?test=${Date.now()}`);
      await i18n.initI18n();
      assert.equal(i18n.t('nav.login'), '登录');
      assert.equal(i18n.t('page.login'), '登录、批量导入和 OAuth 导入。');
      await i18n.setLocale('en');
      assert.equal(i18n.t('nav.login'), 'Login');
    } finally {
      globalThis.fetch = previousFetch;
      globalThis.localStorage = previousLocalStorage;
    }
  });
});

async function readJson(path) {
  return JSON.parse(await readFile(join(DASHBOARD_DIR, path), 'utf8'));
}

function storageMock(initial = {}) {
  const values = { ...initial };
  return {
    getItem(key) { return values[key] ?? null; },
    setItem(key, value) { values[key] = String(value); },
    removeItem(key) { delete values[key]; },
  };
}
