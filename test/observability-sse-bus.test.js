import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createSseBus } from '../src/observability/sse-bus.js';

class FakeResponse extends EventEmitter {
  constructor() {
    super();
    this.chunks = [];
    this.writableEnded = false;
  }
  write(chunk) {
    if (this.writableEnded) return false;
    this.chunks.push(String(chunk));
    return true;
  }
  end() {
    if (this.writableEnded) return;
    this.writableEnded = true;
    this.emit('finish');
  }
  body() {
    return this.chunks.join('');
  }
}

describe('observability sse bus', () => {
  it('writes the retry frame and broadcasts events to subscribers', () => {
    const bus = createSseBus({ heartbeatMs: 0 });
    const res = new FakeResponse();
    bus.subscribe(res);
    bus.broadcast('log', { level: 'info', msg: 'hello' });
    const body = res.body();
    assert.match(body, /^retry: 3000\n\n/);
    assert.match(body, /event: log\n/);
    assert.match(body, /data: \{"level":"info","msg":"hello"\}/);
  });

  it('replays initial entries on subscribe when provided', () => {
    const bus = createSseBus({ heartbeatMs: 0 });
    const res = new FakeResponse();
    bus.subscribe(res, { replay: [{ event: 'log', data: { msg: 'one' } }, { event: 'log', data: { msg: 'two' } }] });
    const body = res.body();
    assert.match(body, /data: \{"msg":"one"\}/);
    assert.match(body, /data: \{"msg":"two"\}/);
  });

  it('removes subscribers when the response closes', () => {
    const bus = createSseBus({ heartbeatMs: 0 });
    const res = new FakeResponse();
    bus.subscribe(res);
    assert.equal(bus.size(), 1);
    res.emit('close');
    assert.equal(bus.size(), 0);
  });

  it('drops subscribers whose response writes throw', () => {
    const bus = createSseBus({ heartbeatMs: 0 });
    const broken = new FakeResponse();
    broken.write = () => { throw new Error('socket closed'); };
    bus.subscribe(broken);
    bus.broadcast('log', { ok: true });
    assert.equal(bus.size(), 0);
  });

  it('broadcasts to multiple subscribers independently', () => {
    const bus = createSseBus({ heartbeatMs: 0 });
    const a = new FakeResponse();
    const b = new FakeResponse();
    bus.subscribe(a);
    bus.subscribe(b);
    bus.broadcast('log', { id: 1 });
    assert.match(a.body(), /"id":1/);
    assert.match(b.body(), /"id":1/);
  });

  it('emits a close event on closeAll and ends responses', () => {
    const bus = createSseBus({ heartbeatMs: 0 });
    const res = new FakeResponse();
    bus.subscribe(res);
    bus.closeAll('shutdown');
    assert.match(res.body(), /event: close\ndata: \{"reason":"shutdown"\}/);
    assert.equal(res.writableEnded, true);
    assert.equal(bus.size(), 0);
  });

  it('honours heartbeat interval when configured', async () => {
    const bus = createSseBus({ heartbeatMs: 15 });
    const res = new FakeResponse();
    bus.subscribe(res);
    await new Promise(resolve => setTimeout(resolve, 50));
    bus.closeAll();
    assert.match(res.body(), /: heartbeat/);
  });
});
