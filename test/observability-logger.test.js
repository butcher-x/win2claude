import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createLogger } from '../src/observability/logger.js';

describe('observability logger', () => {
  it('records entries into the ring buffer with level and message', () => {
    const logger = createLogger({ maxBuffer: 10 });
    logger.info('hello');
    logger.warn('careful', { requestId: 'req_1' });
    const entries = logger.getEntries();
    assert.equal(entries.length, 2);
    assert.equal(entries[0].level, 'info');
    assert.equal(entries[0].msg, 'hello');
    assert.equal(entries[1].level, 'warn');
    assert.equal(entries[1].ctx.requestId, 'req_1');
  });

  it('filters by level and since', async () => {
    const logger = createLogger();
    logger.debug('d');
    logger.info('i');
    const cutoff = logger.getEntries().at(-1).ts;
    await new Promise(resolve => setTimeout(resolve, 5));
    logger.error('e');
    const errors = logger.getEntries({ level: 'error' });
    assert.equal(errors.length, 1);
    assert.equal(errors[0].msg, 'e');
    const after = logger.getEntries({ since: cutoff });
    assert.equal(after.length, 1);
    assert.equal(after[0].level, 'error');
  });

  it('honours minLevel by dropping below-threshold entries', () => {
    const logger = createLogger({ minLevel: 'warn' });
    logger.debug('skip');
    logger.info('skip');
    logger.warn('keep');
    logger.error('keep');
    assert.equal(logger.getEntries().length, 2);
  });

  it('respects maxBuffer by evicting oldest entries', () => {
    const logger = createLogger({ maxBuffer: 3 });
    logger.info('a');
    logger.info('b');
    logger.info('c');
    logger.info('d');
    const entries = logger.getEntries();
    assert.equal(entries.length, 3);
    assert.deepEqual(entries.map(e => e.msg), ['b', 'c', 'd']);
  });

  it('subscribe receives entries and unsubscribe stops them', () => {
    const logger = createLogger();
    const seen = [];
    const unsubscribe = logger.subscribe(entry => seen.push(entry));
    logger.info('one');
    logger.info('two');
    unsubscribe();
    logger.info('three');
    assert.equal(seen.length, 2);
    assert.equal(seen[1].msg, 'two');
  });

  it('withCtx merges base ctx with per-call ctx', () => {
    const logger = createLogger();
    const child = logger.withCtx({ requestId: 'r1', accountId: 'a1' });
    child.info('hello', { modelUid: 'opus' });
    const [entry] = logger.getEntries();
    assert.equal(entry.ctx.requestId, 'r1');
    assert.equal(entry.ctx.accountId, 'a1');
    assert.equal(entry.ctx.modelUid, 'opus');
  });

  it('returned entries are cloned so external mutation does not affect buffer', () => {
    const logger = createLogger();
    logger.info('x', { id: 1 });
    const entries = logger.getEntries();
    entries[0].ctx.id = 99;
    entries[0].msg = 'tampered';
    const fresh = logger.getEntries();
    assert.equal(fresh[0].ctx.id, 1);
    assert.equal(fresh[0].msg, 'x');
  });

  it('mirrors to console when console option is provided', () => {
    const sink = [];
    const fakeConsole = {
      info: (...args) => sink.push(['info', args]),
      warn: (...args) => sink.push(['warn', args]),
    };
    const logger = createLogger({ console: fakeConsole });
    logger.info('hi', { id: 'x' });
    logger.warn('careful');
    assert.equal(sink.length, 2);
    assert.equal(sink[0][0], 'info');
    assert.equal(sink[0][1][0], 'hi');
    assert.match(sink[0][1].at(-1), /id=x/);
  });

  it('persists entries to JSONL files when persistDir is set', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'win2claude-logger-'));
    try {
      const logger = createLogger({ persistDir: dir });
      logger.info('persist-me', { requestId: 'req_x' });
      logger.error('boom');
      // Wait a tick for streams to flush.
      await new Promise(resolve => setImmediate(resolve));
      const files = await readdir(dir);
      const appFile = files.find(f => f.startsWith('app-') && f.endsWith('.jsonl'));
      const errFile = files.find(f => f.startsWith('error-') && f.endsWith('.jsonl'));
      assert.ok(appFile, 'app file present');
      assert.ok(errFile, 'error file present');
      const appBody = await readFile(join(dir, appFile), 'utf8');
      assert.match(appBody, /persist-me/);
      const errBody = await readFile(join(dir, errFile), 'utf8');
      assert.match(errBody, /boom/);
      assert.equal(errBody.includes('persist-me'), false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
