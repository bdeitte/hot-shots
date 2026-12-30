const assert = require('assert');
const dns = require('dns');
const helpers = require('./helpers/helpers.js');
const sinon = require('sinon');
const { PassThrough } = require('stream');

const closeAll = helpers.closeAll;
const testTypes = helpers.testTypes;
const createServer = helpers.createServer;
const createHotShotsClient = helpers.createHotShotsClient;

describe('#buffer', () => {
  let server;
  let statsd;
  let clock;

  afterEach(done => {
    if (clock) {
      clock.restore();
      clock = null;
    }
    closeAll(server, statsd, false, done);
    server = null;
    statsd = null;
  });

  testTypes().forEach(([description, serverType, clientType, metricsEnd]) => {
    describe(description, () => {
      it('should aggregate packets when maxBufferSize is set to non-zero', done => {
        server = createServer(serverType, opts => {
          statsd = createHotShotsClient(Object.assign(opts, {
            maxBufferSize: 12,
          }), clientType);
          statsd.increment('a', 1);
          statsd.increment('b', 2);
        });
        server.on('metrics', metrics => {
          assert.strictEqual(metrics, `a:1|c\nb:2|c${metricsEnd}`);
          done();
        });
      });

      it('should behave correctly when maxBufferSize is set to zero', done => {
        server = createServer(serverType, opts => {
          statsd = createHotShotsClient(Object.assign(opts, {
            maxBufferSize: 0,
          }), clientType);
          statsd.increment('a', 1);
          statsd.increment('b', 2);
        });

        let noOfMessages = 0;
        const expected = ['a:1|c', 'b:2|c'];
        server.on('metrics', metrics => {
          // one of the few places we have an actual test difference based on server type
          if (serverType === 'udp' || serverType === 'uds' || serverType === 'stream') {
            const index = expected.indexOf(metrics.trim());
            assert.strictEqual(index >= 0, true);
            expected.splice(index, 1);
            noOfMessages++;
            if (noOfMessages === 2) {
              assert.strictEqual(expected.length, 0);
              done();
            }
          }
          else {
            assert.strictEqual(metrics, `a:1|c\nb:2|c${metricsEnd}`);
            done();
          }
        });
      });

      it('should not send batches larger then maxBufferSize', done => {
        let calledMetrics = false;
        server = createServer(serverType, opts => {
          statsd = createHotShotsClient(Object.assign(opts, {
            maxBufferSize: 2,
          }), clientType);
          statsd.increment('a', 1);
          setTimeout(() => {
            if (! calledMetrics) {
              // give a small delay to ensure the buffer is flushed
              statsd.increment('b', 2);
            }
          }, 50);
        });
        server.once('metrics', metrics => {
          calledMetrics = true;
          assert.strictEqual(metrics, `a:1|c${metricsEnd}`);
          done();
        });
      });

      it('should flush the buffer when timeout value elapsed', done => {
        let start;
        server = createServer(serverType, opts => {
          statsd = createHotShotsClient(Object.assign(opts, {
            maxBufferSize: 1220,
            bufferFlushInterval: 1100,
          }), clientType);
          start = new Date();
          statsd.increment('a', 1);
        });
        server.on('metrics', metric => {
          const elapsed = Date.now() - start;
          assert.strictEqual(metric, `a:1|c${metricsEnd}`);
          assert.strictEqual(elapsed > 1000, true);
          done();
        });
      });

      it('should never allow buffer to exceed maxBufferSize', done => {
        const maxSize = 100;
        const receivedBatches = [];
        let allMessagesSent = false;
        let doneCalledOnce = false;

        server = createServer(serverType, opts => {
          statsd = createHotShotsClient(Object.assign(opts, {
            maxBufferSize: maxSize,
            bufferFlushInterval: 10000, // long interval so we control flushing
          }), clientType);

          // Send multiple messages that would exceed maxBufferSize if not flushed properly
          // Each message varies in size, and each takes up more bytes than string length due to é
          for (let i = 0; i < 10; i++) {
            statsd.increment(`test.metric.${i}`, 1, { v: Array.from({ length: i }).fill('é').join('') });
            // Check buffer size after each enqueue - this is the key test
            const bufferSize = Buffer.byteLength(statsd.bufferHolder.buffer);
            assert.strictEqual(
              bufferSize <= maxSize,
              true,
              `Buffer size ${bufferSize} exceeded maxBufferSize ${maxSize} after message ${i}`
            );
          }

          // Force a final flush to ensure all messages are sent
          allMessagesSent = true;
          statsd.flushQueue();
        });

        server.on('metrics', metrics => {
          receivedBatches.push(metrics);
          // Note: For TCP, multiple client flushes can arrive in a single server 'data' event
          // because TCP is a stream protocol. The important thing is that the CLIENT buffer
          // never exceeds maxBufferSize (verified above), which prevents fragmentation issues
          // with the Datadog agent.

          // Once we've sent all messages and received at least one batch, verify results
          if (allMessagesSent && !doneCalledOnce) {
            doneCalledOnce = true;
            // Give a small delay to ensure all batches have arrived
            setTimeout(() => {
              // Verify all 10 metrics were sent
              const allMetrics = receivedBatches.join('\n');
              for (let i = 0; i < 10; i++) {
                assert.strictEqual(
                  allMetrics.includes(`test.metric.${i}:1|c`),
                  true,
                  `Missing metric test.metric.${i}`
                );
              }
              done();
            }, 50);
          }
        });
      });
    });
  });

  describe('buffer edge cases', () => {
    it('should handle a single metric larger than maxBufferSize', done => {
      server = createServer('udp', opts => {
        statsd = createHotShotsClient(Object.assign(opts, {
          maxBufferSize: 5,
          bufferFlushInterval: 50,
        }), 'client');
        // This metric is larger than maxBufferSize but should still be sent
        statsd.increment('a.very.long.metric.name', 1);
      });
      server.on('metrics', metrics => {
        assert.ok(metrics.includes('a.very.long.metric.name:1|c'));
        done();
      });
    });

    it('should reset buffer state after flush', done => {
      server = createServer('udp', opts => {
        statsd = createHotShotsClient(Object.assign(opts, {
          maxBufferSize: 500,
          bufferFlushInterval: 10000,
        }), 'client');

        statsd.increment('a', 1);
        assert.ok(statsd.bufferHolder.buffer.length > 0);
        assert.ok(statsd.bufferHolder.length > 0);

        statsd.flushQueue();
        assert.strictEqual(statsd.bufferHolder.buffer, '');
        assert.strictEqual(statsd.bufferHolder.length, 0);
        done();
      });
    });

    it('should share buffer between parent and child clients', done => {
      server = createServer('udp', opts => {
        const parent = createHotShotsClient(Object.assign(opts, {
          maxBufferSize: 500,
        }), 'client');
        statsd = parent;
        const child = parent.childClient({ prefix: 'child.' });

        parent.increment('parent.metric', 1);
        child.increment('child.metric', 2);

        // Both metrics should be in the same buffer
        assert.ok(parent.bufferHolder.buffer.includes('parent.metric:1|c'));
        assert.ok(parent.bufferHolder.buffer.includes('child.child.metric:2|c'));
        assert.strictEqual(parent.bufferHolder, child.bufferHolder);
        done();
      });
    });

    it('should never allow the shared buffer to exceed maxBufferSize across child clients', done => {
      const maxSize = 200;
      server = createServer('udp', opts => {
        const parent = createHotShotsClient(Object.assign(opts, {
          maxBufferSize: maxSize,
          bufferFlushInterval: 10000, // long interval so we control flushing
        }), 'client');
        statsd = parent;
        const children = Array.from({ length: 5 }, (_, i) => parent.childClient({ globalTags: { child: `c${i}` } }));

        // Interleave writes from several children: each child only enqueues a
        // fraction of the shared buffer, so a per-client size counter would
        // let the shared buffer grow past maxBufferSize
        for (let i = 0; i < 50; i++) {
          children[i % children.length].increment(`test.metric.${i}`, 1, { v: Array.from({ length: i % 7 }).fill('é').join('') });
          const bufferSize = Buffer.byteLength(parent.bufferHolder.buffer);
          assert.strictEqual(
            bufferSize <= maxSize,
            true,
            `Shared buffer size ${bufferSize} exceeded maxBufferSize ${maxSize} after message ${i}`
          );
        }
        done();
      });
    });

    it('should handle buffer with emoji and CJK characters correctly', done => {
      server = createServer('udp', opts => {
        const maxSize = 100;
        statsd = createHotShotsClient(Object.assign(opts, {
          maxBufferSize: maxSize,
          bufferFlushInterval: 10000,
        }), 'client');

        // Send metrics with multi-byte characters in tags across append and overflow
        statsd.increment('metric', 1, { tag: '🎉🎉🎉' });
        assert.strictEqual(statsd.bufferHolder.length, Buffer.byteLength(statsd.bufferHolder.buffer));
        statsd.increment('metric', 2, { tag: '日本語' });
        assert.strictEqual(statsd.bufferHolder.length, Buffer.byteLength(statsd.bufferHolder.buffer));
        // Trigger overflow with a multibyte metric so the post-overflow length is also verified
        statsd.increment('metric', 3, { tag: '🎉🎉🎉🎉🎉🎉🎉🎉🎉🎉' });
        const bufferSize = Buffer.byteLength(statsd.bufferHolder.buffer);
        assert.strictEqual(statsd.bufferHolder.length, bufferSize);
        assert.strictEqual(
          bufferSize <= maxSize,
          true,
          `Buffer size ${bufferSize} exceeded maxBufferSize ${maxSize} with emoji tags`
        );
        done();
      });
    });

    it('should flush buffer on interval timer', done => {
      server = createServer('udp', opts => {
        clock = sinon.useFakeTimers();
        statsd = createHotShotsClient(Object.assign(opts, {
          maxBufferSize: 5000,
          bufferFlushInterval: 500,
        }), 'client');

        statsd.increment('test', 1);
        assert.ok(statsd.bufferHolder.buffer.length > 0);

        // Advance time past bufferFlushInterval
        clock.tick(600);

        // Buffer should have been flushed by the interval
        assert.strictEqual(statsd.bufferHolder.buffer, '');
        assert.strictEqual(statsd.bufferHolder.length, 0);

        done();
      });
    });

    [
      { name: 'when both fit', maxBufferSize: 45, expected: 'app.metric.number.two:1|c\nfrom.handler:1|c' },
      // The handler's metric overflows in turn, sending app.metric.number.two.
      { name: 'within maxBufferSize when both do not fit', maxBufferSize: 30, expected: 'from.handler:1|c' }
    ].forEach(({ name, maxBufferSize, expected }) => {
      it(`should keep a metric errorHandler sends while an overflow is flushed, ${name}`, () => {
        let overflowing = false;
        // With no socket at this path, the flush tries to create one and
        // reports the failure on the stack of the send.
        statsd = createHotShotsClient({
          protocol: 'uds',
          path: '/nonexistent/hot-shots-test.sock',
          maxBufferSize: maxBufferSize,
          bufferFlushInterval: 60000,
          errorHandler: () => {
            if (overflowing) {
              overflowing = false;
              statsd.increment('from.handler');
            }
          }
        }, 'client');
        statsd.increment('app.metric.number.one');
        overflowing = true;
        statsd.increment('app.metric.number.two');
        assert.strictEqual(overflowing, false, 'errorHandler should have been called during the overflow');
        assert.strictEqual(statsd.bufferHolder.buffer, expected);
        assert.strictEqual(statsd.bufferHolder.length, Buffer.byteLength(expected));
      });
    });

    describe('an errorHandler that sends a metric on every failure', () => {
      const originalConsoleError = console.error;

      afterEach(() => {
        console.error = originalConsoleError;
        sinon.restore();
      });

      /**
       * Overflows the buffer of a client whose sends fail before they return
       * and whose errorHandler sends a metric each time. Two of that metric do
       * not fit in the buffer, so each one the handler sends overflows it again.
       * @param {Object} opts - client options that make every send fail
       * @param {number} expectedCalls - how often errorHandler should be called
       * @returns {void}
       */
      const assertOverflowEnds = (opts, expectedCalls) => {
        const logged = [];
        let calls = 0;
        let overflowing = false;
        statsd = createHotShotsClient(Object.assign({
          maxBufferSize: 30,
          bufferFlushInterval: 60000,
          errorHandler: () => {
            // Capped so that a loop still ends.
            if (overflowing && calls < 50) {
              calls++;
              statsd.increment('from.handler');
            }
          }
        }, opts), 'client');
        statsd.increment('app.one');
        overflowing = true;
        console.error = msg => logged.push(String(msg));
        statsd.increment('app.metric.number.two');
        console.error = originalConsoleError;
        overflowing = false;
        assert.strictEqual(calls, expectedCalls, `errorHandler should be called ${expectedCalls} times, saw ${calls}`);
        assert.strictEqual(statsd.bufferHolder.buffer, 'from.handler:1|c');
        assert.ok(logged.length > 0 && logged.every(msg => msg.startsWith('Error: ')),
          `the failure of what the handler overflowed should be logged, saw ${JSON.stringify(logged)}`);
      };

      it('should not recurse when an overflow is sent on a destroyed stream', () => {
        const stream = new PassThrough();
        stream.destroy();
        assertOverflowEnds({ protocol: 'stream', stream: stream }, 1);
      });

      it('should not recurse when an overflow is sent with a socket that cannot be created', () => {
        // The failed creation and the failed send are each reported. What the
        // handler sends is inside the restart rate limit, so it does not try
        // the creation again.
        assertOverflowEnds({ protocol: 'uds', path: '/nonexistent/hot-shots-test.sock' }, 2);
      });

      it('should not recurse when a socket error listener sends a metric', () => {
        const stream = new PassThrough();
        stream.destroy();
        statsd = createHotShotsClient({
          protocol: 'stream',
          stream: stream,
          maxBufferSize: 30,
          bufferFlushInterval: 60000
        }, 'client');
        let calls = 0;
        statsd.socket.on('error', () => {
          // Capped so that a loop still ends.
          if (calls < 50) {
            calls++;
            statsd.increment('from.listener');
          }
        });
        statsd.increment('app.one');
        // eslint-disable-next-line no-empty-function
        console.error = () => {};
        statsd.increment('app.metric.number.two');
        console.error = originalConsoleError;
        const buffered = statsd.bufferHolder.buffer;
        assert.strictEqual(calls, 1, `the listener should be called once, saw ${calls}`);
        assert.strictEqual(buffered, 'from.listener:1|c');
      });

      it('should not keep sending when an overflow fails on a later tick', done => {
        const lookupError = Object.assign(new Error('getaddrinfo ENOTFOUND agent.invalid'), { code: 'ENOTFOUND' });
        sinon.stub(dns, 'lookup').callsFake((...args) => setImmediate(() => args[args.length - 1](lookupError)));
        const logged = [];
        let calls = 0;
        const client = createHotShotsClient({
          host: 'agent.invalid',
          maxBufferSize: 30,
          bufferFlushInterval: 60000,
          errorHandler: () => {
            // Capped so that a loop still ends.
            if (calls < 50) {
              calls++;
              client.increment('from.handler');
            }
          }
        }, 'client');
        console.error = msg => logged.push(String(msg));
        client.increment('app.one');
        client.increment('app.metric.number.two');
        setTimeout(() => {
          const callsForFirst = calls;
          const loggedForFirst = logged.length;
          // An overflow the application causes is still reported.
          client.increment('app.metric.number.three');
          setTimeout(() => {
            const callsForSecond = calls - callsForFirst;
            client.close(() => {
              console.error = originalConsoleError;
              assert.strictEqual(callsForFirst, 1, `errorHandler should be called once, saw ${callsForFirst}`);
              assert.strictEqual(loggedForFirst, 1, `the handler's overflow should be logged, saw ${JSON.stringify(logged)}`);
              assert.ok(logged[0].includes('ENOTFOUND'), logged[0]);
              assert.strictEqual(callsForSecond, 1, `a later overflow should be reported once, saw ${callsForSecond}`);
              done();
            });
          }, 50);
        }, 50);
      });
    });
  });
});
