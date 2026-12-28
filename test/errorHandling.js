const assert = require('assert');
const constants = require('../lib/constants');
const dns = require('dns');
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
    stream.writableLength = 0;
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
    } catch (err) {
      console.error = originalConsoleError;
      throw err;
    } finally {
      statsd.dnsError = undefined;
    }

    // The cached DNS error reaches errorHandler on a later tick.
    setImmediate(() => {
      console.error = originalConsoleError;
      const contained = logged.filter(msg => msg.includes('handler boom'));
      assert.strictEqual(contained.length, 1,
        `the throw should be reported once with console.error, saw ${JSON.stringify(logged)}`);
      done();
    });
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

    // eslint-disable-next-line no-empty-function
    const ignoreFailure = () => {};

    afterEach(() => {
      net.connect = originalConnect;
      console.error = originalConsoleError;
    });

    /**
     * Sends on a tcp client that has lost its socket and cannot build another,
     * and passes on what console.error was given during that send and the
     * deferred failure report after it.
     * @param {Object} opts - the client options
     * @param {Function} callback - called with the logged messages
     * @returns {void}
     */
    const sendWithoutSocket = (opts, callback) => {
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
      } catch (err) {
        console.error = originalConsoleError;
        throw err;
      } finally {
        net.connect = originalConnect;
      }
      // The failure reaches errorHandler on a later tick.
      setImmediate(() => {
        console.error = originalConsoleError;
        callback(logged);
      });
    };

    it('should log the failure when there is no errorHandler', done => {
      server = createServer('tcp', opts => {
        sendWithoutSocket(opts, logged => {
          const lines = logged.filter(msg => msg.includes('Socket not created properly'));
          assert.strictEqual(lines.length, 1, `the failure should be logged once, saw ${JSON.stringify(logged)}`);
          done();
        });
      });
    });

    it('should contain an errorHandler that throws', done => {
      server = createServer('tcp', opts => {
        sendWithoutSocket(Object.assign(opts, {
          errorHandler(err) {
            throw new Error(`handler boom for ${err.message}`);
          }
        }), logged => {
          const expected = 'handler boom for Error sending hot-shots message: Error: Socket not created properly';
          const contained = logged.filter(msg => msg.includes(expected));
          assert.strictEqual(contained.length, 1,
            `the throw should be reported once with console.error, saw ${JSON.stringify(logged)}`);
          done();
        });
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
        client.close(() => {
          const failedSends = seen.filter(msg => msg.includes('Socket not created properly')).length;
          assert.deepStrictEqual(attempts, [1, 1, 2], 'there should be one attempt per rate limit');
          assert.strictEqual(failedSends, 15, 'every failed send should still be reported');
          done();
        });
      });
    });

    it('should create the socket on a send after the rate limit has passed', done => {
      server = createServer('tcp', opts => {
        clock = sinon.useFakeTimers({ toFake: ['Date'] });
        sendWithoutSocket(opts, () => {
          // The server can be reached again from here on.
          statsd.increment('inside.limit', ignoreFailure);
          const insideLimit = statsd.socket;
          clock.tick(1000);
          statsd.increment('after.limit', ignoreFailure);
          assert.strictEqual(insideLimit, null, 'the socket should not be created inside the rate limit');
          assert.ok(statsd.socket, 'the socket should be created once the rate limit has passed');
          done();
        });
      });
    });

    it('should create the socket on a send after the clock is set back', done => {
      server = createServer('tcp', opts => {
        clock = sinon.useFakeTimers({ now: 7200000, toFake: ['Date'] });
        sendWithoutSocket(opts, () => {
          // The server can be reached again from here on.
          clock.setSystemTime(3600000);
          statsd.increment('after.clock.change', ignoreFailure);
          assert.ok(statsd.socket, 'the socket should be created without waiting for the clock to catch up');
          done();
        });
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

  describe('an errorHandler that sends a metric on every failure', () => {
    const originalConsoleError = console.error;

    afterEach(() => {
      console.error = originalConsoleError;
      sinon.restore();
    });

    /**
     * Builds a udp client whose errorHandler sends a metric each time it runs,
     * and records what reaches errorHandler and console.error. The resends are
     * capped so that a loop still ends.
     * @param {Object} opts - client options added to the defaults
     * @param {Function} [resend] - sends the handler's metric, given the client
     * @returns {Object} the client, the errors errorHandler got, and the console lines
     */
    const createResendingClient = (opts, resend) => {
      const state = { handlerErrors: [], logged: [] };
      console.error = msg => state.logged.push(String(msg));
      state.client = createHotShotsClient(Object.assign({
        host: '127.0.0.1',
        port: 8125,
        errorHandler(err) {
          state.handlerErrors.push(err);
          if (state.handlerErrors.length < 50) {
            (resend || (client => client.increment('from.handler')))(state.client);
          }
        }
      }, opts), 'client');
      return state;
    };

    /**
     * Closes the client, sends one metric, and calls back once the failures
     * that send causes have had time to arrive.
     * @param {Object} state - from createResendingClient
     * @param {Function} callback - called after the failures have settled
     * @returns {void}
     */
    const sendAfterClose = (state, callback) => {
      state.client.close(() => {
        state.client.increment('after.close');
        setTimeout(() => {
          console.error = originalConsoleError;
          callback();
        }, 50);
      });
    };

    /**
     * Makes every send on the client's socket fail on a later tick, as a
     * transport that keeps failing does.
     * @param {Client} client - the client whose sends fail
     * @returns {Function} puts the socket's own send back
     */
    const failEverySend = client => {
      const socket = client.socket;
      const realSend = socket.send;
      socket.send = (buf, callback) => setImmediate(() => callback(new Error('agent down')));
      return () => {
        socket.send = realSend;
      };
    };

    /**
     * Takes the client's socket away, so every send fails as one with no socket.
     * @param {Client} client - the client whose socket is removed
     * @returns {Function} puts the socket back
     */
    const removeSocket = client => {
      const socket = client.socket;
      client.socket = null;
      return () => {
        client.socket = socket;
      };
    };

    /**
     * Waits for the failures to settle, puts the socket's sends back, closes
     * the client, and calls back with what errorHandler and the console saw.
     * @param {Object} state - from createResendingClient
     * @param {Function} restoreSends - undoes failEverySend or removeSocket
     * @param {number} wait - how long to let failures arrive, in ms
     * @param {Function} callback - given the errorHandler error messages
     * @returns {void}
     */
    const settleAndClose = (state, restoreSends, wait, callback) => {
      setTimeout(() => {
        console.error = originalConsoleError;
        restoreSends();
        state.client.close(() => callback(state.handlerErrors.map(err => err.message)));
      }, wait);
    };

    it('should pass a failed metric sent on another client to that client\'s own errorHandler', done => {
      const backupErrors = [];
      const backup = createHotShotsClient({
        host: '127.0.0.1',
        port: 8125,
        errorHandler: err => backupErrors.push(err.message)
      }, 'client');
      const restoreBackup = failEverySend(backup);
      const state = createResendingClient({}, () => backup.increment('primary.failed'));
      const restoreSends = failEverySend(state.client);
      state.client.increment('app.metric');
      settleAndClose(state, restoreSends, 50, messages => {
        restoreBackup();
        backup.close(() => {
          assert.strictEqual(messages.length, 1);
          assert.deepStrictEqual(backupErrors, ['Error sending hot-shots message: Error: agent down']);
          done();
        });
      });
    });

    [
      { name: 'one metric', stat: 'from.backup' },
      { name: 'a multi-metric send', stat: ['from.backup', 'from.backup.too'] }
    ].forEach(({ name, stat }) => {
      [
        { failure: 'a transport that keeps failing', breakSends: failEverySend },
        { failure: 'a missing socket', breakSends: removeSocket }
      ].forEach(({ failure, breakSends }) => {
        it(`should not loop when two errorHandlers each send ${name} on the other client, with ${failure}`, done => {
          let backupCalls = 0;
          const state = createResendingClient({}, () => backup.increment('from.primary'));
          const backup = createHotShotsClient({
            host: '127.0.0.1',
            port: 8125,
            errorHandler: () => {
              backupCalls++;
              if (backupCalls < 50) {
                state.client.increment(stat);
              }
            }
          }, 'client');
          const restoreBackup = breakSends(backup);
          const restoreSends = breakSends(state.client);
          state.client.increment('app.metric');
          settleAndClose(state, restoreSends, 100, messages => {
            restoreBackup();
            backup.close(() => {
              assert.strictEqual(messages.length, 1, `the primary's errorHandler ran ${messages.length} times`);
              assert.strictEqual(backupCalls, 1, `the backup's errorHandler ran ${backupCalls} times`);
              assert.strictEqual(state.logged.length, 1,
                `the last failure should be logged, saw ${JSON.stringify(state.logged)}`);
              done();
            });
          });
        });
      });
    });

    [
      { name: 'a transport that keeps failing', failure: 'agent down', breakSends: failEverySend },
      { name: 'a missing socket', failure: 'Socket not created properly', breakSends: removeSocket }
    ].forEach(({ name, failure, breakSends }) => {
      it(`should log a failed flush that errorHandler causes by overflowing the buffer, with ${name}`, done => {
        // The handler's metric does not fit beside the app's, so sending it
        // flushes the app's metric from inside errorHandler.
        const state = createResendingClient({ maxBufferSize: 30, bufferFlushInterval: 60000 },
          client => client.increment('handler.metric.long.name'));
        const socket = state.client.socket;
        const restoreSends = breakSends(state.client);
        state.client.increment('app.metric');
        socket.emit('error', new Error('socket trouble'));
        settleAndClose(state, restoreSends, 50, messages => {
          assert.deepStrictEqual(messages, ['socket trouble']);
          const logged = state.logged.filter(msg => msg.includes(failure));
          assert.strictEqual(logged.length, 1,
            `the failed flush should be logged once, saw ${JSON.stringify(state.logged)}`);
          done();
        });
      });
    });

    [
      { mode: 'buffered', opts: { maxBufferSize: 1000, bufferFlushInterval: 60000 } },
      { mode: 'aggregated', opts: { aggregation: { flushInterval: 60000 } } }
    ].forEach(({ mode, opts }) => {
      it(`should call errorHandler again only on the next flush for a metric it sends, ${mode}`, done => {
        const state = createResendingClient(opts);
        const restoreSends = failEverySend(state.client);
        state.client.increment('app.metric');
        state.client.flush();
        setTimeout(() => {
          const afterFirstFlush = state.handlerErrors.length;
          // Holds only the metric errorHandler sent for the first failure.
          state.client.flush();
          settleAndClose(state, restoreSends, 50, messages => {
            assert.strictEqual(afterFirstFlush, 1);
            assert.strictEqual(messages.length, 2,
              `errorHandler should see one failure per flush, saw ${JSON.stringify(messages)}`);
            done();
          });
        }, 50);
      });
    });

    /**
     * Wraps a resend so that only the first errorHandler call makes it, since a
     * metric sent from a later callback reaches errorHandler again.
     * @param {Function} resend - given the client
     * @returns {Function} the wrapped resend
     */
    const onlyOnce = resend => {
      let called = false;
      return client => {
        if (!called) {
          called = true;
          resend(client);
        }
      };
    };

    it('should not recurse when the socket of an errorHandler\'s own metric cannot be created', done => {
      const state = createResendingClient({
        protocol: 'uds',
        path: '/tmp/hot-shots-no-such-dir/no.sock',
        maxBufferSize: 0
      }, client => {
        // The constructor reports its own failure before there is a client.
        if (client) {
          client.increment('from.handler');
        }
      });
      state.handlerErrors.length = 0;
      state.client.increment('app.metric');
      setTimeout(() => {
        console.error = originalConsoleError;
        state.client.close(() => {
          // The app metric's failed creation and its failed send. The metric
          // sent from that second report is inside the restart rate limit, so
          // it does not try the creation again.
          assert.strictEqual(state.handlerErrors.length, 2,
            `errorHandler should be called a fixed number of times, saw ${state.handlerErrors.length}`);
          done();
        });
      }, 50);
    });

    it('should log a failed metric sent from a flush callback that runs inside errorHandler', done => {
      let ranInside = false;
      const state = createResendingClient({}, onlyOnce(client => {
        let returned = false;
        // Nothing is buffered or in flight, so the flush calls back on this stack.
        client.flush(() => {
          ranInside = !returned;
          client.increment('after.flush');
        });
        returned = true;
      }));
      const restoreSends = failEverySend(state.client);
      state.client.socket.emit('error', new Error('socket trouble'));
      settleAndClose(state, restoreSends, 50, messages => {
        assert.ok(ranInside, 'the flush callback should run before flush returns');
        assert.deepStrictEqual(messages, ['socket trouble']);
        const logged = state.logged.filter(msg => msg.includes('agent down'));
        assert.strictEqual(logged.length, 1,
          `the flush callback's failed metric should be logged once, saw ${JSON.stringify(state.logged)}`);
        done();
      });
    });

    it('should pass a failed metric to errorHandler when sent from a flush callback that runs after it returns', done => {
      const state = createResendingClient({}, onlyOnce(client => {
        client.flush(() => client.increment('after.flush'));
      }));
      const restoreSends = failEverySend(state.client);
      // The first failure's errorHandler flushes while the second send is in
      // flight, so that flush calls back only once the second send drains.
      state.client.increment('app.one');
      state.client.increment('app.two');
      settleAndClose(state, restoreSends, 50, messages => {
        assert.strictEqual(messages.length, 3,
          `errorHandler should see both app metrics and the flush callback's fail, saw ${JSON.stringify(messages)}`);
        assert.deepStrictEqual(state.logged, []);
        done();
      });
    });

    it('should pass a failed metric to errorHandler when sent from the callback of a close it made', done => {
      const state = createResendingClient({}, onlyOnce(client => {
        client.close(() => {
          client.increment('after.close');
          setTimeout(() => {
            console.error = originalConsoleError;
            const messages = state.handlerErrors.map(err => err.message);
            assert.strictEqual(messages.length, 2,
              `errorHandler should see the socket error and the failed send, saw ${JSON.stringify(messages)}`);
            assert.ok(messages[1].includes('Not running'), messages[1]);
            assert.deepStrictEqual(state.logged, []);
            done();
          }, 50);
        });
      }));
      state.client.socket.emit('error', new Error('socket trouble'));
    });

    it('should log a failed metric sent from errorHandler rather than pass it back to errorHandler', done => {
      const state = createResendingClient({});
      sendAfterClose(state, () => {
        assert.strictEqual(state.handlerErrors.length, 1,
          `errorHandler should see only the failed send after close, saw ${state.handlerErrors.length}`);
        const logged = state.logged.filter(msg => msg.includes('Not running'));
        assert.strictEqual(logged.length, 1,
          `the handler's failed send should be logged once, saw ${JSON.stringify(state.logged)}`);
        done();
      });
    });

    it('should log a metric errorHandler sends to a closed cacheDns client rather than pass it back', done => {
      sinon.stub(dns, 'lookup').callsFake((host, options, callback) => {
        (typeof options === 'function' ? options : callback)(null, '127.0.0.1', 4);
      });
      const state = createResendingClient({ host: 'statsd.example', cacheDns: true });
      sendAfterClose(state, () => {
        assert.strictEqual(state.handlerErrors.length, 1,
          `errorHandler should see only the refused send after close, saw ${state.handlerErrors.length}`);
        assert.strictEqual(state.handlerErrors[0].code, constants.DNS_CLOSED_CODE);
        assert.strictEqual(state.handlerErrors[0].hotShotsCode, constants.DNS_CLOSED_CODE);
        const logged = state.logged.filter(msg => msg.includes('no longer accepted'));
        assert.strictEqual(logged.length, 1,
          `the handler's refused send should be logged once, saw ${JSON.stringify(state.logged)}`);
        done();
      });
    });

    it('should log a failed array of metrics sent from errorHandler rather than pass it back', done => {
      const state = createResendingClient({}, client => {
        client.increment(['first.from.handler', 'second.from.handler']);
      });
      sendAfterClose(state, () => {
        assert.strictEqual(state.handlerErrors.length, 1,
          `errorHandler should see only the failed send after close, saw ${state.handlerErrors.length}`);
        const logged = state.logged.filter(msg => msg.includes('Not running'));
        assert.strictEqual(logged.length, 1,
          `the handler's failed array send should be logged once, saw ${JSON.stringify(state.logged)}`);
        done();
      });
    });

    [
      { name: 'one metric', stat: 'from.listener', failures: 1 },
      { name: 'a multi-metric send', stat: ['from.listener', 'from.listener.too'], failures: 2 }
    ].forEach(({ name, stat, failures }) => {
      it(`should log rather than emit the failure of ${name} sent from a socket error listener`, done => {
        const state = createResendingClient({ errorHandler: undefined });
        const restoreSends = failEverySend(state.client);
        const heard = [];
        state.client.socket.on('error', err => {
          heard.push(err.message);
          // Capped so that a loop still ends.
          if (heard.length < 50) {
            state.client.increment(stat);
          }
        });
        state.client.increment('app.metric');
        setTimeout(() => {
          const heardFirst = heard.length;
          state.logged.length = 0;
          // A later failure of the application's own still reaches the listener.
          state.client.increment('app.metric.two');
          settleAndClose(state, restoreSends, 50, () => {
            assert.strictEqual(heardFirst, 1, `the listener should hear only the app's failure, heard ${heardFirst}`);
            assert.strictEqual(heard.length, 2, `the listener should hear the second failure, heard ${heard.length}`);
            const logged = state.logged.filter(msg => msg.includes('sent from inside a socket error listener'));
            assert.strictEqual(logged.length, failures,
              `the listener's failed metrics should each be logged once, saw ${JSON.stringify(state.logged)}`);
            done();
          });
        }, 50);
      });
    });

    it('should still give a metric errorHandler sends with a callback its failure', done => {
      const callbackErrors = [];
      const state = createResendingClient({}, client => {
        client.increment('from.handler', 1, 1, [], err => callbackErrors.push(err));
      });
      sendAfterClose(state, () => {
        assert.strictEqual(state.handlerErrors.length, 1);
        assert.strictEqual(callbackErrors.length, 1, 'the handler\'s send should call back once');
        assert.ok(callbackErrors[0] && callbackErrors[0].message.includes('Not running'),
          `the callback should get the send failure, got ${callbackErrors[0]}`);
        done();
      });
    });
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

  describe('a send callback that throws on a deferred failure', () => {
    let savedUncaught;
    let uncaught;

    beforeEach(() => {
      // Swapped out so an escaping throw is recorded rather than failing the run
      // from mocha's own handler, which would hide what the assertion checks.
      savedUncaught = process.listeners('uncaughtException');
      process.removeAllListeners('uncaughtException');
      uncaught = [];
      process.on('uncaughtException', err => uncaught.push(err));
    });

    afterEach(() => {
      process.removeAllListeners('uncaughtException');
      savedUncaught.forEach(listener => process.on('uncaughtException', listener));
    });

    /**
     * Sends one metric whose callback throws, then checks a tick later that the
     * throw was contained and reported rather than escaping.
     * @param {Function} breakClient - puts statsd into a state that fails the send
     * @param {Function} done - mocha callback
     * @returns {void}
     */
    const assertContained = (breakClient, done) => {
      const originalConsoleError = console.error;
      const logged = [];
      console.error = msg => logged.push(String(msg));
      statsd = createHotShotsClient({ protocol: 'stream', stream: new EventEmitter() }, 'client');
      statsd.socket.close = () => {}; // eslint-disable-line no-empty-function
      breakClient(statsd);
      statsd.increment('a', 1, () => {
        throw new Error('callback boom');
      });
      setTimeout(() => {
        console.error = originalConsoleError;
        statsd = null;
        // Passed to done rather than thrown: a throw here would land in the
        // swapped-in uncaughtException listener and the test would time out.
        try {
          assert.deepStrictEqual(uncaught.map(err => err.message), [],
            'the throw must not escape as an uncaught exception');
          assert.ok(logged.some(msg => msg.includes('callback boom')),
            `the throw should be reported with console.error, saw ${JSON.stringify(logged)}`);
          done();
        } catch (assertErr) {
          done(assertErr);
        }
      }, 20);
    };

    it('is contained for a cached DNS error', done => {
      assertContained(client => {
        client.dnsError = new Error('cached lookup failure');
      }, done);
    });

    it('is contained when the transport throws synchronously', done => {
      assertContained(client => {
        client.socket.send = () => {
          throw new Error('sync transport failure');
        };
      }, done);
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
              assert.strictEqual(e.message, `Error sending hot-shots message: ${err}`);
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

          it('should send the rest of a burst on the replacement once a send finds the socket destroyed', (done) => {
            withDestroyedSocket({
              // eslint-disable-next-line no-empty-function
              errorHandler() {}
            }, () => {
              const errors = [];
              let calledBack = 0;
              /**
               * Records one send's result, and asserts once all have called back.
               * @param {number} i - the send's position in the burst
               * @returns {Function} the send callback
               */
              const onSent = i => err => {
                errors[i] = err;
                calledBack++;
                if (calledBack !== 4) {
                  return;
                }
                ignoreErrors = true;
                statsd.close(() => {
                  statsd = null;
                  try {
                    assert.strictEqual(errors[0] && errors[0].code, 'ERR_SOCKET_DESTROYED',
                      'the send that found the socket destroyed should fail');
                    assert.deepStrictEqual(errors.slice(1), [null, null, null],
                      'the rest of the burst should go out on the replacement');
                    done();
                  } catch (assertErr) {
                    done(assertErr);
                  }
                });
              };
              // A synchronous burst, as an unbuffered client sends one.
              for (let i = 0; i < 4; i++) {
                statsd.increment(`burst.${i}`, onSent(i));
              }
            });
          });

          it('should not throw out of a send when closing the destroyed socket throws', (done) => {
            const reported = [];
            withDestroyedSocket({
              errorHandler: err => reported.push(err.message)
            }, () => {
              reported.length = 0;
              const originalConnect = net.connect;
              const opened = [];
              net.connect = (...args) => {
                const socket = originalConnect(...args);
                opened.push(socket);
                return socket;
              };
              const destroyedSocket = statsd.socket;
              const originalClose = destroyedSocket.close;
              destroyedSocket.close = () => {
                destroyedSocket.close = originalClose;
                throw new Error('close blew up');
              };
              let thrown = null;
              let sendError = null;
              try {
                statsd.increment('finds.destroyed', err => {
                  sendError = err;
                });
              } catch (err) {
                thrown = err;
              }
              setTimeout(() => {
                net.connect = originalConnect;
                // The first replacement was never used, so nothing else closes it.
                opened[0].destroy();
                ignoreErrors = true;
                statsd.close(() => {
                  statsd = null;
                  try {
                    assert.strictEqual(thrown, null, 'the send should not throw');
                    assert.deepStrictEqual(reported, ['close blew up']);
                    assert.strictEqual(sendError && sendError.code, 'ERR_SOCKET_DESTROYED');
                    done();
                  } catch (assertErr) {
                    done(assertErr);
                  }
                });
              }, 50);
            });
          });

          it('should keep the replacement when the failure that led to it is reported past the rate limit', (done) => {
            withDestroyedSocket({
              // eslint-disable-next-line no-empty-function
              errorHandler() {}
            }, () => {
              statsd.increment('finds.destroyed');
              const replacement = statsd.socket;
              // As if the event loop were blocked before the deferred report.
              Date.now = () => realDateNow() + 120000;
              // Past the deferred failure report.
              setTimeout(() => {
                Date.now = realDateNow;
                const current = statsd.socket;
                ignoreErrors = true;
                statsd.close(() => {
                  statsd = null;
                  try {
                    assert.strictEqual(current, replacement, 'the healthy replacement should not be replaced');
                    done();
                  } catch (assertErr) {
                    done(assertErr);
                  }
                });
              }, 50);
            });
          });

          it('should send the rest of a burst on the replacement with no errorHandler or callback', (done) => {
            withDestroyedSocket({}, received => {
              const originalConsoleError = console.error;
              // The send that finds the socket destroyed is logged.
              // eslint-disable-next-line no-empty-function
              console.error = () => {};
              for (let i = 0; i < 4; i++) {
                statsd.increment(`burst.${i}`);
              }
              setTimeout(() => {
                console.error = originalConsoleError;
                ignoreErrors = true;
                const text = received();
                statsd.close(() => {
                  statsd = null;
                  try {
                    ['burst.1:', 'burst.2:', 'burst.3:'].forEach(name => {
                      assert.ok(text.includes(name), `the agent should receive ${name} saw ${JSON.stringify(text)}`);
                    });
                    done();
                  } catch (assertErr) {
                    done(assertErr);
                  }
                });
              }, 200);
            });
          });

          it('should try a failed send\'s socket replacement once with no errorHandler or callback', (done) => {
            withDestroyedSocket({}, () => {
              const originalConnect = net.connect;
              const originalConsoleError = console.error;
              const logged = [];
              net.connect = () => {
                throw new Error('connect refused');
              };
              console.error = msg => logged.push(String(msg));
              statsd.increment('finds.destroyed');
              // Past the deferred failure report, where the failure is also
              // emitted on the socket.
              setTimeout(() => {
                net.connect = originalConnect;
                console.error = originalConsoleError;
                ignoreErrors = true;
                statsd.close(() => {
                  statsd = null;
                  try {
                    const attempts = logged.filter(msg => msg.includes('Could not replace tcp connection'));
                    assert.strictEqual(attempts.length, 1,
                      `the replacement should be tried once, saw ${JSON.stringify(logged)}`);
                    done();
                  } catch (assertErr) {
                    done(assertErr);
                  }
                });
              }, 50);
            });
          });

          it('should try a failed send\'s socket replacement once with an errorHandler', (done) => {
            const handled = [];
            withDestroyedSocket({
              errorHandler(err) {
                handled.push(err.message);
              }
            }, () => {
              const originalConnect = net.connect;
              net.connect = () => {
                throw new Error('connect refused');
              };
              statsd.increment('finds.destroyed');
              // Past the deferred failure report, which also reaches
              // errorHandler.
              setTimeout(() => {
                net.connect = originalConnect;
                ignoreErrors = true;
                statsd.close(() => {
                  statsd = null;
                  try {
                    const attempts = handled.filter(msg => msg.includes('Could not replace tcp connection'));
                    assert.strictEqual(attempts.length, 1,
                      `the replacement should be tried once, saw ${JSON.stringify(handled)}`);
                    done();
                  } catch (assertErr) {
                    done(assertErr);
                  }
                });
              }, 50);
            });
          });

          it('should not retry a failing socket replacement from an errorHandler that sends a metric', (done) => {
            let armed = false;
            let depth = 0;
            let maxDepth = 0;
            let calls = 0;
            withDestroyedSocket({
              errorHandler() {
                if (!armed) {
                  return;
                }
                calls++;
                depth++;
                maxDepth = Math.max(maxDepth, depth);
                // Bounded so the test ends even when the replacement recurses.
                if (depth < 5 && calls < 20) {
                  statsd.increment('from.handler');
                }
                depth--;
              }
            }, () => {
              const originalConnect = net.connect;
              net.connect = () => {
                throw new Error('connect refused');
              };
              armed = true;
              statsd.increment('finds.destroyed');
              setTimeout(() => {
                net.connect = originalConnect;
                armed = false;
                ignoreErrors = true;
                statsd.close(() => {
                  statsd = null;
                  try {
                    // One level for a send failure, and one for the failed
                    // replacement a send from that handler tries. Deeper means
                    // a send from the handler retried a replacement that was
                    // still failing on the same stack.
                    assert.ok(maxDepth <= 2, `the errorHandler re-entered ${maxDepth} deep`);
                    done();
                  } catch (assertErr) {
                    done(assertErr);
                  }
                });
              }, 50);
            });
          });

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

          it('should emit a send failure on the socket that made the send once that socket is replaced', (done) => {
            withDestroyedSocket({}, () => {
              const sentOn = statsd.socket;
              const seen = [];
              const logged = [];
              const originalConsoleError = console.error;
              sentOn.on('error', err => seen.push(err.message));
              console.error = msg => logged.push(String(msg));
              statsd.increment('finds.destroyed');
              // Past the deferred failure report.
              setTimeout(() => {
                console.error = originalConsoleError;
                const replaced = statsd.socket !== sentOn;
                ignoreErrors = true;
                statsd.close(() => {
                  statsd = null;
                  try {
                    assert.ok(replaced, 'the destroyed socket should have been replaced');
                    assert.ok(seen.some(msg => msg.includes('Socket is destroyed')),
                      `the failure should reach the socket that made the send, saw ${JSON.stringify(seen)}`);
                    assert.strictEqual(logged.filter(msg => msg.includes('Socket is destroyed')).length, 1,
                      `the failure should be logged once, saw ${JSON.stringify(logged)}`);
                    done();
                  } catch (assertErr) {
                    done(assertErr);
                  }
                });
              }, 50);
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

          it('should send the rest of a burst on the replacement once a send fails with a connection error', (done) => {
            const code = badUDSConnectionCode();
            server = createServer('uds', opts => {
              // unix-dgram calls its send callback synchronously. The first
              // socket fails every send, as one connected to a receiver that
              // has gone away does. Its replacement is a real socket.
              const unixDgramModule = require('unix-dgram'); // eslint-disable-line global-require
              const realCreateSocket = unixDgramModule.createSocket;
              unixDgramModule.createSocket = function(type) {
                const realSocket = realCreateSocket(type);
                realSocket.send = function(buffer, callback) {
                  callback(internalError(code, 'bad connection'));
                };
                return realSocket;
              };
              try {
                statsd = createHotShotsClient(Object.assign(opts, {
                  protocol: 'uds',
                  maxBufferSize: 0,
                  // eslint-disable-next-line no-empty-function
                  errorHandler() {}
                }), 'client');
              } finally {
                unixDgramModule.createSocket = realCreateSocket;
              }
              // Old enough to clear the graceful-restart rate limit.
              statsd.socket.createdAt = Date.now() - 60000;
              const errors = [];
              let calledBack = 0;
              /**
               * Records one send's result, and asserts once all have called back.
               * @param {number} i - the send's position in the burst
               * @returns {Function} the send callback
               */
              const onSent = i => err => {
                errors[i] = err;
                calledBack++;
                if (calledBack !== 4) {
                  return;
                }
                ignoreErrors = true;
                // The uds transport emits 'close' synchronously inside close(),
                // so assert on a later tick: a throw here would escape into
                // _close() and call this callback again.
                statsd.close(() => setImmediate(() => {
                  // Closed here, since afterEach only recognizes a uds server
                  // through the client. A unix-dgram close is synchronous.
                  server.close();
                  server = null;
                  statsd = null;
                  try {
                    assert.strictEqual(errors[0] && errors[0].code, code,
                      'the send that failed should report its connection error');
                    assert.deepStrictEqual(errors.slice(1), [null, null, null],
                      'the rest of the burst should go out on the replacement');
                    done();
                  } catch (assertErr) {
                    done(assertErr);
                  }
                }));
              };
              // A synchronous burst, as an unbuffered client sends one.
              for (let i = 0; i < 4; i++) {
                statsd.increment(`burst.${i}`, onSent(i));
              }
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

            it('should still deliver a retry that lands inside close()\'s drain budget', (done) => {
              const socketPath = path.join(__dirname, 'test-retry-drain.sock');
              const received = [];
              const udsServer = createUdsTestServer(socketPath, buf => received.push(buf.toString()));

              if (!udsServer) {
                return done();
              }

              // First attempt reports congestion; the retry falls at the default
              // 100ms, well inside the drain budget (closingFlushInterval * 11).
              const unixDgramModule = require('unix-dgram'); // eslint-disable-line global-require
              const realCreateSocket = unixDgramModule.createSocket;
              let attempts = 0;
              unixDgramModule.createSocket = function(type) {
                const realSocket = realCreateSocket(type);
                const realSend = realSocket.send.bind(realSocket);
                realSocket.send = function(buffer, callback) {
                  attempts++;
                  if (attempts === 1) {
                    return process.nextTick(() => callback(internalError('CONGESTION', 'congestion')));
                  }
                  return realSend(buffer, callback);
                };
                return realSocket;
              };

              // Not assigned to the shared `statsd`; this test closes it itself.
              const client = createHotShotsClient({
                protocol: 'uds',
                path: socketPath,
                maxBufferSize: 0
              }, 'client');

              client.timing('drain.retry.metric', 100);

              // Closing while the retry is still in backoff must not abandon it:
              // the drain wait exists precisely to let an in-flight send finish,
              // and cancelling retries any earlier would drop this metric.
              client.close(() => {
                setTimeout(() => {
                  unixDgramModule.createSocket = realCreateSocket;
                  udsServer.cleanup();
                  assert.strictEqual(attempts, 2, 'the retry should have been attempted');
                  assert.ok(received.some(msg => msg.includes('drain.retry.metric')),
                    `the retried metric should still be delivered, saw ${JSON.stringify(received)}`);
                  done();
                }, 150);
              });
            });

            it('should abandon a retry still waiting out its backoff when close() runs', (done) => {
              const socketPath = path.join(__dirname, 'test-retry-abandon.sock');
              const udsServer = createUdsTestServer(socketPath);

              if (!udsServer) {
                return done();
              }

              // Every attempt reports congestion, so the send is always sitting in
              // a backoff timer rather than completing.
              const unixDgramModule = require('unix-dgram'); // eslint-disable-line global-require
              const realCreateSocket = unixDgramModule.createSocket;
              unixDgramModule.createSocket = function(type) {
                const realSocket = realCreateSocket(type);
                realSocket.send = function(buffer, callback) {
                  process.nextTick(() => callback(internalError('CONGESTION', 'congestion')));
                };
                return realSocket;
              };

              // Deliberately not assigned to the shared `statsd`: this test closes
              // the client itself, and letting afterEach close it again races that
              // close and trips a native assertion inside unix-dgram.
              const client = createHotShotsClient({
                protocol: 'uds',
                path: socketPath,
                udsRetryOptions: {
                  // Long enough that the retry is certainly still pending at close.
                  retries: 5,
                  retryDelayMs: 2000,
                  backoffFactor: 2
                },
                maxBufferSize: 0
              }, 'client');

              const state = { err: 'not called' };
              client.timing('test.timer', 100, (err) => {
                state.err = err;
              });

              // Let the first attempt fail and schedule its retry, then close.
              setTimeout(() => {
                client.close(() => {
                  setImmediate(() => {
                    unixDgramModule.createSocket = realCreateSocket;
                    udsServer.cleanup();
                    assert.ok(state.err && state.err !== 'not called',
                      'the abandoned retry should fail its callback rather than hang');
                    assert.strictEqual(state.err.code, constants.UDS_RETRY_CANCELLED_CODE);
                    assert.strictEqual(state.err.hotShotsCode, constants.UDS_RETRY_CANCELLED_CODE);
                    done();
                  });
                });
              }, 50);
            });

            it('should not call back a non-retryable uds failure on the calling frame', (done) => {
              const socketPath = path.join(__dirname, 'test-sync-fail.sock');
              const udsServer = createUdsTestServer(socketPath);
              if (!udsServer) {
                return done();
              }

              // unix-dgram calls its send callback synchronously. Mirror that
              // with an error that is not retried.
              const unixDgramModule = require('unix-dgram'); // eslint-disable-line global-require
              const realCreateSocket = unixDgramModule.createSocket;
              unixDgramModule.createSocket = function(type) {
                const realSocket = realCreateSocket(type);
                realSocket.send = function(buffer, callback) {
                  callback(internalError('EBADF', 'send EBADF'));
                };
                return realSocket;
              };
              const client = createHotShotsClient({ protocol: 'uds', path: socketPath, maxBufferSize: 0 }, 'client');
              unixDgramModule.createSocket = realCreateSocket;

              const state = { onCallingFrame: true, ranOnCallingFrame: null, error: null };
              client.increment('sync.fail', err => {
                state.error = err;
                state.ranOnCallingFrame = state.onCallingFrame;
              });
              state.onCallingFrame = false;

              setImmediate(() => {
                // The uds transport emits 'close' synchronously inside close(),
                // so assert on a later tick: a throw here would escape into
                // _close() and call this callback a second time.
                client.close(() => setImmediate(() => {
                  udsServer.cleanup();
                  assert.ok(state.error, 'the send should fail');
                  assert.strictEqual(state.ranOnCallingFrame, false,
                    'the failure callback must not run on the calling frame');
                  done();
                }));
              });
            });

            it('should call a uds send callback once when it throws on success', (done) => {
              const socketPath = path.join(__dirname, 'test-sync-throw.sock');
              const udsServer = createUdsTestServer(socketPath);
              if (!udsServer) {
                return done();
              }

              const unixDgramModule = require('unix-dgram'); // eslint-disable-line global-require
              const realCreateSocket = unixDgramModule.createSocket;
              unixDgramModule.createSocket = function(type) {
                const realSocket = realCreateSocket(type);
                realSocket.send = function(buffer, callback) {
                  callback();
                };
                return realSocket;
              };
              const client = createHotShotsClient({ protocol: 'uds', path: socketPath, maxBufferSize: 0 }, 'client');
              unixDgramModule.createSocket = realCreateSocket;

              const originalConsoleError = console.error;
              const logged = [];
              console.error = msg => logged.push(String(msg));
              let calls = 0;
              client.increment('throws', () => {
                calls++;
                throw new Error('callback boom');
              });

              setImmediate(() => {
                console.error = originalConsoleError;
                // Asserted on a later tick; see the calling-frame test above.
                client.close(() => setImmediate(() => {
                  udsServer.cleanup();
                  assert.strictEqual(calls, 1, `the callback should run once, ran ${calls} times`);
                  assert.ok(logged.some(msg => msg.includes('callback boom')),
                    `the throw should be reported, saw ${JSON.stringify(logged)}`);
                  done();
                }));
              });
            });

            it('should call back once when uds retries are exhausted', (done) => {
              const socketPath = path.join(__dirname, 'test-retry-exhaust.sock');
              const udsServer = createUdsTestServer(socketPath);
              if (!udsServer) {
                return done();
              }

              const unixDgramModule = require('unix-dgram'); // eslint-disable-line global-require
              const realCreateSocket = unixDgramModule.createSocket;
              unixDgramModule.createSocket = function(type) {
                const realSocket = realCreateSocket(type);
                realSocket.send = function(buffer, callback) {
                  callback(internalError('CONGESTION', 'congestion'));
                };
                return realSocket;
              };
              const client = createHotShotsClient({
                protocol: 'uds',
                path: socketPath,
                maxBufferSize: 0,
                udsRetryOptions: { retries: 1, retryDelayMs: 1, maxRetryDelayMs: 1 }
              }, 'client');
              unixDgramModule.createSocket = realCreateSocket;

              const errors = [];
              client.increment('exhausted', err => errors.push(err));

              setTimeout(() => {
                // Asserted on a later tick; see the calling-frame test above.
                client.close(() => setImmediate(() => {
                  udsServer.cleanup();
                  assert.strictEqual(errors.length, 1, `expected one callback, saw ${errors.length}`);
                  assert.ok(errors[0] && errors[0].message.includes('congestion'),
                    `expected the congestion error, saw ${errors[0] && errors[0].message}`);
                  done();
                }));
              }, 50);
            });

            it('should drop the oldest pending retry past the cap rather than grow without bound', (done) => {
              const socketPath = path.join(__dirname, 'test-retry-cap.sock');
              const udsServer = createUdsTestServer(socketPath);

              if (!udsServer) {
                return done();
              }

              // Every attempt reports congestion, so every send parks in a
              // backoff timer holding its buffer and never completes. Without a
              // cap this is the same unbounded growth the tcp/stream and DNS
              // paths already bound.
              const unixDgramModule = require('unix-dgram'); // eslint-disable-line global-require
              const realCreateSocket = unixDgramModule.createSocket;
              unixDgramModule.createSocket = function(type) {
                const realSocket = realCreateSocket(type);
                realSocket.send = function(buffer, callback) {
                  process.nextTick(() => callback(internalError('CONGESTION', 'congestion')));
                };
                return realSocket;
              };

              // Closed by this test, not by afterEach: closing twice races the
              // native unix-dgram socket.
              const client = createHotShotsClient({
                protocol: 'uds',
                path: socketPath,
                udsRetryOptions: {
                  // Long enough that no retry fires during the test.
                  retries: 5,
                  retryDelayMs: 60000,
                  backoffFactor: 2
                },
                maxBufferSize: 0
              }, 'client');

              const overflow = 25;
              const total = constants.UDS_MAX_PENDING_RETRIES + overflow;
              const dropped = [];
              for (let i = 0; i < total; i++) {
                client.timing(`capped.${i}`, 100, err => {
                  if (err && err.code === constants.UDS_RETRY_QUEUE_FULL_CODE &&
                    err.hotShotsCode === constants.UDS_RETRY_QUEUE_FULL_CODE) {
                    dropped.push(i);
                  }
                });
              }

              // Drops are deferred a tick, and each send needs a tick to report
              // congestion before it parks, so let the whole batch settle.
              setTimeout(() => {
                client.close(() => {
                  setImmediate(() => {
                    unixDgramModule.createSocket = realCreateSocket;
                    udsServer.cleanup();
                    assert.strictEqual(dropped.length, overflow,
                      `exactly the ${overflow} oldest sends should be dropped, saw ${dropped.length}`);
                    // The oldest are the ones evicted, so the dropped indexes are
                    // the first `overflow` sends in order.
                    const expected = [];
                    for (let i = 0; i < overflow; i++) {
                      expected.push(i);
                    }
                    assert.deepStrictEqual(dropped, expected,
                      'the cap should evict the oldest pending retry, not the newest');
                    done();
                  });
                });
              }, 300);
            });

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
              let reported = false;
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
                // Only the first error is the one under test. close() may report
                // a second one later if it gives up on its final flush, so this
                // must not assume a single invocation.
                errorHandler: (err) => {
                  assert.ok(err);
                  if (reported) {
                    return;
                  }
                  reported = true;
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
              const udsServer = createUdsTestServer(socketPath);
              if (!udsServer) {
                return done();
              }

              const unixDgramModule = require('unix-dgram'); // eslint-disable-line global-require
              const realCreateSocket = unixDgramModule.createSocket;
              let sendAttempts = 0;
              unixDgramModule.createSocket = function(type) {
                const realSocket = realCreateSocket(type);
                realSocket.send = function(buffer, callback) {
                  sendAttempts++;
                  process.nextTick(() => callback(internalError('CONGESTION', 'congestion')));
                };
                return realSocket;
              };

              const client = createHotShotsClient({
                protocol: 'uds',
                path: socketPath,
                udsRetryOptions: {
                  retries: 0,
                  retryDelayMs: 5
                },
                maxBufferSize: 0
              }, 'client');
              unixDgramModule.createSocket = realCreateSocket;

              let sendError = null;
              client.timing('test.timer', 100, err => {
                sendError = err;
              });
              // Long enough for several retries at this delay.
              setTimeout(() => {
                client.close(() => {
                  // A uds close calls back inside socket.close(), where a failed
                  // assertion would be taken for a close error.
                  setImmediate(() => {
                    udsServer.cleanup();
                    assert.ok(sendError && sendError.message.includes('congestion'),
                      `the send should fail with the congestion error, saw ${sendError}`);
                    assert.strictEqual(sendAttempts, 1, 'the send should be tried once');
                    done();
                  });
                });
              }, 60);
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
                // Stop the afterEach from blocking on this client. Its
                // udsRetryOptions allow 20 attempts at up to 800ms, so a send
                // still mid-retry here can take far longer to settle than
                // close()'s FLUSH_TIMEOUT budget. Close it without
                // waiting so the shared afterEach does not race that budget.
                if (statsd === client) {
                  statsd = null;
                }
                client.close();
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
