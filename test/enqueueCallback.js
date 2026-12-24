const assert = require('assert');
const helpers = require('./helpers/helpers.js');
const sinon = require('sinon');
const { PassThrough } = require('stream');

const closeAll = helpers.closeAll;
const createServer = helpers.createServer;
const createHotShotsClient = helpers.createHotShotsClient;

describe('#enqueueCallback', () => {
  let server;
  let statsd;

  afterEach(done => {
    closeAll(server, statsd, false, done);
    server = null;
    statsd = null;
  });

  it('invokes the new-message callback synchronously when buffer overflow triggers a flush', done => {
    server = createServer('udp', opts => {
      // maxBufferSize small enough that the second metric overflows
      statsd = createHotShotsClient(Object.assign(opts, {
        maxBufferSize: 8,
      }), 'client');

      // First metric fits; its callback should fire synchronously.
      let firstCalled = false;
      statsd.increment('a', 1, undefined, undefined, () => { firstCalled = true; });
      assert.strictEqual(firstCalled, true, 'first callback should fire synchronously');

      // Second metric overflows; its callback must also fire synchronously (this is the bug:
      // pre-fix, the callback was routed to flushQueue and only fired after the prior buffer's
      // async UDP send completed — making firing async and tied to an unrelated send's result).
      let secondCalled = false;
      statsd.increment('bbbbbb', 1, undefined, undefined, () => { secondCalled = true; });
      assert.strictEqual(secondCalled, true, 'second callback should fire synchronously');

      done();
    });
  });

  it('routes overflow-flush errors to errorHandler via the real send path, not to the per-metric callback', done => {
    const received = [];
    server = createServer('udp', opts => {
      statsd = createHotShotsClient(Object.assign(opts, {
        maxBufferSize: 8,
        // Only the overflow-triggered flush is under test, and the assertion
        // below counts sends. At the 1000ms default, an event-loop stall long
        // enough to make this timer due lets it flush the buffered second
        // metric in the timers phase, which runs before the check phase this
        // assertion waits in. That is a second send and a spurious failure.
        bufferFlushInterval: 60000,
        errorHandler: err => received.push(err),
      }), 'client');

      let firstCalled = false;
      statsd.increment('a', 1, undefined, undefined, () => { firstCalled = true; });
      assert.strictEqual(firstCalled, true);

      // Stub at the socket level so the real flushQueue → sendMessage → handleCallback
      // routing runs. Pre-fix, enqueue passed the per-metric callback into flushQueue, so
      // sendMessage's handleCallback would invoke it with the formatted err. Post-fix,
      // enqueue passes no callback to flushQueue, so handleCallback falls through to the
      // errorHandler branch and the per-metric callback fires synchronously with no args.
      const originalSocketSend = statsd.socket.send.bind(statsd.socket);
      let socketSendCalls = 0;
      const sendLog = [];
      statsd.socket.send = function (buf, cb) {
        socketSendCalls++;
        sendLog.push({ n: socketSendCalls, buf: String(buf), stack: new Error('send').stack });
        if (socketSendCalls === 1) {
          // First send is the overflow-triggered flush — fail it via the real callback path.
          process.nextTick(() => cb(new Error('synthetic socket failure')));
        } else {
          originalSocketSend(buf, cb);
        }
      };

      const callArgs = [];
      statsd.increment('bbbbbb', 1, undefined, undefined, (...args) => { callArgs.push(args); });

      // Per-metric callback must have fired exactly once, synchronously, with no args.
      assert.strictEqual(callArgs.length, 1, 'second callback should fire exactly once synchronously');
      assert.deepStrictEqual(callArgs[0], [], 'second callback fires synchronously with no args');

      // The socket failure is async (process.nextTick) — wait for sendMessage's handleCallback
      // to route it to errorHandler. Crucially, the per-metric callback must NOT be re-invoked
      // with the async send error.
      setImmediate(() => {
        try {
          assert.strictEqual(socketSendCalls, 1,
            `overflow flush should have called socket.send once; sends=${JSON.stringify(sendLog, null, 2)}`);
          assert.strictEqual(received.length, 1, 'errorHandler should receive the formatted send error');
          assert.ok(received[0].message.includes('synthetic socket failure'),
            `errorHandler message should include socket failure, got: ${received[0].message}`);
          assert.strictEqual(callArgs.length, 1,
            'per-metric callback must not be re-invoked async with the send error');
          assert.deepStrictEqual(callArgs[0], [], 'per-metric callback args must remain []');
        } finally {
          // Restore so closeAll's teardown flush works normally even if an assertion above failed.
          statsd.socket.send = originalSocketSend;
        }
        done();
      });
    });
  });

  it('delivers a send failure on a later tick, not the calling frame', done => {
    // A failure reported on the caller's own frame lets an errorHandler that
    // resends grow the stack without bound against an always-failing
    // transport, so every failure path hands off to a later tick.
    server = createServer('udp', opts => {
      const client = createHotShotsClient(opts, 'client');
      client.close(() => {
        // Already closed, so afterEach must not close it a second time.
        statsd = null;
        let onCallingFrame = true;
        // The client is closed, so this send fails inside the transport.
        client.increment('after.close', err => {
          assert.ok(err, 'a send after close should fail');
          assert.strictEqual(onCallingFrame, false,
            'the failure callback must not run on the calling frame');
          done();
        });
        onCallingFrame = false;
      });
    });
  });

  it('still delivers send failures after a fake clock is restored with one queued', done => {
    const stream = new PassThrough();
    stream.destroy();
    statsd = createHotShotsClient({ protocol: 'stream', stream: stream }, 'client');
    const calledBack = [];
    const clock = sinon.useFakeTimers();
    try {
      statsd.increment('during.fake.clock', 1, () => calledBack.push('during'));
    } finally {
      // Never ticked, so whatever was scheduled on it is lost.
      clock.restore();
    }
    statsd.increment('after.restore', 1, () => calledBack.push('after'));
    setTimeout(() => {
      assert.deepStrictEqual(calledBack, ['during', 'after']);
      done();
    }, 20);
  });

  it('delivers a send failure queued on a fake clock that is restored, with no later sends', done => {
    const stream = new PassThrough();
    stream.destroy();
    statsd = createHotShotsClient({ protocol: 'stream', stream: stream }, 'client');
    let calledBack = 0;
    const clock = sinon.useFakeTimers();
    try {
      statsd.increment('only.send', 1, () => calledBack++);
    } finally {
      clock.restore();
    }
    setTimeout(() => {
      assert.strictEqual(calledBack, 1);
      done();
    }, 20);
  });

  it('still delivers send failures when loaded under a fake clock that is then restored', done => {
    const modulePath = require.resolve('../lib/deferredFailures');
    const loadedModule = require.cache[modulePath];
    const calledBack = [];
    let failLater;
    const clock = sinon.useFakeTimers();
    try {
      delete require.cache[modulePath];
      failLater = require(modulePath).failLater; // eslint-disable-line global-require
      failLater(() => calledBack.push('during'), () => new Error('during'));
    } finally {
      clock.restore();
      require.cache[modulePath] = loadedModule;
    }
    failLater(() => calledBack.push('after'), () => new Error('after'));
    setTimeout(() => {
      assert.deepStrictEqual(calledBack, ['during', 'after']);
      done();
    }, 20);
  });

  it('delivers a missing-socket failure on a later tick', done => {
    server = createServer('udp', opts => {
      const client = createHotShotsClient(opts, 'client');
      client.socket.close();
      client.socket = null;
      // This test closes the client itself.
      statsd = null;
      const state = { onCallingFrame: true, ranOnCallingFrame: null, error: null };
      client.increment('no.socket', err => {
        state.error = err;
        state.ranOnCallingFrame = state.onCallingFrame;
      });
      state.onCallingFrame = false;
      setImmediate(() => {
        client.close(() => {
          assert.ok(state.error && state.error.message.includes('Socket not created properly'),
            `expected the missing-socket error, saw ${state.error && state.error.message}`);
          assert.ok(state.error.message.startsWith('Error sending hot-shots message: '),
            `expected the send-error prefix, saw ${state.error.message}`);
          assert.strictEqual(state.error.code, 'HOTSHOTS_SOCKET_NOT_CREATED');
          assert.strictEqual(state.error.hotShotsCode, 'HOTSHOTS_SOCKET_NOT_CREATED');
          assert.strictEqual(state.ranOnCallingFrame, false,
            'the failure callback must not run on the calling frame');
          done();
        });
      });
    });
  });

  it('delivers a dnsError on a later tick', done => {
    server = createServer('udp', opts => {
      const client = createHotShotsClient(opts, 'client');
      // This test closes the client itself.
      statsd = null;
      const dnsError = new Error('dns boom');
      dnsError.code = 'ENOTFOUND';
      client.dnsError = dnsError;
      const state = { onCallingFrame: true, ranOnCallingFrame: null, error: null };
      client.increment('dns.error', err => {
        state.error = err;
        state.ranOnCallingFrame = state.onCallingFrame;
      });
      state.onCallingFrame = false;
      setImmediate(() => {
        client.dnsError = null;
        client.close(() => {
          assert.strictEqual(state.error.message, 'Error sending hot-shots message: Error: dns boom');
          assert.strictEqual(state.error.code, 'ENOTFOUND', 'the resolver\'s code must stay on code');
          assert.strictEqual(state.error.hotShotsCode, 'HOTSHOTS_DNS_LOOKUP_FAILED');
          assert.strictEqual(dnsError.hotShotsCode, undefined, 'the caller\'s error must not be mutated');
          assert.strictEqual(state.ranOnCallingFrame, false,
            'the dnsError callback must not run on the calling frame');
          done();
        });
      });
    });
  });

  it('falls back to console.error when errorHandler is cleared before a deferred missing-socket failure', done => {
    server = createServer('udp', opts => {
      const calls = [];
      const client = createHotShotsClient(Object.assign(opts, { errorHandler: err => calls.push(err) }), 'client');
      // This test closes the client itself.
      statsd = null;
      client.socket.close();
      client.socket = null;
      const originalConsoleError = console.error;
      const logged = [];
      console.error = msg => logged.push(String(msg));
      client.increment('no.socket');
      client.errorHandler = undefined;
      setImmediate(() => {
        console.error = originalConsoleError;
        client.close(() => {
          assert.deepStrictEqual(calls, [], 'the cleared handler must not be called');
          assert.ok(logged.some(msg => msg.includes('Socket not created properly')),
            `the failure should reach console.error, saw ${JSON.stringify(logged)}`);
          assert.ok(!logged.some(msg => msg.includes('errorHandler threw')),
            `no handler threw, saw ${JSON.stringify(logged)}`);
          done();
        });
      });
    });
  });

  it('falls back to console.error when errorHandler is cleared before a deferred dnsError', done => {
    server = createServer('udp', opts => {
      const calls = [];
      const client = createHotShotsClient(Object.assign(opts, { errorHandler: err => calls.push(err) }), 'client');
      // This test closes the client itself.
      statsd = null;
      client.dnsError = new Error('dns boom');
      const originalConsoleError = console.error;
      const logged = [];
      console.error = msg => logged.push(String(msg));
      client.increment('dns.error');
      client.errorHandler = undefined;
      setImmediate(() => {
        console.error = originalConsoleError;
        client.dnsError = null;
        client.close(() => {
          assert.deepStrictEqual(calls, [], 'the cleared handler must not be called');
          assert.ok(logged.some(msg => msg.includes('dns boom')),
            `the failure should reach console.error, saw ${JSON.stringify(logged)}`);
          assert.ok(!logged.some(msg => msg.includes('errorHandler threw')),
            `no handler threw, saw ${JSON.stringify(logged)}`);
          done();
        });
      });
    });
  });
});
