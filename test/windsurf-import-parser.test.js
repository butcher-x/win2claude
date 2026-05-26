import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { BatchImportParseError, parseBatchImportInput, parseBatchImportTextLine, parseBatchImportJsonItem } from '../src/backends/windsurf-import-parser.js';
import { parseProxyUrl } from '../src/config/proxy-store.js';

describe('Windsurf batch import parser', () => {
  it('parses plain text lines as email_password', () => {
    const result = parseBatchImportInput('alice@example.com pw1\nbob@example.com pw2', parseProxyUrl);
    assert.equal(result.mode, 'text');
    assert.equal(result.items.length, 2);
    assert.equal(result.items[0].kind, 'email_password');
    assert.equal(result.items[0].email, 'alice@example.com');
    assert.equal(result.items[0].password, 'pw1');
  });

  it('parses lines with proxy prefix', () => {
    const result = parseBatchImportInput('http://proxy:8080 alice@example.com pw1', parseProxyUrl);
    assert.equal(result.items[0].proxy.host, 'proxy');
    assert.equal(result.items[0].proxy.port, 8080);
    assert.equal(result.items[0].password, 'pw1');
  });

  it('supports separator forms email----pass and email|pass', () => {
    const text = 'a@x.com----secret\nb@x.com|hunter2\nc@x.com,pass3';
    const items = parseBatchImportInput(text, parseProxyUrl).items;
    assert.equal(items[0].password, 'secret');
    assert.equal(items[1].password, 'hunter2');
    assert.equal(items[2].password, 'pass3');
  });

  it('flags malformed lines as issues', () => {
    const item = parseBatchImportTextLine('not-an-email-line', 1, parseProxyUrl);
    assert.equal(item.kind, 'issue');
    assert.equal(item.error, 'ERR_FORMAT_INVALID');
  });

  it('parses JSON arrays of mixed kinds', () => {
    const json = JSON.stringify([
      { email: 'alice@example.com', password: 'pw1' },
      { token: 'devin-session-token$abc' },
      { api_key: 'sk-ws-xyz', label: 'team-1' },
    ]);
    const result = parseBatchImportInput(json, parseProxyUrl);
    assert.equal(result.mode, 'json');
    assert.equal(result.items[0].kind, 'email_password');
    assert.equal(result.items[1].kind, 'token');
    assert.equal(result.items[2].kind, 'api_key');
    assert.equal(result.items[2].apiKey, 'sk-ws-xyz');
  });

  it('unwraps {accounts: [...]} containers', () => {
    const json = JSON.stringify({ accounts: [{ email: 'a@x.com', password: 'pw' }] });
    const result = parseBatchImportInput(json, parseProxyUrl);
    assert.equal(result.items.length, 1);
    assert.equal(result.items[0].kind, 'email_password');
  });

  it('rejects damaged JSON with a parse error', () => {
    assert.throws(
      () => parseBatchImportInput('{not-json', parseProxyUrl),
      error => error instanceof BatchImportParseError && error.code === 'ERR_JSON_INVALID',
    );
  });

  it('flags unsupported JSON items without coordinates', () => {
    const item = parseBatchImportJsonItem({ unrelated: true }, 1, parseProxyUrl);
    assert.equal(item.kind, 'issue');
    assert.equal(item.error, 'ERR_UNSUPPORTED_IMPORT_ITEM');
  });

  it('flags invalid proxy on JSON item', () => {
    const item = parseBatchImportJsonItem({
      email: 'a@x.com',
      password: 'pw',
      proxy: { host: '', port: 0 },
    }, 1, parseProxyUrl);
    assert.equal(item.kind, 'issue');
    assert.equal(item.error, 'ERR_PROXY_FORMAT_INVALID');
  });
});
