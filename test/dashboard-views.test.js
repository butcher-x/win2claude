import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createProxyServer } from '../src/server.js';

async function withServer(fn) {
  const server = createProxyServer({ backend: makeBackend() });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    return await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}

function makeBackend() {
  return {
    name: 'dashboard-views-test',
    health: () => ({ backend: 'dashboard-views-test', mode: 'test' }),
    async listModels() {
      return { kind: 'json', status: 200, body: { object: 'list', data: [] } };
    },
  };
}

describe('dashboard SPA static views', () => {
  it('serves the SPA shell and all allowlisted dashboard modules', async () => {
    await withServer(async (base) => {
      const index = await fetch(`${base}/dashboard`);
      assert.equal(index.status, 200);
      assert.match(index.headers.get('content-type'), /text\/html/);
      const html = await index.text();
      assert.match(html, /\/dashboard\/main\.js/);
      assert.match(html, /\/dashboard\/styles\.css/);

      const assets = [
        ['/dashboard/styles.css', /text\/css/],
        ['/dashboard/api.js', /text\/javascript/],
        ['/dashboard/i18n.js', /text\/javascript/],
        ['/dashboard/shell.js', /text\/javascript/],
        ['/dashboard/main.js', /text\/javascript/],
        ['/dashboard/views/_shared.js', /text\/javascript/],
        ['/dashboard/views/overview.js', /text\/javascript/],
        ['/dashboard/views/stats.js', /text\/javascript/],
        ['/dashboard/views/login.js', /text\/javascript/],
        ['/dashboard/views/accounts.js', /text\/javascript/],
        ['/dashboard/views/anomaly.js', /text\/javascript/],
        ['/dashboard/views/model-access.js', /text\/javascript/],
        ['/dashboard/views/proxy.js', /text\/javascript/],
        ['/dashboard/views/logs.js', /text\/javascript/],
        ['/dashboard/views/experimental.js', /text\/javascript/],
        ['/dashboard/views/credits.js', /text\/javascript/],
        ['/dashboard/i18n/zh-CN.json', /application\/json/],
        ['/dashboard/i18n/en.json', /application\/json/],
        ['/dashboard/data/contributors.json', /application\/json/],
      ];

      for (const [path, contentType] of assets) {
        const res = await fetch(`${base}${path}`);
        assert.equal(res.status, 200, path);
        assert.match(res.headers.get('content-type'), contentType, path);
        assert.notEqual(await res.text(), '', path);
      }
    });
  });

  it('does not serve unknown or traversal dashboard assets', async () => {
    await withServer(async (base) => {
      const unknown = await fetch(`${base}/dashboard/views/missing.js`);
      assert.equal(unknown.status, 404);

      const traversal = await fetch(`${base}/dashboard/i18n/%2e%2e/en.json`);
      assert.equal(traversal.status, 404);
    });
  });
});
