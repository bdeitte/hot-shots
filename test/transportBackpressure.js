const assert = require('assert');
const constants = require('../lib/constants');
const { EventEmitter } = require('events');
const helpers = require('./helpers/helpers.js');
const net = require('net');
const sinon = require('sinon');
const { PassThrough, Writable } = require('stream');

const createHotShotsClient = helpers.createHotShotsClient;

/**
 * Creates a tcp client whose connect never completes, so every write piles up
 * inside the socket. Uses no network, since a machine with no route would fail
 * a real connect at once.
 * @param {Object} opts - client options besides the protocol, host and port
 * @returns {Object} the client and its net.Socket
 */
const createConnectingClient = opts => {
  const socket = new net.Socket();
  // What net.connect sets, and what makes the socket hold its writes.
  socket.connecting = true;
  const connect = sinon.stub(net, 'connect').returns(socket);
  try {
    const client = createHotShotsClient(Object.assign({ protocol: 'tcp', host: '127.0.0.1', port: 8125 }, opts), 'client');
    return { client, socket };
  } finally {
    connect.restore();
  }
};

/**
 * Calls back once a condition holds, or once the time allowed is up, so the
 * test's own assertions report what is missing.
 * @param {Function} condition - checked every 20 ms
 * @param {number} timeoutMs - the longest to wait
 * @param {Function} callback - called with no arguments
 * @returns {void}
 */
const waitFor = (condition, timeoutMs, callback) => {
  const deadline = Date.now() + timeoutMs;
  const timer = setInterval(() => {
    if (condition() || Date.now() >= deadline) {
      clearInterval(timer);
      callback();
    }
  }, 20);
};

describe('#transportBackpressure', () => {
  let statsd;

  afterEach(done => {
    if (statsd) {
      const client = statsd;
      statsd = null;
      client.close(() => done());
      return;
    }
    done();
  });

  describe('unbounded write buffering', () => {
    let skippedMs;

    beforeEach(() => {
      skippedMs = 0;
      const realNow = performance.now.bind(performance);
      sinon.stub(performance, 'now').callsFake(() => realNow() + skippedMs);
    });

    afterEach(() => sinon.restore());

    /**
     * Moves the clock the write cap reads past its grace period, after which a
     * socket still over the cap refuses sends.
     * @returns {void}
     */
    const passGracePeriod = () => {
      skippedMs += constants.WRITE_QUEUE_GRACE_MS;
    };

    it('accepts sends while a peer is still taking a burst that went over the cap', done => {
      const refused = [];
      // Like a socket, takes everything queued as one batch and reports
      // progress only once the whole batch is done.
      const stream = new Writable({
        write: (chunk, encoding, callback) => setTimeout(callback, 50),
        writev: (chunks, callback) => setTimeout(callback, 50)
      });
      statsd = createHotShotsClient({
        protocol: 'stream',
        stream: stream,
        maxPendingWriteBytes: 64 * 1024,
        errorHandler: err => refused.push(err.code || err.message)
      }, 'client');

      const big = 'x'.repeat(64 * 1024);
      for (let i = 0; i < 5; i++) {
        statsd.increment(`${big}.${i}`);
      }
      setTimeout(() => {
        const pending = stream.writableLength;
        statsd.increment('sent.during.the.flush');
        setTimeout(() => {
          assert.ok(pending > 64 * 1024, `the burst should still be over the cap, saw ${pending}`);
          assert.deepStrictEqual(refused, []);
          done();
        }, 10);
      }, 10);
    });

    it('never refuses a send when maxPendingWriteBytes is Infinity', done => {
      const stream = new PassThrough();
      const refused = [];
      statsd = createHotShotsClient({
        protocol: 'stream',
        stream: stream,
        maxPendingWriteBytes: Infinity,
        errorHandler: err => refused.push(err.code || err.message)
      }, 'client');
      const big = 'x'.repeat(64 * 1024);
      for (let i = 0; i < 40; i++) {
        statsd.increment(`${big}.${i}`);
      }
      setImmediate(() => {
        passGracePeriod();
        statsd.increment('one.more');
        setImmediate(() => {
          stream.resume();
          assert.deepStrictEqual(refused, []);
          done();
        });
      });
    });

    it('stops buffering past MAX_PENDING_WRITE_BYTES when a tcp connect never completes', done => {
      const state = { dropped: 0 };
      const { client, socket } = createConnectingClient({
        tcpGracefulErrorHandling: false,
        errorHandler: err => {
          if (err.code === constants.WRITE_QUEUE_FULL_CODE) {
            state.dropped++;
          }
        }
      });
      statsd = client;

      /**
       * Sends far more than the cap in one tick, so nothing can drain between
       * the writes.
       * @returns {void}
       */
      const padding = 'x'.repeat(1000);
      const burst = () => {
        for (let i = 0; i < 2000; i++) {
          statsd.increment(`${padding}.${i}`);
        }
      };

      // The first burst is what puts the socket over the cap. It is not refused,
      // since the grace period starts with it.
      burst();

      // The connect still has not completed once the grace period is over, so
      // this burst is refused. Without that, every further metric would be
      // retained in the socket forever.
      setImmediate(() => {
        passGracePeriod();
        const afterFirstBurst = socket.writableLength;
        burst();

        setTimeout(() => {
          assert.ok(socket.connecting, 'the connect should still be pending for this test to mean anything');
          assert.ok(state.dropped > 0, 'refused sends should be reported');
          // The second burst added nothing, so memory stops growing rather than
          // scaling with how long the peer stays unreachable.
          assert.strictEqual(socket.writableLength, afterFirstBurst,
            `socket grew from ${afterFirstBurst} to ${socket.writableLength} bytes after the cap engaged`);
          done();
        }, 200);
      });
    });

    it('does not refuse a synchronous burst at a peer that is reading normally', done => {
      // writableLength only falls when control returns to the event loop, so a
      // synchronous emit loop piles up the whole burst before a single byte is
      // flushed - however fast the peer is reading. Refusing on the raw byte
      // count therefore drops metrics an entirely healthy agent would have taken.
      let received = 0;
      let buffered = '';
      const peer = net.createServer(connection => {
        connection.on('data', chunk => {
          buffered += chunk.toString();
          const lines = buffered.split('\n');
          buffered = lines.pop();
          received += lines.filter(line => line.indexOf('sync.burst') === 0).length;
        });
      });

      peer.listen(0, '127.0.0.1', () => {
        const refused = [];
        const client = createHotShotsClient({
          protocol: 'tcp',
          host: '127.0.0.1',
          port: peer.address().port,
          maxBufferSize: 1432,
          errorHandler: err => refused.push(err.code || err.message)
        }, 'client');
        statsd = client;

        // Measured: 60000 of these overflow the 1 MiB cap in one pass.
        const count = 60000;
        setTimeout(() => {
          for (let i = 0; i < count; i++) {
            client.increment('sync.burst.metric.name');
          }
          waitFor(() => received >= count, 6000, () => {
            statsd = null;
            client.close(() => peer.close(() => {
              assert.deepStrictEqual(refused, [],
                `a burst at a reading peer must not be refused, saw ${refused.length}: ` +
                `${JSON.stringify(refused.slice(0, 3))}`);
              assert.strictEqual(received, count,
                `the peer should receive every metric, saw ${received}`);
              done();
            }));
          });
        }, 800);
      });
    }).timeout(25000);

    it('lets a burst that stays under the cap through to a slow peer', done => {
      // The cap must not fire on traffic a healthy-but-briefly-slow agent can
      // still absorb, or it turns a recoverable stall into lost metrics.
      let received = 0;
      let buffered = '';
      const peer = net.createServer(connection => {
        connection.pause();
        setTimeout(() => {
          connection.on('data', chunk => {
            buffered += chunk.toString();
            const lines = buffered.split('\n');
            buffered = lines.pop();
            received += lines.filter(line => line.indexOf('under.cap') === 0).length;
          });
          connection.resume();
        }, 500);
      });

      peer.listen(0, '127.0.0.1', () => {
        const refused = [];
        const client = createHotShotsClient({
          protocol: 'tcp',
          host: '127.0.0.1',
          port: peer.address().port,
          errorHandler: err => refused.push(err.code || err.message)
        }, 'client');
        statsd = client;

        // Roughly 500 KB, comfortably under MAX_PENDING_WRITE_BYTES.
        const padding = 'x'.repeat(1000);
        setTimeout(() => {
          for (let i = 0; i < 500; i++) {
            client.increment(`under.cap.${padding}`);
          }
          waitFor(() => received >= 500, 5500, () => {
            statsd = null;
            client.close(() => peer.close(() => {
              assert.deepStrictEqual(refused, [],
                `a burst under the cap must not be refused, saw ${JSON.stringify(refused)}`);
              assert.strictEqual(received, 500,
                `the slow peer should still receive every metric, saw ${received}`);
              done();
            }));
          });
        }, 300);
      });
    }).timeout(20000);

    /**
     * Writes roughly 320 KB into an unread stream, waits out the
     * grace period, then reports whether one further send is refused.
     * @param {Object} opts - extra client options
     * @param {Function} callback - called with the refusal error, or null
     * @returns {void}
     */
    function burstThenProbe(opts, callback) {
      const stream = new PassThrough();
      // Nothing reads from the stream, so writes accumulate in it.
      statsd = createHotShotsClient(Object.assign({
        protocol: 'stream',
        stream: stream
      }, opts), 'client');

      const big = 'x'.repeat(64 * 1024);
      for (let i = 0; i < 5; i++) {
        statsd.increment(`${big}.${i}`);
      }

      setImmediate(() => {
        passGracePeriod();
        // Called back outside the send callback, which has its throws contained,
        // so that a failed assertion is reported.
        statsd.increment('one.more', 1, err => setImmediate(() => callback(err || null)));
        // The refuse-or-write decision was made synchronously above. Start
        // reading only now, so a write that was accepted can actually complete
        // and call back; nothing reads a PassThrough on its own.
        stream.resume();
      });
    }

    it('refuses past a lowered maxPendingWriteBytes', done => {
      burstThenProbe({ maxPendingWriteBytes: 64 * 1024 }, err => {
        assert.ok(err, 'the send should be refused past the configured cap');
        assert.strictEqual(err.code, constants.WRITE_QUEUE_FULL_CODE);
        assert.strictEqual(err.hotShotsCode, constants.WRITE_QUEUE_FULL_CODE);
        done();
      });
    });

    it('accepts the same burst under the default maxPendingWriteBytes', done => {
      // The same 320 KB is well under the 1 MiB default, so this pair shows the
      // refusal above came from the option rather than from the burst size.
      burstThenProbe({}, err => {
        assert.strictEqual(err, null,
          `the burst is under the default cap and must not be refused, saw ${err && err.code}`);
        done();
      });
    });

    [
      { name: 'tcp', create: opts => createConnectingClient(opts).client },
      {
        name: 'stream',
        create: opts => createHotShotsClient(Object.assign({ protocol: 'stream', stream: new PassThrough() }, opts), 'client')
      }
    ].forEach(({ name, create }) => {
      it(`does not copy the payload of a refused ${name} send to add its newline`, done => {
        statsd = create({
          maxPendingWriteBytes: 64 * 1024,
          closingFlushInterval: 5,
          errorHandler: () => { /* the burst's writes fail when the client closes */ }
        });
        const big = 'x'.repeat(64 * 1024);
        for (let i = 0; i < 5; i++) {
          statsd.increment(`${big}.${i}`);
        }
        setImmediate(() => {
          passGracePeriod();
          const concat = sinon.spy(Buffer, 'concat');
          const onRefused = err => {
            try {
              assert.strictEqual(err && err.code, constants.WRITE_QUEUE_FULL_CODE);
              assert.strictEqual(concat.callCount, 0, `the refused send made ${concat.callCount} copies`);
              done();
            } catch (assertErr) {
              done(assertErr);
            }
          };
          statsd.increment('one.more', 1, onRefused);
          concat.restore();
        });
      });
    });

    it('accepts every send on a stream that does not report writableLength', done => {
      const written = [];
      // A minimal stream, as a custom transport might pass, with no
      // writableLength to measure pending bytes by.
      const stream = new EventEmitter();
      stream.write = (buf, callback) => {
        written.push(String(buf));
        callback();
        return true;
      };
      stream.destroy = () => {
        stream.destroyed = true;
        stream.emit('close');
      };
      statsd = createHotShotsClient({ protocol: 'stream', stream: stream }, 'client');
      statsd.increment('first', 1, firstErr => {
        // Sent once a stream judged over the cap would be refused.
        setImmediate(() => {
          passGracePeriod();
          statsd.increment('second', 1, secondErr => {
            try {
              assert.ifError(firstErr);
              assert.ifError(secondErr);
              assert.deepStrictEqual(written, ['first:1|c\n', 'second:1|c\n']);
              done();
            } catch (assertErr) {
              done(assertErr);
            }
          });
        });
      });
    });

    it('bounds the backlog of a stream that drains more slowly than the application writes', done => {
      const cap = 64 * 1024;
      const turns = 300;
      const state = { refused: 0, maxPending: 0 };
      // Completes one write per event-loop turn, so it always makes progress.
      const stream = new Writable({
        highWaterMark: 1,
        write: (chunk, encoding, callback) => {
          setImmediate(callback);
        }
      });
      statsd = createHotShotsClient({
        protocol: 'stream',
        stream: stream,
        maxPendingWriteBytes: cap,
        errorHandler: err => {
          if (err.hotShotsCode === constants.WRITE_QUEUE_FULL_CODE) {
            state.refused++;
          }
        }
      }, 'client');

      const name = 'x'.repeat(200);
      /**
       * Sends about 10 KB each turn, against the 200 bytes a turn that drain.
       * @param {number} turn - the turns sent so far
       * @returns {void}
       */
      const sendEachTurn = turn => {
        // Half the grace period a turn, so it runs out two turns over the cap.
        skippedMs += constants.WRITE_QUEUE_GRACE_MS / 2;
        for (let i = 0; i < 50; i++) {
          statsd.increment(name);
        }
        state.maxPending = Math.max(state.maxPending, stream.writableLength);
        if (turn < turns) {
          setImmediate(() => sendEachTurn(turn + 1));
          return;
        }
        const client = statsd;
        statsd = null;
        client.close(() => {
          assert.ok(state.refused > 0, 'sends past the cap should be refused');
          assert.ok(state.maxPending < 2 * cap,
            `the backlog should stay near the ${cap} byte cap, saw ${state.maxPending}`);
          done();
        });
      };
      sendEachTurn(1);
    });

    it('keeps accepting sends while a backlog over the cap drains', done => {
      const refused = [];
      const stream = new Writable({
        highWaterMark: 1,
        write: (chunk, encoding, callback) => {
          setImmediate(callback);
        }
      });
      statsd = createHotShotsClient({
        protocol: 'stream',
        stream: stream,
        maxPendingWriteBytes: 64 * 1024,
        errorHandler: err => refused.push(err.code || err.message)
      }, 'client');

      const big = 'x'.repeat(16 * 1024);
      for (let i = 0; i < 40; i++) {
        statsd.increment(`${big}.${i}`);
      }
      /**
       * Sends one small metric a turn until the backlog is under the cap.
       * @returns {void}
       */
      const sendUntilDrained = () => {
        statsd.increment('small');
        if (stream.writableLength > 64 * 1024) {
          setImmediate(sendUntilDrained);
          return;
        }
        setImmediate(() => {
          assert.deepStrictEqual(refused, []);
          done();
        });
      };
      setImmediate(sendUntilDrained);
    });

    it('gives a new burst its own grace period once the stream has drained between metrics', done => {
      const refused = [];
      const stream = new Writable({
        highWaterMark: 1,
        write: (chunk, encoding, callback) => setImmediate(callback)
      });
      const client = createHotShotsClient({
        protocol: 'stream',
        stream: stream,
        maxPendingWriteBytes: 1000,
        errorHandler: err => refused.push(err.code || err.message)
      }, 'client');

      // The application writes to its own stream too, so hot-shots does not
      // see the backlog drain.
      stream.write('x'.repeat(2000));
      client.increment('starts.the.grace.period');
      stream.once('drain', () => {
        // On a later turn, as the application's next burst would be.
        setImmediate(() => {
          passGracePeriod();
          stream.write('x'.repeat(2000));
          client.increment('in.a.new.burst');
          client.close(() => {
            assert.deepStrictEqual(refused, []);
            done();
          });
        });
      });
    });

    it('gives a new burst its own grace period on a stream that empties without a drain event', done => {
      const refused = [];
      // The backlog passes the cap but never the highWaterMark, so Node does
      // not emit 'drain' for it.
      const stream = new Writable({
        highWaterMark: 1024 * 1024,
        write: (chunk, encoding, callback) => setImmediate(callback)
      });
      const client = createHotShotsClient({
        protocol: 'stream',
        stream: stream,
        maxPendingWriteBytes: 1000,
        errorHandler: err => refused.push(err.code || err.message)
      }, 'client');

      stream.write('x'.repeat(2000));
      client.increment('starts.the.grace.period');
      waitFor(() => stream.writableLength === 0, 1000, () => {
        passGracePeriod();
        stream.write('x'.repeat(2000));
        client.increment('in.a.new.burst');
        client.close(() => {
          assert.deepStrictEqual(refused, []);
          done();
        });
      });
    });

    it('gives a burst written by an earlier drain listener its own grace period', done => {
      const refused = [];
      const stream = new Writable({
        highWaterMark: 1,
        write: (chunk, encoding, callback) => setImmediate(callback)
      });
      const client = createHotShotsClient({
        protocol: 'stream',
        stream: stream,
        maxPendingWriteBytes: 1000,
        errorHandler: err => refused.push(err.code || err.message)
      }, 'client');

      // Registered before hot-shots sees the backlog and listens itself.
      stream.once('drain', () => {
        passGracePeriod();
        stream.write('x'.repeat(2000));
        client.increment('in.a.new.burst');
        client.close(() => {
          assert.deepStrictEqual(refused, []);
          done();
        });
      });
      stream.write('x'.repeat(2000));
      client.increment('starts.the.grace.period');
    });

    it('reports a refused write as a queue drop, not a writer error', done => {
      const stream = new PassThrough();
      // Nothing reads from the stream, so writes accumulate in it.
      statsd = createHotShotsClient({
        protocol: 'stream',
        stream: stream,
        includeDatadogTelemetry: true
      }, 'client');

      const big = 'x'.repeat(64 * 1024);
      for (let i = 0; i < 40; i++) {
        statsd.increment(`${big}.${i}`);
      }

      // Refusals only begin once the socket has been over the cap for the grace
      // period, so that nothing refuses a burst at a healthy peer.
      setImmediate(() => {
        passGracePeriod();
        // Asserted outside the send callback, which has its throws contained.
        statsd.increment('one.past.the.cap', 1, err => setImmediate(() => {
          assert.ok(err, 'the send past the cap should fail');
          assert.strictEqual(err.code, constants.WRITE_QUEUE_FULL_CODE);
          // Observe the routing itself, not just that the code is listed in
          // REFUSED_CODES: handleCallback picks the counter, so asserting on the
          // constants alone would still pass if it picked the writer one.
          assert.ok(statsd.telemetry.packetsDroppedQueue > 0,
            'a refused write should count as a queue drop');
          assert.strictEqual(statsd.telemetry.packetsDroppedWriter, 0,
            'a refused write should not count as a writer error');
          assert.ok(statsd.telemetry.bytesDroppedQueue > 0,
            'the refused bytes should land in the queue-drop byte counter');
          done();
        }));
      });
    });

    it('logs a run of refused writes once, not once per metric, when there is no errorHandler', done => {
      const stream = new PassThrough();
      const emitted = { count: 0 };
      stream.on('error', () => {
        emitted.count++;
      });
      statsd = createHotShotsClient({ protocol: 'stream', stream: stream }, 'client');

      const originalConsoleError = console.error;
      const logged = [];
      console.error = msg => logged.push(String(msg));

      const big = 'x'.repeat(64 * 1024);
      for (let i = 0; i < 40; i++) {
        statsd.increment(`${big}.${i}`);
      }

      // Past the grace period, and with no callback, each refusal falls through
      // to the console fallback.
      setImmediate(() => {
        passGracePeriod();
        for (let i = 0; i < 1000; i++) {
          statsd.increment('refused.metric');
        }
        setTimeout(() => {
          console.error = originalConsoleError;
          assert.strictEqual(logged.length, 1,
            `the first refusal should be logged and the rest held back, saw ${logged.length}: ` +
            `${JSON.stringify(logged.slice(0, 3))}`);
          assert.strictEqual(emitted.count, 0,
            `a refusal must not be emitted on the caller's working stream, saw ${emitted.count}`);
          done();
        }, 50);
      });
    });

    it('logs one run of refusals for a stream that drains slowly throughout', done => {
      // Completes one write per event-loop turn, so older writes keep
      // succeeding while newer ones are refused. The backlog falls back under
      // the cap now and then, which starts a new grace period with no refusals.
      const stream = new Writable({
        highWaterMark: 1,
        write: (chunk, encoding, callback) => {
          setImmediate(callback);
        }
      });
      const client = createHotShotsClient({
        protocol: 'stream',
        stream: stream,
        maxPendingWriteBytes: 2000
      }, 'client');

      const originalConsoleError = console.error;
      const logged = [];
      console.error = msg => logged.push(String(msg));

      /**
       * Sends far more each turn than the one write a turn that drains.
       * @param {number} turnsLeft - the turns still to send on
       * @returns {void}
       */
      const sendEachTurn = turnsLeft => {
        skippedMs += constants.WRITE_QUEUE_GRACE_MS / 2;
        for (let i = 0; i < 50; i++) {
          client.increment('slow.metric');
        }
        if (turnsLeft > 0) {
          setImmediate(() => sendEachTurn(turnsLeft - 1));
          return;
        }
        client.close(() => {
          console.error = originalConsoleError;
          const refusals = logged.filter(msg => msg.includes('waiting to flush'));
          const summaries = logged.filter(msg => msg.includes('more sends'));
          assert.strictEqual(refusals.length, 1, `one refusal should be logged, saw ${refusals.length}`);
          assert.strictEqual(summaries.length, 1, `one summary should be logged, saw ${summaries.length}`);
          done();
        });
      };
      // Under REFUSAL_LOG_INTERVAL_MS in all, so only close logs a count.
      sendEachTurn(100);
    });

    it('logs a run of refused writes once when errorHandler makes multi-metric sends', done => {
      const stream = new PassThrough();
      const logged = [];
      const client = createHotShotsClient({
        protocol: 'stream',
        stream: stream,
        maxPendingWriteBytes: 1000,
        errorHandler: () => client.increment(['from.handler.a', 'from.handler.b'])
      }, 'client');
      const originalConsoleError = console.error;
      console.error = msg => logged.push(String(msg));

      client.increment('x'.repeat(64 * 1024));
      client.increment('starts.the.grace.period');
      setImmediate(() => {
        passGracePeriod();
        for (let i = 0; i < 20; i++) {
          client.increment('refused.metric');
        }
        setTimeout(() => {
          const refusals = logged.filter(msg => msg.includes('sent from inside errorHandler'));
          client.close(() => {
            console.error = originalConsoleError;
            assert.strictEqual(refusals.length, 1,
              `the handler's refused sends should be logged once, saw ${refusals.length}`);
            // Two sends from each of the handler's 20 calls, less the one logged.
            assert.ok(logged.some(msg => msg.includes('dropped 39 more sends')),
              `every refused send should be counted, saw ${JSON.stringify(logged)}`);
            done();
          });
        }, 50);
      });
    });

    it('logs a refusal that follows another failure in an array errorHandler sends', done => {
      const logged = [];
      const client = createHotShotsClient({
        protocol: 'stream',
        stream: new PassThrough(),
        errorHandler: () => client.increment(['write.fails', 'refused'])
      }, 'client');
      client.socket.send = (buf, callback) => {
        const error = String(buf).startsWith('refused') ?
          Object.assign(new Error('queue full'), { hotShotsCode: constants.WRITE_QUEUE_FULL_CODE }) :
          new Error('write failed');
        setImmediate(() => callback(error));
      };
      const originalConsoleError = console.error;
      console.error = msg => logged.push(String(msg));
      client.increment('start');
      setTimeout(() => {
        client.close(() => {
          console.error = originalConsoleError;
          assert.strictEqual(logged.filter(msg => msg.includes('write failed')).length, 1, JSON.stringify(logged));
          assert.strictEqual(logged.filter(msg => msg.includes('queue full')).length, 1, JSON.stringify(logged));
          done();
        });
      }, 50);
    });

    it('logs a refusal and a count every REFUSAL_LOG_INTERVAL_MS while a peer stays stalled', done => {
      const stream = new PassThrough();
      const logged = [];
      const client = createHotShotsClient({
        protocol: 'stream',
        stream: stream,
        maxPendingWriteBytes: 1000
      }, 'client');
      const originalConsoleError = console.error;
      console.error = msg => logged.push(String(msg));

      client.increment('x'.repeat(64 * 1024));
      client.increment('starts.the.grace.period');
      setImmediate(() => {
        passGracePeriod();
        for (let i = 0; i < 10; i++) {
          client.increment('refused.metric');
        }
        setTimeout(() => {
          skippedMs += constants.REFUSAL_LOG_INTERVAL_MS;
          for (let i = 0; i < 5; i++) {
            client.increment('refused.metric');
          }
          setTimeout(() => {
            const duringStall = logged.filter(msg => msg.includes('more sends'));
            client.close(() => {
              console.error = originalConsoleError;
              const summaries = logged.filter(msg => msg.includes('more sends'));
              assert.strictEqual(duringStall.length, 1,
                `one count should be logged during the stall, saw ${JSON.stringify(duringStall)}`);
              assert.ok(duringStall[0].includes('dropped 9 more'), duringStall[0]);
              assert.strictEqual(logged.filter(msg => msg.includes('waiting to flush')).length, 2,
                'the first refusal of each interval should be logged');
              assert.strictEqual(summaries.length, 2, 'close should log the rest');
              assert.ok(summaries[1].includes('dropped 4 more'), summaries[1]);
              done();
            });
          }, 50);
        }, 50);
      });
    });

    it('logs the count of held-back refusals when the client closes during the run', done => {
      const stream = new PassThrough();
      // eslint-disable-next-line no-empty-function
      stream.on('error', () => {});
      const client = createHotShotsClient({ protocol: 'stream', stream: stream }, 'client');

      const originalConsoleError = console.error;
      const logged = [];
      console.error = msg => logged.push(String(msg));

      const big = 'x'.repeat(64 * 1024);
      for (let i = 0; i < 40; i++) {
        client.increment(`${big}.${i}`);
      }

      // Refused past the grace period. The stream is never read, so no send
      // succeeds and the run only ends with close().
      setImmediate(() => {
        passGracePeriod();
        for (let i = 0; i < 1000; i++) {
          client.increment('refused.metric');
        }
        setTimeout(() => {
          client.close(() => {
            console.error = originalConsoleError;
            const summary = logged.filter(msg => msg.includes('more sends'));
            assert.strictEqual(summary.length, 1,
              `close should log one summary of the held-back refusals, saw ${JSON.stringify(logged)}`);
            assert.ok(summary[0].includes('999'),
              `the summary should count the held-back refusals, saw ${summary[0]}`);
            done();
          });
        }, 50);
      });
    });

    it('logs the count of refusals held back on a child when the parent closes', done => {
      const stream = new PassThrough();
      // eslint-disable-next-line no-empty-function
      stream.on('error', () => {});
      const client = createHotShotsClient({ protocol: 'stream', stream: stream }, 'client');
      const child = client.childClient({ prefix: 'child.' });

      const originalConsoleError = console.error;
      const logged = [];
      console.error = msg => logged.push(String(msg));

      const big = 'x'.repeat(64 * 1024);
      for (let i = 0; i < 40; i++) {
        child.increment(`${big}.${i}`);
      }

      setImmediate(() => {
        passGracePeriod();
        for (let i = 0; i < 1000; i++) {
          child.increment('refused.metric');
        }
        setTimeout(() => {
          client.close(() => {
            console.error = originalConsoleError;
            const summary = logged.filter(msg => msg.includes('more sends'));
            assert.strictEqual(summary.length, 1,
              'closing the parent should log one summary of the child\'s held-back refusals, ' +
              `saw ${JSON.stringify(logged)}`);
            assert.ok(summary[0].includes('999'),
              `the summary should count the held-back refusals, saw ${summary[0]}`);
            done();
          });
        }, 50);
      });
    });

    it('drains messagesInFlight back to zero after a burst of refused writes', done => {
      const stream = new PassThrough();
      statsd = createHotShotsClient({ protocol: 'stream', stream: stream }, 'client');

      const big = 'x'.repeat(64 * 1024);
      const state = { refused: 0 };
      /**
       * Sends a burst of oversized metrics, counting the refusals.
       * @param {number} count - how many to send
       * @returns {void}
       */
      const burst = count => {
        for (let i = 0; i < count; i++) {
          statsd.increment(`${big}.${i}`, 1, err => {
            if (err && err.code === constants.WRITE_QUEUE_FULL_CODE) {
              state.refused++;
            }
          });
        }
      };

      // The first burst puts the stream well past the cap. None of it is refused,
      // since the grace period starts with it.
      burst(200);

      // With nothing read from the stream by the end of the grace period, the
      // second burst is refused. The refusal path increments messagesInFlight in
      // sendMessage and decrements it only when failLater's deferred callback runs,
      // which is where a drift would live.
      setImmediate(() => {
        passGracePeriod();
        burst(200);

        // Start reading so the writes that did fit under the cap can flush and
        // call back too. Without this the counter stays pinned at however many
        // the stream is holding, and the assertion below could not tell that
        // from a real leak.
        stream.resume();

        setTimeout(() => {
          assert.ok(state.refused > 0, 'the second burst should have been refused past the cap');
          assert.strictEqual(statsd.messagesInFlight, 0,
            `every send should have called back exactly once, but ${statsd.messagesInFlight} are still counted in flight`);
          done();
        }, 200);
      });
    });
  });

  describe('close is bounded when a transport never completes the final flush', () => {
    it('completes a tcp close whose connect never finishes, instead of hanging forever', function (done) {
      // The guard waits FLUSH_TIMEOUT before giving up, so allow for it.
      this.timeout(constants.FLUSH_TIMEOUT + 5000);

      const reported = [];
      const { client } = createConnectingClient({
        maxBufferSize: 1024,
        bufferFlushInterval: 100000,
        tcpGracefulErrorHandling: false,
        errorHandler: err => {
          reported.push(err);
        }
      });

      // Buffered, so it is only handed to the never-connecting socket by
      // close()'s final flushQueue - whose write callback never fires.
      client.increment('buffered.metric');
      assert.ok(client.bufferHolder.length > 0, 'metric should be sitting in the buffer');

      const startedAt = Date.now();
      client.close(closeError => {
        const elapsed = Date.now() - startedAt;
        assert.ok(!closeError, `close should not fail, got ${closeError && closeError.message}`);
        assert.ok(elapsed >= constants.FLUSH_TIMEOUT,
          `close should wait out the flush budget, returned after ${elapsed}ms`);
        // Closing the socket then fails the write that never connected, but
        // that flush was already reported.
        assert.strictEqual(reported.length, 1,
          `giving up on the final flush should be reported once, saw ${reported.map(err => err.message)}`);
        assert.strictEqual(reported[0].code, constants.FLUSH_TIMEOUT_CODE);
        assert.strictEqual(reported[0].hotShotsCode, constants.FLUSH_TIMEOUT_CODE);
        done();
      });
    });
  });

  describe('close completes when the socket was already destroyed', () => {
    it('tcp: destroyed out of band before close()', function (done) {
      this.timeout(4000);
      const server = net.createServer(() => {}); // eslint-disable-line no-empty-function
      server.listen(0, '127.0.0.1', () => {
        const client = createHotShotsClient({
          protocol: 'tcp',
          host: '127.0.0.1',
          port: server.address().port,
          tcpGracefulErrorHandling: false,
          // eslint-disable-next-line no-empty-function
          errorHandler: () => {}
        }, 'client');

        setTimeout(() => {
          // Destroy the socket behind the client's back, then close normally.
          client.socket.close();
          server.close();

          const state = { calls: 0 };
          client.close(() => {
            state.calls++;
            // Give any real 'close' event a chance to arrive after the emulated
            // one, so a double-invocation would be caught.
            setTimeout(() => {
              assert.strictEqual(state.calls, 1,
                `close callback must fire exactly once, fired ${state.calls} times`);
              done();
            }, 100);
          });
        }, 100);
      });
    });

    it('stream: the application destroyed its own stream first', function (done) {
      this.timeout(4000);
      const stream = new PassThrough();
      const state = { calls: 0, appCloseEvents: 0 };
      // The application's own listener on the stream it owns.
      stream.on('close', () => {
        state.appCloseEvents++;
      });

      const client = createHotShotsClient({ protocol: 'stream', stream: stream }, 'client');

      // The owning application destroys the stream it handed us.
      stream.destroy();

      setTimeout(() => {
        assert.strictEqual(state.appCloseEvents, 1,
          'the stream should have emitted its own close exactly once by now');

        client.close(() => {
          state.calls++;
          setTimeout(() => {
            assert.strictEqual(state.calls, 1,
              `close callback must fire exactly once, fired ${state.calls} times`);
            // The client must not synthesize a second 'close' on a stream it
            // does not own: the application's listeners would run again.
            assert.strictEqual(state.appCloseEvents, 1,
              `close() must not re-emit 'close' on the caller's stream, saw ${state.appCloseEvents} events`);
            done();
          }, 100);
        });
      }, 50);
    });
  });

  describe('synchronous failure paths do not recurse', () => {
    /**
     * Drives a client whose sends always fail with a send callback that sends
     * again, and asserts the stack stays flat instead of growing per resend.
     * @param {Object} opts - createHotShotsClient options
     * @param {Function} breakClient - puts the client into its always-fails state
     * @param {Function} done - mocha callback
     * @returns {void}
     */
    const assertNoRecursion = (opts, breakClient, done) => {
      const originalStackLimit = Error.stackTraceLimit;
      // Raised so the depth measurement is not truncated at the default 10.
      Error.stackTraceLimit = Infinity;

      const state = { calls: 0, maxDepth: 0 };
      const client = createHotShotsClient(opts, 'client');
      statsd = client;

      // Against an always-fails path this has no terminating condition, so each
      // failure must land on a fresh tick.
      const onSent = err => {
        if (!err) {
          done(new Error('every send should fail'));
          return;
        }
        state.calls++;
        state.maxDepth = Math.max(state.maxDepth, new Error().stack.split('\n').length);
        if (state.calls < 2000) {
          client.increment('resend', 1, 1, [], onSent);
          return;
        }
        Error.stackTraceLimit = originalStackLimit;
        assert.ok(state.maxDepth < 100,
          `failures must not stack: reached ${state.maxDepth} frames after ${state.calls} resends`);
        // close() works here even though breakClient destroyed the socket
        // directly: the transport emulates the 'close' event its already-
        // destroyed socket will not re-emit.
        statsd = null;
        client.close(() => done());
      };

      breakClient(client, () => client.increment('first', 1, 1, [], onSent));
    };

    it('tcp: a destroyed socket', done => {
      // eslint-disable-next-line no-empty-function
      const server = net.createServer(() => {});
      server.listen(0, '127.0.0.1', () => {
        assertNoRecursion(
          { protocol: 'tcp', host: '127.0.0.1', port: server.address().port, tcpGracefulErrorHandling: false },
          (client, go) => {
            client.socket.close();
            server.close();
            go();
          },
          done);
      });
    });

    it('stream: a destroyed stream', done => {
      const stream = new PassThrough();
      assertNoRecursion(
        { protocol: 'stream', stream: stream },
        (client, go) => {
          stream.destroy();
          go();
        },
        done);
    });

    it('udp without cacheDns: a closed socket throwing synchronously', done => {
      assertNoRecursion(
        { host: '127.0.0.1', port: 8125 },
        (client, go) => {
          client.socket.close();
          go();
        },
        done);
    });
  });
});
