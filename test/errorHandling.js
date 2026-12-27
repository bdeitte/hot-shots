const assert = require('assert');
const process = require('process');
const path = require('path');
const helpers = require('./helpers/helpers.js');
const { EventEmitter } = require('events');
const net = require('net');
const sinon = require('sinon');
const { PassThrough } = require('stream');

/**
 * Create an internal error with a code and message.
 */
function internalError(code, msg) {
  const e = new Error(msg);
  e.code = code;
  return e;
}

/**
 * Closes a child client only if it sends on a socket of its own rather than
 * its parent's, then calls back. Lets a test assert after the child's socket
 * is closed without closing the parent's socket, which afterEach closes
 * through the parent. Closing that socket here as well would close it twice.
 * @param {Object} child - the child client
 * @param {Object} parent - the client the child was created from
 * @param {Function} callback - called once the child's own socket is closed
 * @returns {void}
 */
function closeOwnSocket(child, parent, callback) {
  if (child.socket === parent.socket) {
    callback();
  } else {
    child.close(() => callback());
  }
}

const closeAll = helpers.closeAll;
const testTypes = helpers.testTypes;
const createServer = helpers.createServer;
const createHotShotsClient = helpers.createHotShotsClient;

describe('#errorHandling', () => {
  let server;
  let statsd;
  let ignoreErrors;
  let clock;

  afterEach(done => {
    if (clock) {
      clock.restore();
      clock = null;
    }
    closeAll(server, statsd, ignoreErrors, () => {
      ignoreErrors = false;
      server = null;
      statsd = null;
      done();
    });
  });

  // we have some tests first outside of the normal testTypes() setup as we want to
  // test with a broken server, which is just set up with tcp

  it('should use errorHandler when server is broken and using buffers', done => {
    // sometimes two errors show up, one with the initial connection
    let seenError = false;

    server = createServer('tcp_broken', opts => {
      statsd = createHotShotsClient(Object.assign(opts, {
        protocol: 'tcp',
        maxBufferSize: 1,
        errorHandler(err) {
          assert.ok(err);
          if (! seenError) {
            seenError = true;
            // do not wait on closing the broken statsd connection
            statsd = null;
            done();
          }
        }
      }), 'client');
      setTimeout(() => {
        // give a small delay to ensure errorHandler is setup
        statsd.increment('a', 42, null);
      }, 50);
      server.on('metrics', () => {
        assert.ok(false);
      });
    });
  });

  it('should contain an errorHandler that throws while the constructor reports a bad protocol', () => {
    // The constructor reports an unsupported protocol through errorHandler
    // rather than throwing. A handler that throws from there must not turn a
    // misconfiguration into an exception out of `new StatsD(...)`.
    const originalConsoleError = console.error;
    const logged = [];
    console.error = msg => logged.push(String(msg));

    let client;
    try {
      assert.doesNotThrow(() => {
        client = createHotShotsClient({
          protocol: 'invalid-protocol',
          errorHandler() {
            throw new Error('handler boom');
          }
        }, 'client');
      });
    } finally {
      console.error = originalConsoleError;
    }

    const contained = logged.filter(msg => msg.includes('handler boom'));
    assert.strictEqual(contained.length, 1,
      `the throw should be reported once with console.error, saw ${JSON.stringify(logged)}`);
    if (client) {
      client.close(() => { /* no socket was ever created */ });
    }
  });

  it('should contain an errorHandler that throws on the send-failure path', done => {
    // This is the single-send failure path, where hot-shots calls errorHandler
    // itself from inside the transport's write callback. Without containment
    // the throw escapes as an uncaught exception and ends the process. The
    // stream here reports a write failure without emitting 'error', so only
    // that path is under test.
    const originalConsoleError = console.error;
    const logged = [];
    console.error = msg => logged.push(String(msg));

    const stream = new EventEmitter();
    stream.destroyed = false;
    stream.write = (chunk, writeCallback) => {
      setImmediate(() => writeCallback(new Error('write failed')));
      return true;
    };
    stream.destroy = () => {
      stream.destroyed = true;
      setImmediate(() => stream.emit('close'));
    };

    statsd = createHotShotsClient({
      protocol: 'stream',
      stream: stream,
      errorHandler() {
        throw new Error('handler boom');
      }
    }, 'client');

    statsd.increment('a');

    setTimeout(() => {
      console.error = originalConsoleError;
      const contained = logged.filter(msg => msg.includes('handler boom'));
      assert.strictEqual(contained.length, 1,
        `the throw should be reported once with console.error, saw ${JSON.stringify(logged)}`);
      done();
    }, 50);
  });

  it('should contain an errorHandler that throws on the multi-message send-failure path', done => {
    // An array of stats sends one message each, and their shared callback
    // calls errorHandler itself from inside the transport's write callback.
    const originalConsoleError = console.error;
    const logged = [];
    console.error = msg => logged.push(String(msg));

    const stream = new EventEmitter();
    stream.destroyed = false;
    stream.write = (chunk, writeCallback) => {
      setImmediate(() => writeCallback(new Error('write failed')));
      return true;
    };
    stream.destroy = () => {
      stream.destroyed = true;
      setImmediate(() => stream.emit('close'));
    };

    statsd = createHotShotsClient({
      protocol: 'stream',
      stream: stream,
      errorHandler() {
        throw new Error('handler boom');
      }
    }, 'client');

    statsd.increment(['a', 'b']);

    setTimeout(() => {
      console.error = originalConsoleError;
      const contained = logged.filter(msg => msg.includes('handler boom'));
      assert.strictEqual(contained.length, 1,
        `the throw should be reported once with console.error, saw ${JSON.stringify(logged)}`);
      done();
    }, 50);
  });

  it('should contain an errorHandler that throws on a cached DNS error', done => {
    statsd = createHotShotsClient({
      host: '127.0.0.1',
      port: 8125,
      errorHandler() {
        throw new Error('handler boom');
      }
    }, 'client');
    statsd.dnsError = new Error('cached dns failure');

    const originalConsoleError = console.error;
    const logged = [];
    console.error = msg => logged.push(String(msg));
    try {
      assert.doesNotThrow(() => statsd.increment('a'));
    } finally {
      console.error = originalConsoleError;
      statsd.dnsError = undefined;
    }

    const contained = logged.filter(msg => msg.includes('handler boom'));
    assert.strictEqual(contained.length, 1,
      `the throw should be reported once with console.error, saw ${JSON.stringify(logged)}`);
    done();
  });

  it('should contain an errorHandler that throws on the socket error event', done => {
    // hot-shots registers errorHandler as the socket's 'error' listener, so a
    // throw there escapes through EventEmitter.emit and ends the process.
    statsd = createHotShotsClient({
      host: '127.0.0.1',
      port: 8125,
      errorHandler() {
        throw new Error('listener boom');
      }
    }, 'client');

    const originalConsoleError = console.error;
    const logged = [];
    console.error = msg => logged.push(String(msg));
    // Restored in a finally: an uncontained throw comes out of this emit, and
    // would otherwise leave console.error stubbed for the rest of the run.
    try {
      statsd.socket.emit('error', new Error('socket blew up'));
    } finally {
      console.error = originalConsoleError;
    }

    const contained = logged.filter(msg => msg.includes('listener boom'));
    assert.strictEqual(contained.length, 1,
      `the throw should be reported once with console.error, saw ${JSON.stringify(logged)}`);
    done();
  });

  it('should contain an errorHandler that throws when socket replacement fails', done => {
    // Two calls on this path, both previously bare: createTransport reports the
    // creation failure, then protocolErrorHandler reports that it could not
    // replace the socket. Both run inside a socket 'error' emit.
    const originalConsoleError = console.error;
    const originalConnect = net.connect;
    const logged = [];

    server = createServer('tcp', opts => {
      statsd = createHotShotsClient(Object.assign(opts, {
        protocol: 'tcp',
        errorHandler() {
          throw new Error('replacement boom');
        }
      }), 'client');

      setTimeout(() => {
        // Old enough to clear the graceful-restart rate limit.
        statsd.socket.createdAt = Date.now() - 60000;
        console.error = msg => logged.push(String(msg));
        // Make the replacement transport fail to build.
        net.connect = () => {
          throw new Error('connect refused');
        };
        // Restored in a finally: an uncontained throw comes out of this emit,
        // and would otherwise leave both stubs in place for the rest of the run.
        try {
          statsd.socket.emit('error', internalError(badTCPConnectionCode(), 'bad connection'));
        } finally {
          net.connect = originalConnect;
          console.error = originalConsoleError;
        }
        // The replacement failed, so protocolErrorHandler returned with the
        // original socket still in place and the client closes normally.
        ignoreErrors = true;
        const contained = logged.filter(msg => msg.includes('replacement boom'));
        assert.ok(contained.length >= 1,
          `the throws should be reported with console.error, saw ${JSON.stringify(logged)}`);
        done();
      }, 20);
    });
  });

  it('should close cleanly when errorHandler is assigned after construction', done => {
    const client = createHotShotsClient({ host: '127.0.0.1', port: 8125 }, 'client');
    // eslint-disable-next-line no-empty-function
    client.errorHandler = () => {};
    // This test closes the client itself.
    statsd = null;
    client.close(err => {
      assert.ok(!err, `close should not fail, got ${err && err.message}`);
      done();
    });
  });

  it('should replace a tcp socket when errorHandler is assigned after construction', done => {
    server = createServer('tcp', opts => {
      statsd = createHotShotsClient(Object.assign(opts, { protocol: 'tcp' }), 'client');
      const seen = [];
      statsd.errorHandler = err => seen.push(err.message);
      setTimeout(() => {
        const initialSocket = statsd.socket;
        // Old enough to clear the graceful-restart rate limit.
        initialSocket.createdAt = Date.now() - 60000;
        // ECONNRESET is a replaceable tcp error on every platform, including
        // Windows, where badTCPConnectionCode() has no mapping.
        initialSocket.emit('error', internalError('ECONNRESET', 'bad connection'));
        statsd.socket.emit('error', new Error('after replacement'));
        ignoreErrors = true;
        assert.notStrictEqual(statsd.socket, initialSocket, 'the socket should have been replaced');
        assert.ok(seen.includes('after replacement'),
          `errorHandler should see errors on the new socket, saw ${JSON.stringify(seen)}`);
        done();
      }, 20);
    });
  });

  it('should route socket errors to an errorHandler assigned after construction', done => {
    statsd = createHotShotsClient({ host: '127.0.0.1', port: 8125 }, 'client');
    const seen = [];
    statsd.errorHandler = err => seen.push(err.message);
    statsd.socket.emit('error', new Error('late handler'));
    assert.deepStrictEqual(seen, ['late handler']);
    done();
  });

  it('should detach the socket listener when a late errorHandler is removed', done => {
    const originalConsoleError = console.error;
    const logged = [];
    statsd = createHotShotsClient({ host: '127.0.0.1', port: 8125 }, 'client');
    const seen = [];
    statsd.errorHandler = err => seen.push(err.message);
    statsd.errorHandler = undefined;
    console.error = msg => logged.push(String(msg));
    try {
      statsd.socket.emit('error', new Error('handler gone'));
    } finally {
      console.error = originalConsoleError;
    }
    // Back to the state of a client built without an errorHandler: only the
    // transport's default debug listener remains.
    assert.deepStrictEqual(seen, [], 'the removed handler must not be called');
    assert.deepStrictEqual(logged, [], `nothing should be logged, saw ${JSON.stringify(logged)}`);
    done();
  });

  it('should not attach the listener twice to a socket that cannot remove listeners', done => {
    statsd = createHotShotsClient({ host: '127.0.0.1', port: 8125 }, 'client');
    const realSocket = statsd.socket;
    // A minimal transport, as a caller-supplied one may be: on() but no
    // removeListener(), so clearing the handler cannot take the listener off.
    const listeners = [];
    statsd.socket = {
      on: (event, fn) => {
        if (event === 'error') {
          listeners.push(fn);
        }
      },
      emit: (event, err) => listeners.forEach(fn => fn(err)),
      send: (buf, callback) => callback(),
      close: () => {} // eslint-disable-line no-empty-function
    };
    const seen = [];
    const handler = err => seen.push(err.message);
    statsd.errorHandler = handler;
    statsd.errorHandler = undefined;
    statsd.errorHandler = handler;
    statsd.socket.emit('error', new Error('once'));
    statsd.socket = realSocket;
    assert.deepStrictEqual(seen, ['once'], 'the handler must be called once per error');
    done();
  });

  it('should attach a late errorHandler to a socket that sendMessage recreates', done => {
    server = createServer('tcp', opts => {
      statsd = createHotShotsClient(Object.assign(opts, { protocol: 'tcp' }), 'client');
      statsd.socket.close();
      statsd.socket = null;
      const seen = [];
      // Assigned while there is no socket, so the setter has nothing to attach to.
      statsd.errorHandler = err => seen.push(err.message);
      // This send finds the socket missing: it recreates it, and still fails.
      statsd.increment('recreate.socket');
      assert.ok(statsd.socket, 'sendMessage should have recreated the socket');
      statsd.socket.emit('error', new Error('on the recreated socket'));
      ignoreErrors = true;
      assert.ok(seen.includes('on the recreated socket'),
        `errorHandler should see errors on the recreated socket, saw ${JSON.stringify(seen)}`);
      done();
    });
  });

  it('should attach an inherited errorHandler to a socket a child creates for itself', done => {
    server = createServer('tcp', opts => {
      const seen = [];
      statsd = createHotShotsClient(Object.assign(opts, {
        protocol: 'tcp',
        errorHandler: err => seen.push(err.message)
      }), 'client');
      // A parent left without a socket, as after a failed transport creation.
      // A child built now creates a socket of its own, and inherits the
      // handler through the getter rather than through its own options.
      statsd.socket.close();
      statsd.socket = null;
      const child = statsd.childClient();
      assert.ok(child.socket, 'the child should have created its own socket');
      child.socket.emit('error', new Error('on the child socket'));
      ignoreErrors = true;
      // Closed before asserting, so a failure does not leave the child's
      // connection holding the server open.
      child.close(() => {
        try {
          assert.ok(seen.includes('on the child socket'),
            `the inherited errorHandler should see errors on the child socket, saw ${JSON.stringify(seen)}`);
          done();
        } catch (assertErr) {
          done(assertErr);
        }
      });
    });
  });

  it('should route errors on a socket a child creates while sending to an errorHandler the parent gains later', done => {
    const originalConnect = net.connect;
    const originalConsoleError = console.error;
    server = createServer('tcp', opts => {
      const seen = [];
      statsd = createHotShotsClient(Object.assign(opts, { protocol: 'tcp' }), 'client');
      statsd.socket.close();
      statsd.socket = null;
      // A child whose own socket could not be created either, as with an
      // agent that is not up yet.
      let child;
      net.connect = () => {
        throw new Error('connect refused');
      };
      console.error = () => {}; // eslint-disable-line no-empty-function
      try {
        child = statsd.childClient();
      } finally {
        net.connect = originalConnect;
        console.error = originalConsoleError;
      }
      assert.strictEqual(child.socket, null, 'the child should have no socket yet');
      // This send finds the socket missing and creates it.
      child.increment('recreate.socket', () => {
        assert.ok(child.socket, 'sendMessage should have created the child\'s socket');
        statsd.errorHandler = err => seen.push(err.message);
        child.socket.emit('error', new Error('on the child socket'));
        ignoreErrors = true;
        child.close(() => {
          try {
            assert.ok(seen.includes('on the child socket'),
              `the later parent errorHandler should see the child socket error, saw ${JSON.stringify(seen)}`);
            done();
          } catch (assertErr) {
            done(assertErr);
          }
        });
      });
    });
  });

  describe('a socket that cannot be recreated for a send', () => {
    const originalConnect = net.connect;
    const originalConsoleError = console.error;

    afterEach(() => {
      net.connect = originalConnect;
      console.error = originalConsoleError;
    });

    /**
     * Sends on a tcp client that has lost its socket and cannot build another,
     * and returns what console.error was given during that send.
     * @param {Object} opts - the client options
     * @returns {Array} the logged messages
     */
    const sendWithoutSocket = opts => {
      statsd = createHotShotsClient(Object.assign(opts, { protocol: 'tcp' }), 'client');
      statsd.socket.close();
      statsd.socket = null;
      const logged = [];
      net.connect = () => {
        throw new Error('connect refused');
      };
      console.error = msg => logged.push(String(msg));
      try {
        assert.doesNotThrow(() => statsd.increment('no.socket'));
      } finally {
        net.connect = originalConnect;
        console.error = originalConsoleError;
      }
      return logged;
    };

    it('should log the failure when there is no errorHandler', done => {
      server = createServer('tcp', opts => {
        const logged = sendWithoutSocket(opts);
        const lines = logged.filter(msg => msg.includes('Socket not created properly'));
        assert.strictEqual(lines.length, 1, `the failure should be logged once, saw ${JSON.stringify(logged)}`);
        done();
      });
    });

    it('should contain an errorHandler that throws', done => {
      server = createServer('tcp', opts => {
        const logged = sendWithoutSocket(Object.assign(opts, {
          errorHandler(err) {
            throw new Error(`handler boom for ${err.message}`);
          }
        }));
        const contained = logged.filter(msg => msg.includes('handler boom for Socket not created properly'));
        assert.strictEqual(contained.length, 1,
          `the throw should be reported once with console.error, saw ${JSON.stringify(logged)}`);
        done();
      });
    });

    [
      { protocol: 'tcp', limitOption: 'tcpGracefulRestartRateLimit' },
      { protocol: 'uds', limitOption: 'udsGracefulRestartRateLimit' }
    ].forEach(({ protocol, limitOption }) => {
      it(`should wait out the rate limit between failed attempts to create a ${protocol} socket`, done => {
        clock = sinon.useFakeTimers({ toFake: ['Date'] });
        let seen = [];
        net.connect = () => {
          throw new Error('connect refused');
        };
        const client = createHotShotsClient({
          protocol: protocol,
          path: '/nonexistent/hot-shots-test.sock',
          [limitOption]: 4000,
          maxBufferSize: 0,
          errorHandler: err => seen.push(err.message)
        }, 'client');
        // Drops the failure of the attempt made by the constructor.
        seen = [];
        const attempts = [];
        /**
         * Sends five metrics, then notes how many attempts have failed so far.
         * @returns {void}
         */
        const sendFive = () => {
          for (let i = 0; i < 5; i++) {
            client.increment('no.socket');
          }
          attempts.push(seen.filter(msg => !msg.includes('Socket not created properly')).length);
        };
        sendFive();
        clock.tick(3999);
        sendFive();
        clock.tick(1);
        sendFive();
        const failedSends = seen.filter(msg => msg.includes('Socket not created properly')).length;
        client.close(() => {
          assert.deepStrictEqual(attempts, [1, 1, 2], 'there should be one attempt per rate limit');
          assert.strictEqual(failedSends, 15, 'every failed send should still be reported');
          done();
        });
      });
    });

    it('should create the socket on a send after the rate limit has passed', done => {
      server = createServer('tcp', opts => {
        clock = sinon.useFakeTimers({ toFake: ['Date'] });
        sendWithoutSocket(opts);
        // The server can be reached again from here on.
        console.error = () => {}; // eslint-disable-line no-empty-function
        statsd.increment('inside.limit');
        const insideLimit = statsd.socket;
        clock.tick(1000);
        statsd.increment('after.limit');
        assert.strictEqual(insideLimit, null, 'the socket should not be created inside the rate limit');
        assert.ok(statsd.socket, 'the socket should be created once the rate limit has passed');
        done();
      });
    });

    it('should create the socket on a send after the clock is set back', done => {
      server = createServer('tcp', opts => {
        clock = sinon.useFakeTimers({ now: 7200000, toFake: ['Date'] });
        sendWithoutSocket(opts);
        // The server can be reached again from here on.
        clock.setSystemTime(3600000);
        console.error = () => {}; // eslint-disable-line no-empty-function
        statsd.increment('after.clock.change');
        assert.ok(statsd.socket, 'the socket should be created without waiting for the clock to catch up');
        done();
      });
    });
  });

  it('should log the failure of a multi-metric send with no callback or errorHandler', done => {
    const stream = new PassThrough();
    stream.destroy();
    const client = createHotShotsClient({ protocol: 'stream', stream: stream }, 'client');
    const originalConsoleError = console.error;
    const logged = [];
    console.error = msg => logged.push(String(msg));
    client.increment(['one', 'two']);
    setTimeout(() => {
      console.error = originalConsoleError;
      client.close(() => {
        assert.strictEqual(logged.length, 2, `each failed metric should be logged, saw ${JSON.stringify(logged)}`);
        logged.forEach(msg => assert.ok(msg.includes('Stream is destroyed'), msg));
        done();
      });
    }, 20);
  });

  it('should log every metric of a multi-metric send rather than throw when dnsError is set', done => {
    const client = createHotShotsClient({ host: '127.0.0.1', port: 8125 }, 'client');
    const originalConsoleError = console.error;
    const logged = [];
    client.dnsError = new Error('dns boom');
    console.error = msg => logged.push(String(msg));
    let thrown = null;
    try {
      client.increment(['one', 'two']);
    } catch (err) {
      thrown = err;
    }
    setTimeout(() => {
      console.error = originalConsoleError;
      client.dnsError = null;
      client.close(() => {
        assert.strictEqual(thrown, null, `the send should not throw, threw ${thrown}`);
        assert.strictEqual(logged.length, 2, `each failed metric should be logged, saw ${JSON.stringify(logged)}`);
        logged.forEach(msg => assert.ok(msg.includes('dns boom'), msg));
        done();
      });
    }, 20);
  });

  it('should fall back to the parent errorHandler on a child\'s own socket once the child clears its own', done => {
    server = createServer('tcp', opts => {
      const seen = [];
      statsd = createHotShotsClient(Object.assign(opts, {
        protocol: 'tcp',
        errorHandler: err => seen.push(`parent: ${err.message}`)
      }), 'client');
      statsd.socket.close();
      statsd.socket = null;
      const child = statsd.childClient({ errorHandler: err => seen.push(`child: ${err.message}`) });
      // Clearing falls back to the parent's handler, so the listener on the
      // child's own socket must stay in place for it.
      child.errorHandler = null;
      child.socket.emit('error', new Error('on the child socket'));
      ignoreErrors = true;
      child.close(() => {
        try {
          assert.deepStrictEqual(seen, ['parent: on the child socket'],
            `the parent errorHandler should see the child socket error, saw ${JSON.stringify(seen)}`);
          done();
        } catch (assertErr) {
          done(assertErr);
        }
      });
    });
  });

  it('should route a child\'s own socket errors to an errorHandler the parent gains later', done => {
    server = createServer('tcp', opts => {
      const seen = [];
      statsd = createHotShotsClient(Object.assign(opts, { protocol: 'tcp' }), 'client');
      statsd.socket.close();
      statsd.socket = null;
      const child = statsd.childClient();
      // Nothing to attach for at creation. The child's own socket keeps a
      // listener anyway, which reads whatever handler the parent has later.
      statsd.errorHandler = err => seen.push(err.message);
      child.socket.emit('error', new Error('on the child socket'));
      ignoreErrors = true;
      child.close(() => {
        try {
          assert.ok(seen.includes('on the child socket'),
            `the later parent errorHandler should see the child socket error, saw ${JSON.stringify(seen)}`);
          done();
        } catch (assertErr) {
          done(assertErr);
        }
      });
    });
  });

  it('should log errors on a child\'s own socket once the child clears errorHandler', done => {
    server = createServer('tcp', opts => {
      statsd = createHotShotsClient(Object.assign(opts, { protocol: 'tcp' }), 'client');
      // A parent left without a socket, so the child builds one of its own.
      statsd.socket.close();
      statsd.socket = null;
      let childCalls = 0;
      const child = statsd.childClient({ errorHandler: () => { childCalls++; } });
      const childSocket = child.socket;
      child.errorHandler = undefined;
      const originalConsoleError = console.error;
      const logged = [];
      console.error = msg => logged.push(String(msg));
      try {
        childSocket.emit('error', new Error('after clearing'));
      } finally {
        console.error = originalConsoleError;
      }
      ignoreErrors = true;
      child.close(() => {
        try {
          assert.strictEqual(childCalls, 0, 'the cleared handler must not be called');
          // Neither the child nor its parent has a handler, and nothing else on
          // the child's socket reports, so the listener stays and logs.
          const lines = logged.filter(msg => msg.includes('after clearing'));
          assert.strictEqual(lines.length, 1, `the error should be logged once, saw ${JSON.stringify(logged)}`);
          done();
        } catch (assertErr) {
          done(assertErr);
        }
      });
    });
  });

  it('should reattach a child errorHandler to its own socket when the handler is restored', done => {
    server = createServer('tcp', opts => {
      statsd = createHotShotsClient(Object.assign(opts, { protocol: 'tcp' }), 'client');
      statsd.socket.close();
      statsd.socket = null;
      const child = statsd.childClient({});
      const childSocket = child.socket;
      const seen = [];
      // Assigned only after the child built its own socket.
      child.errorHandler = err => seen.push(err.message);
      childSocket.emit('error', new Error('late on child socket'));
      // Clearing and restoring must reattach too.
      child.errorHandler = undefined;
      child.errorHandler = err => seen.push(err.message);
      childSocket.emit('error', new Error('restored on child socket'));
      ignoreErrors = true;
      child.close(() => {
        try {
          assert.deepStrictEqual(seen, ['late on child socket', 'restored on child socket']);
          done();
        } catch (assertErr) {
          done(assertErr);
        }
      });
    });
  });

  it('should replace a child\'s own socket on a socket-level error', done => {
    server = createServer('tcp', opts => {
      statsd = createHotShotsClient(Object.assign(opts, { protocol: 'tcp' }), 'client');
      statsd.socket.close();
      statsd.socket = null;
      const child = statsd.childClient({ errorHandler() {} }); // eslint-disable-line no-empty-function
      const childSocket = child.socket;
      // Old enough to clear the graceful-restart rate limit.
      childSocket.createdAt = Date.now() - 60000;
      // An error the socket itself emits, not one from a send callback.
      childSocket.emit('error', internalError('ECONNRESET', 'reset on the child socket'));
      ignoreErrors = true;
      const replaced = child.socket;
      child.close(() => {
        try {
          assert.notStrictEqual(replaced, childSocket, 'the child\'s own socket should be replaced on its error');
          assert.strictEqual(statsd.socket, null, 'the parent should be left without a socket');
          done();
        } catch (assertErr) {
          done(assertErr);
        }
      });
    });
  });

  it('should have the parent replace and close the shared socket when a child\'s send on it fails', done => {
    server = createServer('tcp', opts => {
      statsd = createHotShotsClient(Object.assign(opts, {
        protocol: 'tcp',
        errorHandler() {} // eslint-disable-line no-empty-function
      }), 'client');
      // Inherits the parent's errorHandler, so its send failure is the one that
      // triggers a replacement.
      const child = statsd.childClient({});
      const sibling = statsd.childClient({});
      setTimeout(() => {
        const sharedSocket = statsd.socket;
        sharedSocket.createdAt = Date.now() - 60000;
        sharedSocket.send = (buf, callback) => setImmediate(() => callback({ code: 'ECONNRESET' }));
        child.increment('replace.me', () => {
          ignoreErrors = true;
          const parentReplaced = statsd.socket !== sharedSocket;
          const childrenFollow = child.socket === statsd.socket && sibling.socket === statsd.socket;
          statsd.close(() => {
            statsd = null;
            try {
              assert.ok(parentReplaced, 'the parent should have replaced the shared socket');
              assert.ok(childrenFollow, 'the child and its sibling should send on the parent\'s replacement');
              assert.ok(sharedSocket.isSocketClosed(), 'the broken shared socket should be closed, not left open');
              done();
            } catch (assertErr) {
              done(assertErr);
            }
          });
        });
      }, 20);
    });
  });

  describe('a replaced tcp socket with no errorHandler', () => {
    let originalConsoleError;
    let logged;

    beforeEach(() => {
      originalConsoleError = console.error;
      logged = [];
    });

    afterEach(() => {
      console.error = originalConsoleError;
    });

    /**
     * Builds a tcp client with no errorHandler and replaces its socket once,
     * then starts capturing console.error.
     * @param {Object} opts - the server options
     * @returns {void}
     */
    const createReplacedClient = opts => {
      statsd = createHotShotsClient(Object.assign(opts, { protocol: 'tcp', closingFlushInterval: 5 }), 'client');
      const initialSocket = statsd.socket;
      initialSocket.createdAt = Date.now() - 60000;
      initialSocket.emit('error', internalError('ECONNRESET', 'bad connection'));
      assert.notStrictEqual(statsd.socket, initialSocket, 'the socket should have been replaced');
      console.error = msg => logged.push(String(msg));
    };

    it('should log a failed send once', done => {
      server = createServer('tcp', opts => {
        setTimeout(() => {
          createReplacedClient(opts);
          statsd.socket.send = (buf, callback) => setImmediate(() => callback(new Error('write failed')));
          statsd.increment('fails');
          setTimeout(() => {
            console.error = originalConsoleError;
            ignoreErrors = true;
            const lines = logged.filter(msg => msg.includes('write failed'));
            assert.strictEqual(lines.length, 1, `the failure should be logged once, saw ${JSON.stringify(logged)}`);
            done();
          }, 20);
        }, 20);
      });
    });

    it('should log a close error once', done => {
      server = createServer('tcp', opts => {
        setTimeout(() => {
          createReplacedClient(opts);
          const socket = statsd.socket;
          const realClose = socket.close;
          socket.close = () => {
            socket.emit('error', new Error('close failed'));
            realClose();
          };
          statsd.close();
          statsd = null;
          setTimeout(() => {
            console.error = originalConsoleError;
            const lines = logged.filter(msg => msg.includes('close failed'));
            assert.strictEqual(lines.length, 1, `the failure should be logged once, saw ${JSON.stringify(logged)}`);
            done();
          }, 100);
        }, 20);
      });
    });

    it('should log a child\'s failed send once', done => {
      server = createServer('tcp', opts => {
        setTimeout(() => {
          createReplacedClient(opts);
          // Created on the replacement socket, which carries the parent's
          // fallback listener.
          const child = statsd.childClient();
          statsd.socket.send = (buf, callback) => setImmediate(() => callback(new Error('write failed')));
          child.increment('fails');
          setTimeout(() => {
            console.error = originalConsoleError;
            ignoreErrors = true;
            const lines = logged.filter(msg => msg.includes('write failed'));
            assert.strictEqual(lines.length, 1, `the failure should be logged once, saw ${JSON.stringify(logged)}`);
            done();
          }, 20);
        }, 20);
      });
    });

    it('should log a child\'s close error once', done => {
      server = createServer('tcp', opts => {
        setTimeout(() => {
          createReplacedClient(opts);
          const child = statsd.childClient();
          const socket = statsd.socket;
          const realClose = socket.close;
          socket.close = () => {
            socket.emit('error', new Error('close failed'));
            realClose();
          };
          child.close();
          ignoreErrors = true;
          setTimeout(() => {
            console.error = originalConsoleError;
            socket.close = realClose;
            const lines = logged.filter(msg => msg.includes('close failed'));
            assert.strictEqual(lines.length, 1, `the failure should be logged once, saw ${JSON.stringify(logged)}`);
            done();
          }, 100);
        }, 20);
      });
    });
  });

  it('should not also log replacement socket errors once an errorHandler is assigned', done => {
    server = createServer('tcp', opts => {
      statsd = createHotShotsClient(Object.assign(opts, { protocol: 'tcp' }), 'client');
      setTimeout(() => {
        const initialSocket = statsd.socket;
        initialSocket.createdAt = Date.now() - 60000;
        const originalConsoleError = console.error;
        const logged = [];
        console.error = msg => logged.push(String(msg));
        const seen = [];
        try {
          // Replaced while there is no errorHandler.
          initialSocket.emit('error', internalError('ECONNRESET', 'bad connection'));
          assert.notStrictEqual(statsd.socket, initialSocket, 'the socket should have been replaced');
          statsd.errorHandler = err => seen.push(err.message);
          statsd.socket.emit('error', new Error('after assignment'));
        } finally {
          console.error = originalConsoleError;
        }
        ignoreErrors = true;
        assert.deepStrictEqual(seen, ['after assignment']);
        assert.ok(!logged.some(msg => msg.includes('after assignment')),
          `the error should reach only the handler, saw ${JSON.stringify(logged)}`);
        done();
      }, 20);
    });
  });

  it('should keep logging replacement socket errors after a late errorHandler is cleared', done => {
    server = createServer('tcp', opts => {
      statsd = createHotShotsClient(Object.assign(opts, { protocol: 'tcp' }), 'client');
      setTimeout(() => {
        const initialSocket = statsd.socket;
        initialSocket.createdAt = Date.now() - 60000;
        initialSocket.emit('error', internalError('ECONNRESET', 'bad connection'));
        assert.notStrictEqual(statsd.socket, initialSocket, 'the socket should have been replaced');
        const seen = [];
        statsd.errorHandler = err => seen.push(err.message);
        statsd.errorHandler = undefined;
        const originalConsoleError = console.error;
        const logged = [];
        console.error = msg => logged.push(String(msg));
        try {
          statsd.socket.emit('error', new Error('after clearing'));
        } finally {
          console.error = originalConsoleError;
        }
        ignoreErrors = true;
        assert.deepStrictEqual(seen, [], 'the cleared handler must not be called');
        const lines = logged.filter(msg => msg.includes('after clearing'));
        assert.strictEqual(lines.length, 1, `the error should be logged once, saw ${JSON.stringify(logged)}`);
        done();
      }, 20);
    });
  });

  it('should keep logging replacement socket errors after a close that failed synchronously', done => {
    server = createServer('tcp', opts => {
      setTimeout(() => {
        const seen = [];
        statsd = createHotShotsClient(Object.assign(opts, {
          protocol: 'tcp',
          closingFlushInterval: 5,
          errorHandler: err => seen.push(err.message)
        }), 'client');
        const initialSocket = statsd.socket;
        initialSocket.createdAt = Date.now() - 60000;
        initialSocket.emit('error', internalError('ECONNRESET', 'bad connection'));
        const replacement = statsd.socket;
        assert.notStrictEqual(replacement, initialSocket, 'the socket should have been replaced');
        const originalClose = replacement.close;
        replacement.close = () => {
          throw new Error('close failed');
        };
        statsd.close(err => {
          replacement.close = originalClose;
          assert.ok(err && err.message.includes('close failed'), `close should fail, got ${err && err.message}`);
          // The replacement socket keeps its fallback listener, so clearing
          // the handler after the failed close must not leave its errors
          // unreported.
          statsd.errorHandler = undefined;
          const originalConsoleError = console.error;
          const logged = [];
          console.error = msg => logged.push(String(msg));
          try {
            replacement.emit('error', new Error('after the failed close'));
          } finally {
            console.error = originalConsoleError;
          }
          try {
            assert.ok(logged.some(msg => msg.includes('after the failed close')),
              `the replacement socket error should be logged, saw ${JSON.stringify(logged)}`);
            done();
          } catch (assertErr) {
            done(assertErr);
          }

        });
      }, 20);
    });
  });

  it('should keep errorHandler on the old socket when socket replacement fails', done => {
    const originalConnect = net.connect;
    const seen = [];
    server = createServer('tcp', opts => {
      statsd = createHotShotsClient(Object.assign(opts, {
        protocol: 'tcp',
        errorHandler(err) {
          seen.push(err.message);
        }
      }), 'client');
      setTimeout(() => {
        const initialSocket = statsd.socket;
        net.connect = () => {
          throw new Error('connect refused');
        };
        // Old enough to clear the graceful-restart rate limit.
        initialSocket.createdAt = Date.now() - 60000;
        try {
          // ECONNRESET is replaceable on every platform, so the failed
          // replacement is really attempted on Windows too.
          initialSocket.emit('error', internalError('ECONNRESET', 'bad connection'));
        } finally {
          net.connect = originalConnect;
        }
        initialSocket.emit('error', new Error('later socket error'));
        ignoreErrors = true;
        assert.strictEqual(statsd.socket, initialSocket, 'the failed replacement should leave the old socket in place');
        assert.ok(seen.includes('later socket error'),
          `errorHandler should still see errors on the old socket, saw ${JSON.stringify(seen)}`);
        done();
      }, 20);
    });
  });

  testTypes().forEach(([description, serverType, clientType]) => {
    describe(description, () => {
      it('should not use errorHandler when there is not an error', done => {
        server = createServer(serverType, (opts) => {
          statsd = createHotShotsClient(Object.assign(opts, {
            errorHandler(err) {
              console.log('Error handler called with:', err);
              assert.ok(false);
            }
          }), clientType);
          statsd.increment('a', 42, null);
        });

        server.on('metrics', () => {
          done();
        });
      });

      it('should not use errorHandler when there is not an error and using buffers', done => {
        server = createServer(serverType, opts => {
          statsd = createHotShotsClient(Object.assign(opts, {
            maxBufferSize: 1,
            errorHandler() {
              assert.ok(false);
            }
          }), clientType);
          statsd.increment('a', 42, null);
        });
        server.on('metrics', () => {
          done();
        });
      });

      it('should use errorHandler for sendStat error', done => {
        server = createServer(serverType, opts => {
          const err = new Error('Boom!');
          statsd = createHotShotsClient(Object.assign(opts, {
            errorHandler(e) {
              assert.strictEqual(e, err);
              done();
            }
          }), clientType);
          statsd.sendStat = (item, value, type, sampleRate, tags, timestamp, cardinality, callback) => {
            callback(err);
          };
          statsd.sendAll(['test title'], 'another desc');
        });
      });

      it('should use errorHandler for dnsError', done => {
        server = createServer(serverType, opts => {
          const err = new Error('Boom!');
          statsd = createHotShotsClient(Object.assign(opts, {
            errorHandler(e) {
              assert.strictEqual(e, err);
              ignoreErrors = true;
              done();
            }
          }), clientType);
          statsd.dnsError = err;
          statsd.send('test title');
        });
      });

      it('should errback for an unresolvable host', done => {
        // this does not work for tcp/uds, which throws an error during setup
        // that needs errorHandler or a socket.on('error') handler
        if (serverType !== 'udp') {
          return done();
        }

        statsd = createHotShotsClient({
          host: '...',
          protocol: serverType
        }, clientType);

        statsd.send('test title', [], error => {
          assert.ok(error);
          assert.strictEqual(error.code, 'ENOTFOUND');
          // skip closing, because the unresolvable host hangs
          statsd = null;
          done();
        });
      });

      it('should use errorHandler for an unresolvable host with cacheDns', done => {
        // this does not work for tcp/uds, which throws an error during setup
        // that needs errorHandler or a socket.on('error') handler
        if (serverType !== 'udp') {
          return done();
        }

        statsd = createHotShotsClient({
          host: '...',
          cacheDns: true,
          protocol: serverType,
          errorHandler(error) {
            assert.ok(error);
            assert.strictEqual(error.code, 'ENOTFOUND');
            // skip closing, because the unresolvable host hangs
            statsd = null;
            done();
          }
        }, clientType);
        statsd.send('test title');
      });

      it('should throw error on socket for an unresolvable host', done => {
        // this does not work for tcp/uds, which throws an error during setup
        // that needs errorHandler or a socket.on('error') handler
        if (serverType !== 'udp') {
          return done();
        }

        statsd = createHotShotsClient({
          host: '...',
          protocol: serverType
        }, clientType);

        statsd.socket.on('error', error => {
          assert.ok(error);
          assert.strictEqual(error.code, 'ENOTFOUND');

          // skip closing, because the unresolvable host hangs
          statsd = null;
          done();
        });

        statsd.send('test title');
      });

      if (serverType === 'tcp' && clientType === 'client' && process.platform !== 'win32') {
        describe('#tcpSocket', () => {

          // ensure we restore the original `Date.now` after each test
          const realDateNow = Date.now;
          afterEach(() => {
            Date.now = realDateNow;
          });

          it('should re-create the socket on bad connection error for type tcp', (done) => {
            const code = badTCPConnectionCode();
            Date.now = () => '4857394578';
            // emit an error, like a socket would
            server = createServer('tcp', opts => {
              const client = statsd = createHotShotsClient(Object.assign(opts, {
                protocol: 'tcp',
                errorHandler(error) {
                  assert.ok(error);
                  assert.strictEqual(error.code, code);
                }
              }), 'client');
              const initialSocket = client.socket;
              setTimeout(() => {
                initialSocket.emit('error', { code });
                assert.ok(Object.is(initialSocket, client.socket));
                // it should not create the socket if it breaks too quickly
                // change time and make another error
                Date.now = () => 4857394578 + 1000; // 1 second later
                initialSocket.emit('error', { code });
                setTimeout(() => {
                  // make sure the socket was re-created
                  assert.notEqual(initialSocket, client.socket);
                  done();
                }, 5);
              }, 5);
            });
          });

          it('should re-create the socket on bad descriptor error for type tcp', (done) => {
            const code = badTCPDescriptorCode();
            Date.now = () => '4857394578';
            // emit an error, like a socket would
            server = createServer('tcp', opts => {
              const client = statsd = createHotShotsClient(Object.assign(opts, {
                protocol: 'tcp',
                errorHandler(error) {
                  assert.ok(error);
                  assert.strictEqual(error.code, code);
                }
              }), 'client');
              const initialSocket = client.socket;
              setTimeout(() => {
                initialSocket.emit('error', { code });
                assert.ok(Object.is(initialSocket, client.socket));
                // it should not create the socket if it breaks too quickly
                // change time and make another error
                Date.now = () => 4857394578 + 1000; // 1 second later
                initialSocket.emit('error', { code });
                setTimeout(() => {
                  // make sure the socket was re-created
                  assert.notEqual(initialSocket, client.socket);
                  done();
                }, 5);
              }, 5);
            });
          });

          it('should re-create the socket on a connection error when the protocol is given in uppercase', (done) => {
            server = createServer('tcp', opts => {
              statsd = createHotShotsClient(Object.assign(opts, {
                protocol: 'TCP',
                // eslint-disable-next-line no-empty-function
                errorHandler() {}
              }), 'client');
              setTimeout(() => {
                const initialSocket = statsd.socket;
                // Old enough to clear the graceful-restart rate limit.
                initialSocket.createdAt = Date.now() - 60000;
                initialSocket.emit('error', internalError(badTCPConnectionCode(), 'bad connection'));
                const replaced = statsd.socket !== initialSocket;
                statsd.close(() => {
                  statsd = null;
                  try {
                    assert.ok(replaced, 'the socket should have been replaced');
                    done();
                  } catch (assertErr) {
                    done(assertErr);
                  }
                });
              }, 5);
            });
          });

          it('should send a child\'s metrics on the socket its parent replaced', (done) => {
            server = createServer('tcp', opts => {
              statsd = createHotShotsClient(Object.assign(opts, {
                protocol: 'tcp',
                // eslint-disable-next-line no-empty-function
                errorHandler() {}
              }), 'client');
              // Created before the replacement, on the socket that gets closed.
              const child = statsd.childClient({ prefix: 'child.' });
              setTimeout(() => {
                const initialSocket = statsd.socket;
                // Old enough to clear the graceful-restart rate limit.
                initialSocket.createdAt = Date.now() - 60000;
                // The parent replaces its socket and closes this one.
                initialSocket.emit('error', internalError(badTCPConnectionCode(), 'bad connection'));
                child.increment('after.replacement', sendErr => {
                  statsd.close(() => {
                    statsd = null;
                    try {
                      assert.ifError(sendErr);
                      done();
                    } catch (assertErr) {
                      done(assertErr);
                    }
                  });
                });
              }, 5);
            });
          });

          it('should replace a socket whose connection failed inside the rate limit once a send finds it destroyed', (done) => {
            // A port with nothing listening yet, so the first connect is refused.
            const probe = net.createServer();
            probe.listen(0, '127.0.0.1', () => {
              const port = probe.address().port;
              probe.close(() => {
                statsd = createHotShotsClient({
                  protocol: 'tcp',
                  host: '127.0.0.1',
                  port,
                  // Long enough that the refusal always lands inside it.
                  tcpGracefulRestartRateLimit: 60000,
                  // eslint-disable-next-line no-empty-function
                  errorHandler() {}
                }, 'client');
                const refusedSocket = statsd.socket;
                // Inside the rate limit, so the refusal leaves this socket
                // destroyed rather than replacing it.
                refusedSocket.on('error', () => {
                  setImmediate(() => {
                    refusedSocket.createdAt = Date.now() - 120000;
                    server = net.createServer(sock => sock.resume());
                    server.listen(port, '127.0.0.1', () => {
                      statsd.increment('finds.destroyed', firstErr => {
                        statsd.increment('after.replacement', secondErr => {
                          statsd.close(() => {
                            statsd = null;
                            try {
                              assert.ok(firstErr, 'the send on the destroyed socket should fail');
                              assert.ifError(secondErr);
                              done();
                            } catch (assertErr) {
                              done(assertErr);
                            }
                          });
                        });
                      });
                    });
                  });
                });
              });
            });
          });

          /**
           * Builds a tcp client whose socket was refused inside the restart
           * rate limit, so it is left destroyed rather than replaced, then
           * clears the rate limit and starts an agent on the same port.
           * @param {Object} options - extra client options
           * @param {Function} onReady - called with the agent's received text
           *   getter once a send would find the destroyed socket
           * @returns {void}
           */
          function withDestroyedSocket(options, onReady) {
            // A port with nothing listening yet, so the first connect is refused.
            const probe = net.createServer();
            probe.listen(0, '127.0.0.1', () => {
              const port = probe.address().port;
              probe.close(() => {
                statsd = createHotShotsClient(Object.assign({
                  protocol: 'tcp',
                  host: '127.0.0.1',
                  port,
                  // Long enough that the refusal always lands inside it.
                  tcpGracefulRestartRateLimit: 60000
                }, options), 'client');
                const refusedSocket = statsd.socket;
                // Removed after the refusal: with no errorHandler, a failed
                // send is emitted on this socket as well.
                const onRefused = () => {
                  refusedSocket.removeListener('error', onRefused);
                  setImmediate(() => {
                    refusedSocket.createdAt = Date.now() - 120000;
                    let received = '';
                    server = net.createServer(sock => {
                      sock.on('data', chunk => {
                        received += chunk.toString();
                      });
                    });
                    server.listen(port, '127.0.0.1', () => onReady(() => received));
                  });
                };
                refusedSocket.on('error', onRefused);
              });
            });
          }

          it('should wait out the rate limit before retrying a failed socket replacement', (done) => {
            let armed = false;
            let calls = 0;
            const handled = [];
            withDestroyedSocket({
              errorHandler(err) {
                if (!armed) {
                  return;
                }
                calls++;
                handled.push(err.message);
                // Bounded so the test ends even when the failures multiply.
                if (calls < 200) {
                  statsd.increment('from.handler');
                }
              }
            }, () => {
              const originalConnect = net.connect;
              net.connect = () => {
                throw new Error('connect refused');
              };
              armed = true;
              statsd.increment('finds.destroyed');
              // Long enough for many turns of deferred failures, each of which
              // sends a metric on the destroyed socket.
              setTimeout(() => {
                net.connect = originalConnect;
                armed = false;
                ignoreErrors = true;
                statsd.close(() => {
                  statsd = null;
                  try {
                    const attempts = handled.filter(msg => msg.includes('Could not replace tcp connection'));
                    assert.strictEqual(attempts.length, 1,
                      `a failed replacement should not be retried inside the rate limit, saw ${attempts.length} attempts`);
                    done();
                  } catch (assertErr) {
                    done(assertErr);
                  }
                });
              }, 50);
            });
          });

          it('should retry a failed socket replacement once the rate limit has passed', (done) => {
            const handled = [];
            withDestroyedSocket({ errorHandler: err => handled.push(err.message) }, getReceived => {
              const sentOn = statsd.socket;
              const originalConnect = net.connect;
              // Only Date is faked, so sockets and the test's own timer run as usual.
              clock = sinon.useFakeTimers({ now: Date.now(), toFake: ['Date'] });
              net.connect = () => {
                throw new Error('connect refused');
              };
              statsd.increment('replacement.fails');
              net.connect = originalConnect;
              statsd.increment('inside.limit');
              const replacedInsideLimit = statsd.socket !== sentOn;
              clock.tick(60001);
              statsd.increment('past.limit');
              const replacedPastLimit = statsd.socket !== sentOn;
              statsd.increment('recovered');
              setTimeout(() => {
                clock.restore();
                clock = null;
                ignoreErrors = true;
                const received = getReceived();
                statsd.close(() => {
                  statsd = null;
                  try {
                    assert.ok(handled.some(msg => msg.includes('Could not replace tcp connection')),
                      `the first replacement should fail, saw ${JSON.stringify(handled)}`);
                    assert.ok(!replacedInsideLimit, 'the socket should not be replaced inside the rate limit');
                    assert.ok(replacedPastLimit, 'the socket should be replaced once the rate limit has passed');
                    assert.ok(received.includes('recovered:'),
                      `the agent should receive recovered, saw ${JSON.stringify(received)}`);
                    done();
                  } catch (assertErr) {
                    done(assertErr);
                  }
                });
              }, 100);
            });
          });

          it('should replace a socket created before the clock was set back', (done) => {
            server = createServer('tcp', opts => {
              statsd = createHotShotsClient(Object.assign(opts, {
                protocol: 'tcp',
                // eslint-disable-next-line no-empty-function
                errorHandler() {}
              }), 'client');
              const failedSocket = statsd.socket;
              failedSocket.createdAt = Date.now() + 3600000;
              failedSocket.emit('error', internalError('ECONNRESET', 'reset'));
              const current = statsd.socket;
              statsd.close(() => {
                statsd = null;
                assert.notStrictEqual(current, failedSocket, 'the failed socket should be replaced');
                done();
              });
            });
          });

          [true, false].forEach(hasErrorHandler => {
            it(`should replace the socket once when one failed send is reported twice, ${hasErrorHandler ? 'with' : 'without'} an errorHandler`, (done) => {
              server = createServer('tcp', opts => {
                statsd = createHotShotsClient(Object.assign(opts, {
                  protocol: 'tcp',
                  // eslint-disable-next-line no-empty-function
                  errorHandler: hasErrorHandler ? () => {} : undefined
                }), 'client');
                const failedSocket = statsd.socket;
                const longAgo = Date.now() - 60000;
                failedSocket.createdAt = longAgo;
                let replacement = null;
                const replacementErrors = [];
                // As net does for a failed write: an 'error' event, then the
                // write's own callback.
                failedSocket.send = (buf, callback) => {
                  const err = Object.assign(new Error('write ECONNRESET'), { code: 'ECONNRESET' });
                  failedSocket.emit('error', err);
                  replacement = statsd.socket;
                  replacement.on('error', error => replacementErrors.push(error.message));
                  // Past the rate limit, as if the event loop were blocked here.
                  replacement.createdAt = longAgo;
                  callback(err);
                };
                const originalConsoleError = console.error;
                // eslint-disable-next-line no-empty-function
                console.error = () => {};
                statsd.increment('fails');
                console.error = originalConsoleError;
                const current = statsd.socket;
                statsd.close(() => {
                  statsd = null;
                  if (current !== replacement) {
                    replacement.close();
                  }
                  assert.notStrictEqual(replacement, failedSocket, 'the failed socket should be replaced');
                  assert.strictEqual(current, replacement, 'the healthy replacement should not be replaced');
                  assert.deepStrictEqual(replacementErrors, [], 'the failure belongs to the socket that made the send');
                  done();
                });
              });
            });
          });

          it('should open one connection, not one per child, when children with an errorHandler send on a destroyed shared socket', (done) => {
            // A port with nothing listening yet, so the first connect is refused.
            const probe = net.createServer();
            probe.listen(0, '127.0.0.1', () => {
              const port = probe.address().port;
              probe.close(() => {
                statsd = createHotShotsClient({
                  protocol: 'tcp',
                  host: '127.0.0.1',
                  port,
                  // Long enough that the refusal always lands inside it.
                  tcpGracefulRestartRateLimit: 60000,
                  // eslint-disable-next-line no-empty-function
                  errorHandler() {}
                }, 'client');
                const refusedSocket = statsd.socket;
                // Inside the rate limit, so the refusal leaves the shared socket
                // destroyed rather than replacing it.
                refusedSocket.on('error', () => {
                  setImmediate(() => {
                    refusedSocket.createdAt = Date.now() - 120000;
                    const agentSockets = [];
                    let received = '';
                    let finished = false;
                    server = net.createServer(sock => {
                      if (finished) {
                        sock.destroy();
                        return;
                      }
                      agentSockets.push(sock);
                      sock.on('data', chunk => {
                        received += chunk.toString();
                        if (!finished && received.includes('sentinel')) {
                          finished = true;
                          finish();
                        }
                      });
                    });
                    const children = [];
                    /**
                     * Checks the connections the agent saw once the root's
                     * sentinel metric has arrived, after every child sent.
                     * @returns {void}
                     */
                    function finish() {
                      const connections = agentSockets.length;
                      const childrenOnRootSocket = children.every(child => child.socket === statsd.socket);
                      agentSockets.forEach(sock => sock.destroy());
                      ignoreErrors = true;
                      statsd.close(() => {
                        statsd = null;
                        try {
                          assert.strictEqual(connections, 1, `the agent should see one connection, saw ${connections}`);
                          assert.ok(childrenOnRootSocket, 'every child should send on the root\'s replacement socket');
                          done();
                        } catch (assertErr) {
                          done(assertErr);
                        }
                      });
                    }
                    /**
                     * Sends the sentinel from the root, again if a send fails,
                     * so it arrives however the root's socket was left.
                     * @returns {void}
                     */
                    function sendSentinel() {
                      statsd.increment('sentinel', err => {
                        if (err) {
                          sendSentinel();
                        }
                      });
                    }
                    server.listen(port, '127.0.0.1', () => {
                      // A child per request, as applications commonly make,
                      // each sending once on the destroyed shared socket.
                      for (let i = 0; i < 5; i++) {
                        const child = statsd.childClient({ globalTags: { request: String(i) } });
                        children.push(child);
                        child.increment('per.request');
                      }
                      sendSentinel();
                    });
                  });
                });
              });
            });
          });

          it('should re-create the socket on error for type tcp with the configurable limit', (done) => {
            const code = badTCPConnectionCode();
            const limit = 4000;
            Date.now = () => '4857394578';
            // emit an error, like a socket would
            server = createServer('tcp', opts => {
              const client = statsd = createHotShotsClient(Object.assign(opts, {
                protocol: 'tcp',
                tcpGracefulRestartRateLimit: limit,
                errorHandler(error) {
                  assert.ok(error);
                  assert.strictEqual(error.code, code);
                }
              }), 'client');
              const initialSocket = client.socket;
              setTimeout(() => {
                initialSocket.emit('error', { code });
                assert.ok(Object.is(initialSocket, client.socket));
                // it should not create the socket if it breaks too quickly
                // change time and make another error
                Date.now = () => 4857394578 + 1000; // 1 second later
                initialSocket.emit('error', { code });
                setTimeout(() => {
                  // make sure the socket was NOT re-created
                  assert.strictEqual(initialSocket, client.socket);
                  Date.now = () => 4857394578 + limit; // 1 second later
                  initialSocket.emit('error', { code });
                  setTimeout(() => {
                    // make sure the socket was re-created
                    assert.notEqual(initialSocket, client.socket);
                    done();
                  }, 5);
                }, 5);
              }, 5);
            });
          });

          it('should re-create the socket on bad descriptor error when sending metric', (done) => {
            const code = badTCPDescriptorCode();
            Date.now = () => '4857394578';
            // emit an error, like a socket would
            server = createServer('tcp', opts => {
              const client = statsd = createHotShotsClient(Object.assign(opts, {
                protocol: 'tcp',
                errorHandler(error) {
                  assert.ok(error);
                  assert.strictEqual(error.code, code);
                }
              }), 'client');
              const initialSocket = client.socket;
              // mock send function on the initial socket
              initialSocket.send = (_, callback) => {
                callback({ code });
              };
              setTimeout(() => {
                client.increment('metric.name');
                assert.ok(Object.is(initialSocket, client.socket));
                // it should not create the socket if it breaks too quickly
                // change time and make another error
                Date.now = () => 4857394578 + 1000; // 1 second later
                client.increment('metric.name');
                setTimeout(() => {
                  // make sure the socket was re-created
                  assert.notEqual(initialSocket, client.socket);
                  done();
                }, 5);
              }, 5);
            });
          });

          it('should re-create the socket on bad descriptor error when sending metric with a callback', (done) => {
            const code = badTCPDescriptorCode();
            Date.now = () => '4857394578';
            // emit an error, like a socket would
            server = createServer('tcp', opts => {
              const client = statsd = createHotShotsClient(Object.assign(opts, {
                protocol: 'tcp',
                errorHandler(error) {
                  assert.ok(error);
                  assert.strictEqual(error.code, code);
                }
              }), 'client');
              const initialSocket = client.socket;
              // mock send function on the initial socket
              initialSocket.send = (_, callback) => {
                callback({ code });
              };
              setTimeout(() => {
                client.increment('metric.name', error => {
                  assert.strictEqual(error.code, code);
                  assert.ok(Object.is(initialSocket, client.socket));
                  // it should not create the socket if it breaks too quickly
                  // change time and make another error
                  Date.now = () => 4857394578 + 1000; // 1 second later
                  client.increment('metric.name', anotherError => {
                    assert.strictEqual(anotherError.code, code);
                    setTimeout(() => {
                      // make sure the socket was re-created
                      assert.notEqual(initialSocket, client.socket);
                      done();
                    }, 5);
                  });
                });
              }, 5);
            });
          });

          it('should not re-create the socket on error for type tcp with tcpGracefulErrorHandling set to false', (done) => {
            const code = badTCPConnectionCode();
            Date.now = () => '4857394578';
            // emit an error, like a socket would
            server = createServer('tcp', opts => {
              const client = statsd = createHotShotsClient(Object.assign(opts, {
                protocol: 'tcp',
                tcpGracefulErrorHandling: false,
                errorHandler(error) {
                  assert.ok(error);
                  assert.strictEqual(error.code, code);
                }
              }), 'client');
              const initialSocket = client.socket;
              setTimeout(() => {
                initialSocket.emit('error', { code });
                assert.ok(Object.is(initialSocket, client.socket));
                // it should not create the socket anyway if it breaks too quickly
                // change time and make another error
                Date.now = () => 4857394578 + 1000; // 1 second later
                initialSocket.emit('error', { code });
                setTimeout(() => {
                  // make sure the socket was NOT re-created
                  assert.strictEqual(initialSocket, client.socket);
                  done();
                }, 5);
              }, 5);
            });
          });

          it('should not re-create the socket from a failed send with tcpGracefulErrorHandling set to false', (done) => {
            const code = badTCPConnectionCode();
            server = createServer('tcp', opts => {
              const client = statsd = createHotShotsClient(Object.assign(opts, {
                protocol: 'tcp',
                tcpGracefulErrorHandling: false,
                // eslint-disable-next-line no-empty-function
                errorHandler() {}
              }), 'client');
              setTimeout(() => {
                const initialSocket = client.socket;
                // Old enough to clear the graceful-restart rate limit.
                initialSocket.createdAt = Date.now() - 60000;
                initialSocket.send = (buf, callback) => setImmediate(() => callback(internalError(code, 'bad connection')));
                client.increment('metric.name', () => {
                  assert.strictEqual(client.socket, initialSocket, 'the socket must not be replaced');
                  done();
                });
              }, 5);
            });
          });

          it('should not re-create a child\'s socket from a failed send with tcpGracefulErrorHandling set to false', (done) => {
            const code = badTCPConnectionCode();
            server = createServer('tcp', opts => {
              statsd = createHotShotsClient(Object.assign(opts, {
                protocol: 'tcp',
                tcpGracefulErrorHandling: false,
                // eslint-disable-next-line no-empty-function
                errorHandler() {}
              }), 'client');
              const child = statsd.childClient();
              setTimeout(() => {
                const initialSocket = statsd.socket;
                // Old enough to clear the graceful-restart rate limit.
                initialSocket.createdAt = Date.now() - 60000;
                initialSocket.send = (buf, callback) => setImmediate(() => callback(internalError(code, 'bad connection')));
                child.increment('metric.name', () => {
                  // Closed before asserting, so a replacement socket is not
                  // left holding the server open.
                  ignoreErrors = true;
                  const socketAfterSend = child.socket;
                  closeOwnSocket(child, statsd, () => {
                    assert.strictEqual(socketAfterSend, initialSocket, 'the child\'s socket must not be replaced');
                    done();
                  });
                });
              }, 5);
            });
          });

          it('should hold a child to the parent\'s tcpGracefulRestartRateLimit', (done) => {
            const code = badTCPConnectionCode();
            server = createServer('tcp', opts => {
              statsd = createHotShotsClient(Object.assign(opts, {
                protocol: 'tcp',
                tcpGracefulRestartRateLimit: 10 * 60000,
                // eslint-disable-next-line no-empty-function
                errorHandler() {}
              }), 'client');
              const child = statsd.childClient();
              setTimeout(() => {
                const initialSocket = statsd.socket;
                // Past the default limit of one second, inside the parent's.
                initialSocket.createdAt = Date.now() - 60000;
                initialSocket.send = (buf, callback) => setImmediate(() => callback(internalError(code, 'bad connection')));
                child.increment('metric.name', () => {
                  ignoreErrors = true;
                  const socketAfterSend = child.socket;
                  closeOwnSocket(child, statsd, () => {
                    assert.strictEqual(socketAfterSend, initialSocket, 'the child\'s socket must not be replaced yet');
                    done();
                  });
                });
              }, 5);
            });
          });
        });
      }

      if (serverType === 'uds' && clientType === 'client') {
        describe('#udsSocket', () => {

          // ensure we restore the original `Date.now` after each test
          const realDateNow = Date.now;
          afterEach(() => {
            Date.now = realDateNow;
          });

          it('should re-create the socket on bad connection error for type uds', (done) => {
            const code = badUDSConnectionCode();
            Date.now = () => '4857394578';
            // emit an error, like a socket would
            server = createServer('uds_broken', opts => {
              const client = statsd = createHotShotsClient(Object.assign(opts, {
                protocol: 'uds',
                errorHandler(error) {
                  assert.ok(error);
                  assert.strictEqual(error.code, code);
                }
              }), 'client');
              const initialSocket = client.socket;
              setTimeout(() => {
                initialSocket.emit('error', { code });
                assert.ok(Object.is(initialSocket, client.socket));
                // it should not create the socket if it breaks too quickly
                // change time and make another error
                Date.now = () => 4857394578 + 1000; // 1 second later
                initialSocket.emit('error', { code });
                setTimeout(() => {
                  // make sure the socket was re-created
                  assert.notEqual(initialSocket, client.socket);
                  done();
                }, 5);
              }, 5);
            });
          });

          it('should re-create the socket on numeric unix-dgram errno for type uds', function (done) {
            const code = badUDSNumericCode();
            if (code === null) {
              // No known unix-dgram numeric errno for this platform
              this.skip();
              return;
            }
            Date.now = () => '4857394578';
            // emit an error, like the real unix-dgram transport would: err.code
            // is a negative numeric errno, not a string name (regression for the
            // v14 string-only check that never matched unix-dgram errors)
            server = createServer('uds_broken', opts => {
              const client = statsd = createHotShotsClient(Object.assign(opts, {
                protocol: 'uds',
                errorHandler(error) {
                  assert.ok(error);
                  assert.strictEqual(error.code, code);
                }
              }), 'client');
              const initialSocket = client.socket;
              setTimeout(() => {
                initialSocket.emit('error', { code });
                assert.ok(Object.is(initialSocket, client.socket));
                // it should not create the socket if it breaks too quickly
                // change time and make another error
                Date.now = () => 4857394578 + 1000; // 1 second later
                initialSocket.emit('error', { code });
                setTimeout(() => {
                  // make sure the socket was re-created
                  assert.notEqual(initialSocket, client.socket);
                  done();
                }, 5);
              }, 5);
            });
          });

          it('should re-create the socket on bad descriptor error for type uds', (done) => {
            const code = badUDSDescriptorCode();
            Date.now = () => '4857394578';
            // emit an error, like a socket would
            server = createServer('uds_broken', opts => {
              const client = statsd = createHotShotsClient(Object.assign(opts, {
                protocol: 'uds',
                errorHandler(error) {
                  assert.ok(error);
                  assert.strictEqual(error.code, code);
                }
              }), 'client');
              const initialSocket = client.socket;
              setTimeout(() => {
                initialSocket.emit('error', { code });
                assert.ok(Object.is(initialSocket, client.socket));
                // it should not create the socket if it breaks too quickly
                // change time and make another error
                Date.now = () => 4857394578 + 1000; // 1 second later
                initialSocket.emit('error', { code });
                setTimeout(() => {
                  // make sure the socket was re-created
                  assert.notEqual(initialSocket, client.socket);
                  done();
                }, 5);
              }, 5);
            });
          });

          it('should re-create the socket on error for type uds with the configurable limit', (done) => {
            const code = badUDSConnectionCode();
            const limit = 4000;
            Date.now = () => '4857394578';
            // emit an error, like a socket would
            server = createServer('uds_broken', opts => {
              const client = statsd = createHotShotsClient(Object.assign(opts, {
                protocol: 'uds',
                udsGracefulRestartRateLimit: limit,
                errorHandler(error) {
                  assert.ok(error);
                  assert.strictEqual(error.code, code);
                }
              }), 'client');
              const initialSocket = client.socket;
              setTimeout(() => {
                initialSocket.emit('error', { code });
                assert.ok(Object.is(initialSocket, client.socket));
                // it should not create the socket if it breaks too quickly
                // change time and make another error
                Date.now = () => 4857394578 + 1000; // 1 second later
                initialSocket.emit('error', { code });
                setTimeout(() => {
                  // make sure the socket was NOT re-created
                  assert.strictEqual(initialSocket, client.socket);
                  Date.now = () => 4857394578 + limit; // 1 second later
                  initialSocket.emit('error', { code });
                  setTimeout(() => {
                    // make sure the socket was re-created
                    assert.notEqual(initialSocket, client.socket);
                    done();
                  }, 5);
                }, 5);
              }, 5);
            });
          });

          it('should try a failed replacement once when errorHandler sends metrics that overflow the buffer', (done) => {
            server = createServer('uds_broken', opts => {
              const errors = [];
              let armed = false;
              const client = statsd = createHotShotsClient(Object.assign(opts, {
                protocol: 'uds',
                // Two of the handler's metrics do not fit.
                maxBufferSize: 30,
                bufferFlushInterval: 60000,
                errorHandler(error) {
                  // Capped so that a loop still ends.
                  if (armed && errors.length < 50) {
                    errors.push(error.message);
                    client.increment('from.handler');
                  }
                }
              }), 'client');
              // The agent has gone: sends fail, and so does connecting again.
              // Left that way for afterEach, since the server closes itself on a
              // message, and closing it twice aborts the process.
              const socket = client.socket;
              socket.send = (buf, callback) => callback(internalError(badUDSConnectionCode(), 'agent gone'));
              socket.createdAt = Date.now() - 60000;
              client.path = '/nonexistent/hot-shots-test.sock';
              const originalConsoleError = console.error;
              // eslint-disable-next-line no-empty-function
              console.error = () => {};
              client.increment('app.one');
              armed = true;
              client.increment('app.metric.number.two');
              armed = false;
              console.error = originalConsoleError;
              // The failed creation, the failed replacement and the failed send.
              assert.strictEqual(errors.length, 3, `errorHandler should be called three times, saw ${errors.length}`);
              assert.strictEqual(errors.filter(msg => msg.includes('Could not replace uds connection')).length, 1);
              done();
            });
          });

          /*
            These cause an unusual error for some unknown reason now. Given this is an odd error case,
            just commenting out for now.
            Assertion failed: (iter != watchers.end()), function StopWatcher, file unix_dgram.cc, line 161.

          it('should re-create the socket on bad descriptor error when sending metric', (done) => {
            const code = badUDSDescriptorCode();
            Date.now = () => '4857394578';
            // emit an error, like a socket would
            server = createServer('uds_broken', opts => {
              const client = statsd = createHotShotsClient(Object.assign(opts, {
                protocol: 'uds',
                errorHandler(error) {
                  assert.ok(error);
                  assert.strictEqual(error.code, code);
                }
              }), 'client');
              const initialSocket = client.socket;
              // mock send function on the initial socket
              initialSocket.send = (_, callback) => {
                callback({ code });
              };
              setTimeout(() => {
                client.increment('metric.name');
                assert.ok(Object.is(initialSocket, client.socket));
                // it should not create the socket if it breaks too quickly
                // change time and make another error
                Date.now = () => 4857394578 + 1000; // 1 second later
                client.increment('metric.name');
                setTimeout(() => {
                  // make sure the socket was re-created
                  assert.notEqual(initialSocket, client.socket);
                  done();
                }, 5);
              }, 5);
              });
          });

          it('should re-create the socket on bad descriptor error when sending metric with a callback', (done) => {
            const code = badUDSDescriptorCode();
            Date.now = () => '4857394578';
            // emit an error, like a socket would
            server = createServer('uds_broken', opts => {
              const client = statsd = createHotShotsClient(Object.assign(opts, {
                protocol: 'uds',
                errorHandler(error) {
                  assert.ok(error);
                  assert.strictEqual(error.code, code);
                },
                maxBufferSize: 0
              }), 'client');
              const initialSocket = client.socket;
              // mock send function on the initial socket
              initialSocket.send = (_, callback) => {
                callback({ code });
              };
              setTimeout(() => {
                client.increment('metric.name', error => {
                  assert.strictEqual(error.code, code);
                  assert.ok(Object.is(initialSocket, client.socket));
                  // it should not create the socket if it breaks too quickly
                  // change time and make another error
                  Date.now = () => 4857394578 + 1000; // 1 second later
                  client.increment('metric.name', anotherError => {
                    assert.strictEqual(anotherError.code, code);
                    setTimeout(() => {
                      // make sure the socket was re-created
                      assert.notEqual(initialSocket, client.socket);
                      done();
                    }, 5);
                  });
                });
              }, 5);
            });
          });
          */

          it('should not re-create the socket on error for type uds with udsGracefulErrorHandling set to false', (done) => {
            const code = badUDSConnectionCode();
            Date.now = () => '4857394578';
            // emit an error, like a socket would
            server = createServer('uds_broken', opts => {
              const client = statsd = createHotShotsClient(Object.assign(opts, {
                protocol: 'uds',
                udsGracefulErrorHandling: false,
                errorHandler(error) {
                  assert.ok(error);
                  assert.strictEqual(error.code, code);
                }
              }), 'client');
              const initialSocket = client.socket;
              setTimeout(() => {
                initialSocket.emit('error', { code });
                assert.ok(Object.is(initialSocket, client.socket));
                // it should not create the socket anyway if it breaks too quickly
                // change time and make another error
                Date.now = () => 4857394578 + 1000; // 1 second later
                initialSocket.emit('error', { code });
                setTimeout(() => {
                  // make sure the socket was NOT re-created
                  assert.strictEqual(initialSocket, client.socket);
                  done();
                }, 5);
              }, 5);
            });
          });

          it('should not re-create the socket from a failed send with udsGracefulErrorHandling set to false', (done) => {
            const code = badUDSConnectionCode();
            server = createServer('uds_broken', opts => {
              const client = statsd = createHotShotsClient(Object.assign(opts, {
                protocol: 'uds',
                udsGracefulErrorHandling: false,
                maxBufferSize: 0,
                // eslint-disable-next-line no-empty-function
                errorHandler() {}
              }), 'client');
              setTimeout(() => {
                const initialSocket = client.socket;
                // Old enough to clear the graceful-restart rate limit.
                initialSocket.createdAt = Date.now() - 60000;
                initialSocket.send = (buf, callback) => setImmediate(() => callback(internalError(code, 'bad connection')));
                client.increment('metric.name', () => {
                  assert.strictEqual(client.socket, initialSocket, 'the socket must not be replaced');
                  done();
                });
              }, 5);
            });
          });

          it('should not re-create a child\'s socket from a failed send with udsGracefulErrorHandling set to false', (done) => {
            const code = badUDSConnectionCode();
            server = createServer('uds_broken', opts => {
              statsd = createHotShotsClient(Object.assign(opts, {
                protocol: 'uds',
                udsGracefulErrorHandling: false,
                maxBufferSize: 0,
                // eslint-disable-next-line no-empty-function
                errorHandler() {}
              }), 'client');
              const child = statsd.childClient();
              setTimeout(() => {
                const initialSocket = statsd.socket;
                // Old enough to clear the graceful-restart rate limit.
                initialSocket.createdAt = Date.now() - 60000;
                initialSocket.send = (buf, callback) => setImmediate(() => callback(internalError(code, 'bad connection')));
                child.increment('metric.name', () => {
                  ignoreErrors = true;
                  const socketAfterSend = child.socket;
                  closeOwnSocket(child, statsd, () => {
                    assert.strictEqual(socketAfterSend, initialSocket, 'the child\'s socket must not be replaced');
                    done();
                  });
                });
              }, 5);
            });
          });

          it('should have the parent replace the shared uds socket when a child\'s send on it fails', (done) => {
            const code = badUDSConnectionCode();
            server = createServer('uds_broken', opts => {
              statsd = createHotShotsClient(Object.assign(opts, {
                protocol: 'uds',
                maxBufferSize: 0,
                udsRetryOptions: { retries: 0 },
                // eslint-disable-next-line no-empty-function
                errorHandler() {}
              }), 'client');
              assert.ok(statsd.path, 'this test needs a client with a socket path');
              const child = statsd.childClient();
              setTimeout(() => {
                const initialSocket = statsd.socket;
                // Old enough to clear the graceful-restart rate limit.
                initialSocket.createdAt = Date.now() - 60000;
                initialSocket.send = (buf, callback) => setImmediate(() => callback(internalError(code, 'bad connection')));
                child.increment('metric.name', () => {
                  ignoreErrors = true;
                  const parentReplaced = statsd.socket !== initialSocket;
                  const childFollows = child.socket === statsd.socket;
                  closeOwnSocket(child, statsd, () => {
                    assert.ok(parentReplaced, 'the parent should have replaced the shared socket');
                    assert.ok(childFollows, 'the child should send on the parent\'s replacement');
                    // What the child would build a socket of its own with, if
                    // its parent had none.
                    assert.strictEqual(child.path, statsd.path, 'the child should have the parent\'s path');
                    assert.deepStrictEqual(child.udsRetryOptions, { retries: 0 });
                    done();
                  });
                });
              }, 5);
            });
          });

          describe('#udsRetry', () => {
            /**
             * Create UDS test server
             * @param {string} socketPath Path to socket
             * @param {Function} messageHandler Message handler function
             * @return {Object} Server object with cleanup function
             */
            function createUdsTestServer(socketPath, messageHandler) {
              const fs = require('fs'); // eslint-disable-line global-require
              let unixDgram;
              try {
                unixDgram = require('unix-dgram'); // eslint-disable-line global-require
              } catch (e) {
                return null;
              }

              // Clean up socket file if it exists
              try {
                fs.unlinkSync(socketPath); // eslint-disable-line no-sync
              } catch (e) {
                /* ignore */
              }

              const testServer = unixDgram.createSocket('unix_dgram');
              testServer.bind(socketPath);
              if (messageHandler) {
                testServer.on('message', messageHandler);
              }

              return {
                server: testServer,
                cleanup: () => {
                  testServer.close();
                  try {
                    fs.unlinkSync(socketPath); // eslint-disable-line no-sync
                  } catch (e) {
                    /* ignore */
                  }
                }
              };
            }

            it('should retry UDS send with exponential backoff on failure', (done) => {
              const socketPath = path.join(__dirname, 'test-retry.sock');
              const maxRetries = 2;
              const initialDelay = 50;

              const udsServer = createUdsTestServer(socketPath);

              if (!udsServer) {
                return done();
              }

              // Mock unix-dgram socket to fail first `maxRetries` attempts, then succeed
              const unixDgramModule = require('unix-dgram'); // eslint-disable-line global-require
              const realCreateSocket = unixDgramModule.createSocket;
              let sendAttempts = 0;
              unixDgramModule.createSocket = function(type) {
                const realSocket = realCreateSocket(type);
                const originalSend = realSocket.send.bind(realSocket);
                realSocket.send = function(buffer, callback) {
                  sendAttempts++;
                  if (sendAttempts <= maxRetries) {
                    const error = internalError('CONGESTION', 'congestion');
                    return process.nextTick(() => callback(error));
                  }
                  // Success on final attempt
                  return originalSend(buffer, callback);
                };
                return realSocket;
              };

              const client = statsd = createHotShotsClient({
                protocol: 'uds',
                path: socketPath,
                udsRetryOptions: {
                  retries: maxRetries,
                  retryDelayMs: initialDelay,
                  backoffFactor: 2
                },
                maxBufferSize: 0
              }, 'client');

              const startTime = Date.now();
              client.timing('test.timer', 100, (err) => {
                const elapsedTime = Date.now() - startTime;
                // restore
                unixDgramModule.createSocket = realCreateSocket;
                udsServer.cleanup();
                // check times
                console.log('Elapsed time for retries: ' + elapsedTime);
                // give a little wiggle room, making 1.5 intead of 2.0
                assert.ok(elapsedTime >= (initialDelay + (initialDelay * 1.5)));
                assert.ok(!err);
                done();
              });
            });

            it('should fail after exhausting all retries', (done) => {
              const socketPath = path.join(__dirname, 'test-retry-fail.sock');

              // Create a UDS server so connect() succeeds; we'll force send() to fail and then clean up.
              const udsServer = createUdsTestServer(socketPath);
              if (!udsServer) {
               return done();
              }

              // Mock unix-dgram socket to always fail
              const unixDgramModule = require('unix-dgram'); // eslint-disable-line global-require
              const realCreateSocket = unixDgramModule.createSocket;
              unixDgramModule.createSocket = function(type) {
                const realSocket = realCreateSocket(type);
                realSocket.send = function(buffer, callback) {
                  const error = internalError('CONGESTION', 'congestion');
                  return process.nextTick(() => callback(error));
                };
                return realSocket;
              };

              const client = statsd = createHotShotsClient({
                protocol: 'uds',
                path: socketPath,
                udsRetryOptions: {
                  retries: 5,
                },
                maxBufferSize: 0,
                errorHandler: (err) => {
                  assert.ok(err);
                  // restore
                  unixDgramModule.createSocket = realCreateSocket;
                  // clean up the uds server to avoid hanging the test
                  udsServer.cleanup();
                  done();
                }
              }, 'client');

              client.timing('test.timer', 100);
            });

            it('should not retry when udsRetries is 0', (done) => {
              const socketPath = path.join(__dirname, 'test-no-retry.sock');

              // Don't create a server to simulate connection failure
              let errorCount = 0;
              const client = statsd = createHotShotsClient({
                protocol: 'uds',
                path: socketPath,
                udsRetryOptions: {
                  retries: 0
                },
                maxBufferSize: 1,
                errorHandler: (err) => {
                  errorCount++;
                  assert.ok(err);
                  // The constructor reports the failed connect, and the send
                  // below reports it again when it cannot recreate the socket.
                  if (errorCount === 1) {
                    done();
                  }
                }
              }, 'client');

              client.timing('test.timer', 100);
            });

            it('should handle slow server that causes buffer overflow', function(done) {
              this.timeout(8000);
              const socketPath = path.join(__dirname, 'test-buffer-overflow.sock');

              const receivedPackets = [];
              const testStartTime = Date.now();
              let clientErrors = 0;
              let cleanedUp = false;
              let successfulSends = 0;
              let realCreateSocket;
              let unixDgramModule;

              /**
               * Clean up test server
               */
              function safeCleanup() {
                if (cleanedUp) {
                  return;
                }
                cleanedUp = true;
                udsServer.cleanup();
                // restore unix-dgram createSocket if we patched it
                try {
                  if (unixDgramModule && realCreateSocket) {
                    unixDgramModule.createSocket = realCreateSocket;
                  }
                } catch (e) {
                  /* ignore */
                }
              }

              // Create a normal server that accepts all packets
              const udsServer = createUdsTestServer(socketPath, (msg) => {
                if (cleanedUp) {
                  return;
                }
                receivedPackets.push(msg.toString());
                console.log(`Server received packet: ${receivedPackets.length}`);
              });

              if (!udsServer) {
                return done();
              }

              // Monkey-patch unix-dgram socket to simulate buffer overflow (EAGAIN) at the socket level
              // so that the transport's retry logic is exercised instead of being bypassed.
              try {
                // eslint-disable-next-line global-require
                unixDgramModule = require('unix-dgram');
                realCreateSocket = unixDgramModule.createSocket;
                unixDgramModule.createSocket = function(type) {
                  const realSocket = realCreateSocket(type);
                  const originalSend = realSocket.send.bind(realSocket);
                  realSocket.send = function(buffer, callback) {
                    const elapsedTime = Date.now() - testStartTime;
                    if (elapsedTime < 2000) {
                      // First 2 seconds: reject all sends to simulate saturated buffer
                      console.log(`Mock socket: buffer overflow at ${elapsedTime}ms (congestion)`);
                      const error = internalError('CONGESTION', 'congestion');
                      if (callback) {
                        process.nextTick(() => callback(error));
                      }
                      return;
                    }
                    // After 2 seconds: allow all sends
                    successfulSends++;
                    console.log(`Mock socket: fast send #${successfulSends} at ${elapsedTime}ms (retried packet success)`);
                    return originalSend(buffer, callback);
                  };
                  return realSocket;
                };
              } catch (e) {
                // If unix-dgram is not available, skip
                return done();
              }

              const client = statsd = createHotShotsClient({
                protocol: 'uds',
                path: socketPath,
                udsRetryOptions: {
                  retries: 20,
                  retryDelayMs: 150,
                  maxRetryDelayMs: 800,
                  backoffFactor: 2
                },
                maxBufferSize: 1,
                errorHandler: (err) => {
                  clientErrors++;
                  console.log(`Client error #${clientErrors}: ${err.message || err.code || err}`);
                }
              }, 'client');

              // Send a single packet; it should retry until allowed after 2s
              console.log('Sending a single packet that should retry until success...');
              client.gauge('test.single.metric', 42);

              // Poll every 500ms so we can quit as soon as success criteria are met
              let finished = false;
              const poll = setInterval(() => {
                if (finished) { return; }
                if (successfulSends === 1 && receivedPackets.length === 1) {
                  finished = true;
                  clearInterval(poll);
                  clearTimeout(failSafe);
                  console.log('Early success: single packet delivered after retries.');
                  safeCleanup();
                  done();
                }
              }, 500);

              // Failsafe to end the test even if polling never detects success
              const failSafe = setTimeout(() => {
                if (finished) { return; }
                console.log(`Test completed: ${receivedPackets.length} packets received, ${clientErrors} client errors, ${successfulSends} successful sends after recovery`);
                assert.strictEqual(successfulSends, 1, 'Should succeed exactly once after recovery period');
                assert.strictEqual(receivedPackets.length, 1, 'Server should receive exactly one packet');
                console.log('Test passed: Buffer overflow simulation and recovery demonstrated');
                finished = true;
                clearInterval(poll);
                safeCleanup();
                done();
              }, 5000);
            });
          });
        });
      }
    });
  });
});

/**
 * Return the Node.js error code string for a "bad connection" to a TCP socket
 * (e.g. server not accepting connections).
 *
 * - 'ECONNREFUSED' on Linux
 * - 'ECONNRESET' on macOS
 * - 'not-implemented' on other platforms
 */
function badTCPConnectionCode() {
  if (process.platform === 'linux') {
    return 'ECONNREFUSED';
  }

  if (process.platform === 'darwin') {
    return 'ECONNRESET';
  }

  return 'not-implemented';
}

/**
 * Return the Node.js error code string for a "bad connection" to a UDS
 * (e.g. server not accepting connections or peer reset).
 *
 * - 'ECONNREFUSED' on Linux
 * - 'ECONNRESET' on macOS
 * - 'not-implemented' on other platforms
 */
function badUDSConnectionCode() {
  if (process.platform === 'linux') {
    return 'ECONNREFUSED';
  }

  if (process.platform === 'darwin') {
    return 'ECONNRESET';
  }

  return 'not-implemented';
}

/**
 * Return the Node.js error code string for a "bad descriptor" (e.g. descriptor
 * exists but server is gone).
 *
 * - 'ENOTCONN' on Linux
 * - 'EDESTADDRREQ' on macOS
 * - 'not-implemented' on other platforms
 */
function badTCPDescriptorCode() {
  if (process.platform === 'linux') {
    return 'ENOTCONN';
  }

  if (process.platform === 'darwin') {
    return 'EDESTADDRREQ';
  }

  return 'not-implemented';
}

/**
 * Return system error code for a "bad descriptor" (e.g. descriptor exists
 * but server is gone). Returns the string error code matching Node.js socket error.code.
 *
 * - 'ENOTCONN' on Linux
 * - 'EDESTADDRREQ' on macOS
 * - 'not-implemented' on other platforms
 */
function badUDSDescriptorCode() {
  if (process.platform === 'linux') {
    return 'ENOTCONN';
  }

  if (process.platform === 'darwin') {
    return 'EDESTADDRREQ';
  }

  return 'not-implemented';
}

/**
 * Return the negative numeric errno that `unix-dgram` sets on `err.code` for a
 * "bad connection" UDS failure. unix-dgram does `err.code = errorno` where
 * errorno is a negative errno (e.g. -111 for ECONNREFUSED on Linux), not a
 * string name. This is the code the real UDS transport produces.
 *
 * - -ECONNREFUSED on Linux
 * - -ECONNRESET on macOS
 * - null on other platforms
 */
function badUDSNumericCode() {
  const errno = require('os').constants.errno; // eslint-disable-line global-require
  if (process.platform === 'linux') {
    return -errno.ECONNREFUSED;
  }

  if (process.platform === 'darwin') {
    return -errno.ECONNRESET;
  }

  return null;
}
