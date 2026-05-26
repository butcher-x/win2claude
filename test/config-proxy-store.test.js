import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ProxyConfigError, ProxyStore, isPrivateHost, maskProxy, parseProxyUrl } from '../src/config/proxy-store.js';

async function tempPath() {
  const dir = await mkdtemp(join(tmpdir(), 'win2claude-proxy-'));
  return { dir, path: join(dir, 'proxy.json'), cleanup: () => rm(dir, { recursive: true, force: true }) };
}

describe('ProxyStore', () => {
  it('persists global and per-account proxies and returns effective proxy', async () => {
    const tmp = await tempPath();
    try {
      const store = new ProxyStore({ path: tmp.path, allowPrivateHosts: true });
      await store.setGlobal({ type: 'http', host: 'proxy.example', port: 8080, password: 'secret' });
      await store.setAccount('acc-1', { type: 'socks5', host: '192.168.1.1', port: 1080, username: 'u', password: 'p' });
      assert.equal((await store.getEffectiveProxy('acc-1')).host, '192.168.1.1');
      assert.equal((await store.getEffectiveProxy('acc-2')).host, 'proxy.example');
    } finally {
      await tmp.cleanup();
    }
  });

  it('keeps password when caller omits it on update (mergePassword)', async () => {
    const tmp = await tempPath();
    try {
      const store = new ProxyStore({ path: tmp.path, allowPrivateHosts: true });
      await store.setGlobal({ type: 'http', host: 'proxy.example', port: 8080, password: 'keep-me' });
      await store.setGlobal({ type: 'http', host: 'proxy.example', port: 8081 });
      const raw = await store.getRaw();
      assert.equal(raw.global.password, 'keep-me');
      assert.equal(raw.global.port, 8081);
    } finally {
      await tmp.cleanup();
    }
  });

  it('clears password when caller passes empty string explicitly', async () => {
    const tmp = await tempPath();
    try {
      const store = new ProxyStore({ path: tmp.path, allowPrivateHosts: true });
      await store.setGlobal({ type: 'http', host: 'proxy.example', port: 8080, password: 'old' });
      await store.setGlobal({ type: 'http', host: 'proxy.example', port: 8080, password: '' });
      const raw = await store.getRaw();
      assert.equal(raw.global.password, '');
    } finally {
      await tmp.cleanup();
    }
  });

  it('rejects private hosts unless allowPrivateHosts is true', async () => {
    const tmp = await tempPath();
    try {
      const store = new ProxyStore({ path: tmp.path });
      await assert.rejects(
        () => store.setGlobal({ type: 'http', host: '127.0.0.1', port: 8080 }),
        error => error instanceof ProxyConfigError && error.code === 'proxy_private_host',
      );
      // Public host accepted
      await store.setGlobal({ type: 'http', host: 'public.example.com', port: 8080 });
      assert.equal((await store.getRaw()).global.host, 'public.example.com');
    } finally {
      await tmp.cleanup();
    }
  });

  it('removes proxy entries by scope', async () => {
    const tmp = await tempPath();
    try {
      const store = new ProxyStore({ path: tmp.path, allowPrivateHosts: true });
      await store.setGlobal({ type: 'http', host: 'proxy.example', port: 8080 });
      await store.setAccount('acc-1', { type: 'http', host: '10.0.0.1', port: 1080 });
      await store.remove('account', 'acc-1');
      await store.remove('global');
      const raw = await store.getRaw();
      assert.equal(raw.global, null);
      assert.deepEqual(raw.perAccount, {});
    } finally {
      await tmp.cleanup();
    }
  });

  it('masks passwords in the public view', async () => {
    const tmp = await tempPath();
    try {
      const store = new ProxyStore({ path: tmp.path, allowPrivateHosts: true });
      await store.setGlobal({ type: 'http', host: 'proxy.example', port: 8080, username: 'u', password: 'super' });
      const masked = await store.getMasked();
      const encoded = JSON.stringify(masked);
      assert.equal(encoded.includes('super'), false);
      assert.equal(masked.global.hasPassword, true);
      assert.equal(masked.global.username, 'u');
    } finally {
      await tmp.cleanup();
    }
  });

  it('parses URL form and space-separated form via parseProxyUrl', () => {
    assert.deepEqual(parseProxyUrl('http://user:pass@proxy.example:8080'), {
      type: 'http', host: 'proxy.example', port: 8080, username: 'user', password: 'pass',
    });
    assert.deepEqual(parseProxyUrl('socks5://1.2.3.4:1080'), {
      type: 'socks5', host: '1.2.3.4', port: 1080, username: '', password: '',
    });
    assert.deepEqual(parseProxyUrl('http 1.2.3.4 8080'), {
      type: 'http', host: '1.2.3.4', port: 8080, username: '', password: '',
    });
    assert.deepEqual(parseProxyUrl('socks5 host:1080'), {
      type: 'socks5', host: 'host', port: 1080, username: '', password: '',
    });
    assert.equal(parseProxyUrl('garbage'), null);
    assert.equal(parseProxyUrl(''), null);
  });

  it('isPrivateHost flags loopback, RFC1918, and link-local addresses', () => {
    assert.equal(isPrivateHost('127.0.0.1'), true);
    assert.equal(isPrivateHost('localhost'), true);
    assert.equal(isPrivateHost('10.0.0.1'), true);
    assert.equal(isPrivateHost('172.20.5.1'), true);
    assert.equal(isPrivateHost('192.168.0.5'), true);
    assert.equal(isPrivateHost('169.254.169.254'), true);
    assert.equal(isPrivateHost('::1'), true);
    assert.equal(isPrivateHost('fe80::1'), true);
    assert.equal(isPrivateHost('1.1.1.1'), false);
    assert.equal(isPrivateHost('8.8.8.8'), false);
  });

  it('maskProxy returns null for null input', () => {
    assert.equal(maskProxy(null), null);
  });
});
