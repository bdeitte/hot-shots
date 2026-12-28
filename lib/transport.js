const assert = require('assert');
const dgram = require('dgram');
const net = require('net');
const dns = require('dns');
const os = require('os');
const util = require('util');
const { PROTOCOL } = require('./constants');
// helpers requires only constants and fs, so this does not create a cycle.
const { reportError } = require('./helpers');
const { failLater } = require('./deferredFailures');

const debug = util.debuglog('hot-shots');

// Factories for failLater. These carry Node's own codes for the same failure.
const socketDestroyedError = () => Object.assign(new Error('Socket is destroyed'), { code: 'ERR_SOCKET_DESTROYED' });
const streamDestroyedError = () => Object.assign(new Error('Stream is destroyed'), { code: 'ERR_STREAM_DESTROYED' });

// Imported below, only if needed
let unixDgram;

const UDS_PATH_DEFAULT = '/var/run/datadog/dsd.socket';

const NEWLINE = Buffer.from('\n');
const NEWLINE_BYTE = 0x0A;

/**
 * Ensures a buffer ends with a newline character for line-based protocols.
 * @param {Buffer} buf - The buffer to check and modify
 * @returns {Buffer} The buffer, with a newline appended if it did not end with one
 *
 * Returning a Buffer keeps the exact bytes the caller built. Decoding to a
 * string and letting socket.write() re-encode is what allowed the tcp
 * transport's 'ascii' encoding to mangle non-ascii payloads. In utf-8 the
 * byte 0x0A never appears inside a multi-byte sequence, so testing the last
 * byte is equivalent to testing the last character.
 */
const addEol = (buf) => {
  if (buf.length > 0 && buf[buf.length - 1] !== NEWLINE_BYTE) {
    return Buffer.concat([buf, NEWLINE]);
  }
  return buf;
};

/**
 * Reports whether hasFinishedClosing can tell a finished destroy from one that
 * is still running. Node streams and sockets have a closed flag for this. A
 * hand-written stream, or one from an older stream library, may not.
 * @param {Object} socket - a net.Socket or stream
 * @returns {boolean} true if the socket has a closed flag
 */
const canTellFinishedClosing = (socket) => typeof socket.closed === 'boolean';

/**
 * Reports whether a socket or stream has finished closing, so it will emit no
 * further 'close' or 'error'. destroyed alone is not enough: it is set as soon
 * as destroy() is called, while an asynchronous _destroy can still be running
 * and will emit 'error' and 'close' when it finishes. Node sets closed only
 * then. A stream-like object without a closed flag falls back to destroyed,
 * which also reports a destroy that is still running. canTellFinishedClosing
 * says which, so Client._close keeps listening for that destroy's 'error'.
 * @param {Object} socket - a net.Socket or stream
 * @returns {boolean} true once closing has finished
 */
const hasFinishedClosing = (socket) => {
  if (!socket.destroyed) {
    return false;
  }
  return !canTellFinishedClosing(socket) || socket.closed;
};

/**
 * Reports whether a stream has been destroyed but will not emit 'close' for it,
 * because it was built with emitClose: false. The destroy may still be pending
 * or may already have finished. Waiting on 'close' would hang either way, so
 * Client._close watches hasFinishedClosing instead. A destroy that fails still
 * emits 'error'.
 * @param {Object} stream - the stream
 * @returns {boolean} true for a destroyed stream that will not emit 'close'
 */
const isClosingSilently = (stream) => {
  if (!stream.destroyed) {
    return false;
  }
  const state = stream._writableState || stream._readableState;
  return Boolean(state) && state.emitClose === false;
};

/**
 * Attach a default no-op debug listener for 'error' events so that an emit with no
 * user-supplied listener does not crash the host process.
 * @param {EventEmitter} socket
 * @param {string} label
 */
const attachDefaultErrorListener = (socket, label) => {
  if (socket && typeof socket.on === 'function') {
    socket.on('error', (err) => {
      debug('hot-shots %s default error listener: %s', label, err && err.message ? err.message : err);
    });
  }
};

// interface Transport {
//   emit(name: string, payload: any):void;
//   on(name: string, listener: Function):void;
//   removeListener(name: string, listener: Function):void;
//   // tcp and uds return a failure known before send() returns, which callback also gets
//   send(buf: Buffer, callback: Function):Error|null|void;
//   close():void;
//   unref(): void;
// }
/**
 * Creates a TCP transport for persistent connection-based metric delivery.
 * Automatically adds newlines to messages and maintains keep-alive connection.
 * @param {Object} args - Configuration options including host and port
 * @returns {Transport} A transport object implementing the Transport interface
 */
const createTcpTransport = args => {
  // With no host, net.connect would look up `localhost` and on most systems try
  // ::1 first. Use the address UDP uses instead (see #185).
  const host = args.host || '127.0.0.1';
  debug('hot-shots createTcpTransport: connecting to %s:%s', host, args.port);
  const socket = net.connect(args.port, host);
  socket.setKeepAlive(true);
  // do not block node from shutting down
  socket.unref();
  attachDefaultErrorListener(socket, 'tcp');
  return {
    emit: socket.emit.bind(socket),
    on: socket.on.bind(socket),
    removeListener: socket.removeListener.bind(socket),
    send: (buf, callback) => {
      debug('hot-shots createTcpTransport: sending %d bytes to %s:%s', Buffer.byteLength(buf), host, args.port);
      // Check if socket is destroyed before attempting to write
      // This prevents ERR_STREAM_DESTROYED and "socket ended" errors (issue #247)
      if (socket.destroyed) {
        debug('hot-shots createTcpTransport: socket destroyed, skipping send');
        const err = socketDestroyedError();
        failLater(callback, () => err);
        // Lets the client replace this socket before its next send.
        return err;
      }
      // addEol returns a Buffer, so write() sends these bytes as built. Passing an
      // encoding here is what previously re-encoded the payload and mangled non-ascii.
      socket.write(addEol(buf), (err) => {
        if (err) {
          debug('hot-shots createTcpTransport: send error - %s', err.message);
        } else {
          debug('hot-shots createTcpTransport: send successful');
        }
        if (callback) {
          callback(err);
        }
      });
      return null;
    },
    // Reports that close() will not produce a 'close' event because the socket
    // has already finished closing - destroy() only emits on the first call.
    // Client._close consults this so it does not wait on an event that never
    // arrives.
    isSocketClosed: () => hasFinishedClosing(socket),
    // Whether isSocketClosed can tell a finished destroy from a pending one.
    canTellSocketClosed: () => canTellFinishedClosing(socket),
    close: () => {
      debug('hot-shots createTcpTransport: closing connection');
      // A no-op if already destroyed; isSocketClosed above covers that case.
      socket.destroy();
    },
    unref: socket.unref.bind(socket)

  };
};

/**
 * Creates a UDP transport for connectionless metric delivery with optional DNS caching.
 * Optimizes for IP addresses to avoid unnecessary DNS lookups and APM instrumentation overhead.
 * Auto-detects IPv6 addresses and uses the appropriate socket type (udp4 or udp6).
 * @param {Object} args - Configuration options including host, port, cacheDns, cacheDnsTtl, and udpSocketOptions
 * @returns {Transport} A transport object implementing the Transport interface
 */
const createUdpTransport = args => {
  debug('hot-shots createUdpTransport: creating socket for %s:%s (cacheDns=%s)', args.host, args.port, args.cacheDns);

  // Optimize for IP addresses to avoid unnecessary dns.lookup calls
  // This prevents APM tools from instrumenting dns.lookup for IP addresses
  const socketOptions = Object.assign({}, args.udpSocketOptions);

  // Auto-detect socket type based on host IP version if not explicitly set
  // This fixes issues on Node.js 17+ where localhost may resolve to ::1 (IPv6)
  const ipVersion = args.host ? net.isIP(args.host) : 0;
  if (ipVersion && !socketOptions.type) {
    socketOptions.type = ipVersion === 6 ? 'udp6' : 'udp4';
    debug('hot-shots createUdpTransport: auto-detected socket type %s for IP version %d', socketOptions.type, ipVersion);
  } else if (!socketOptions.type) {
    // Default to udp4 for hostnames when no type is specified
    socketOptions.type = 'udp4';
  }

  // Bypass dns.lookup for IP literals. Node calls the socket's lookup before
  // every packet. dns.lookup short-circuits an IP without hitting a resolver.
  // It still creates an instrumented async operation that APM tools report as
  // a span. This is installed even when args.host is a hostname, because Node
  // also routes the bind address, the default address, and any address
  // resolved by the cacheDns path through here.
  if (!socketOptions.lookup) {
    debug('hot-shots createUdpTransport: installing IP-bypass lookup');
    socketOptions.lookup = (hostname, options, callback) => {
      // Handle both lookup(hostname, callback) and lookup(hostname, options, callback)
      if (typeof options === 'function') {
        callback = options;
        options = {};
      }
      const version = net.isIP(hostname);
      if (version) {
        callback(null, hostname, version);
        return;
      }
      dns.lookup(hostname, options, callback);
    };
  }

  const socket = dgram.createSocket(socketOptions);
  // do not block node from shutting down
  socket.unref();
  attachDefaultErrorListener(socket, 'udp');

  const dnsResolutionData = {
    timestamp: new Date(0),
    resolvedAddress: undefined
  };

  /**
   * Sends a buffer to the UDP socket at the specified address with error handling.
   * @param {Buffer} buf - The data buffer to send
   * @param {string} address - The resolved IP address to send to
   * @param {Function} callback - Callback function to invoke after send completes
   */
  const sendToSocket = (buf, address, callback) => {
    try {
      debug('hot-shots UDP transport: sending %d bytes to %s:%s', Buffer.byteLength(buf), address, args.port);
      socket.send(buf, 0, buf.length, args.port, address, (err) => {
        if (err) {
          debug('hot-shots UDP transport: send error - %s', err.message);
        } else {
          debug('hot-shots UDP transport: send successful (note: UDP does not guarantee delivery)');
        }
        if (callback) {
          callback(err);
        }
      });
    } catch (socketError) {
      // dgram throws synchronously once the socket is closed.
      debug('hot-shots UDP transport: send exception - %s', socketError.message);
      failLater(callback, () => socketError);
    }
  };

  /**
   * Sends data using cached DNS resolution to avoid repeated lookups.
   * Caches resolved addresses for the configured TTL duration.
   * @param {Function} callback - Callback function to invoke after send completes
   * @param {Buffer} buf - The data buffer to send
   */
  const sendUsingDnsCache = (callback, buf) => {
    const now = Date.now();
    if (dnsResolutionData.resolvedAddress === undefined || (now - dnsResolutionData.timestamp > args.cacheDnsTtl)) {
      debug('hot-shots UDP transport: performing DNS lookup for %s', args.host);

      // No host means dgram's default address. There is nothing to resolve, and
      // Node 26 rejects dns.lookup(undefined) outright.
      if (!args.host) {
        debug('hot-shots UDP transport: no host set, sending to the default address');
        sendToSocket(buf, args.host, callback);
        return;
      }

      // Optimize: if host is already an IP, skip dns.lookup
      const hostIpVersion = net.isIP(args.host);
      if (hostIpVersion) {
        debug('hot-shots UDP transport: host is already an IP address (v%d), skipping DNS lookup', hostIpVersion);
        dnsResolutionData.resolvedAddress = args.host;
        dnsResolutionData.timestamp = now;
        sendToSocket(buf, dnsResolutionData.resolvedAddress, callback);
        return;
      }

      // Pinned to the socket's family. Without it, getaddrinfo is free to answer
      // a hostname with an address the socket cannot send to. `localhost`
      // resolves to ::1 on most modern systems. Handing that to the udp4 socket
      // hostnames default to fails every send with EINVAL.
      const family = socketOptions.type === 'udp6' ? 6 : 4;
      dns.lookup(args.host, { family: family }, (error, address) => {
        if (error) {
          debug('hot-shots UDP transport: DNS lookup error - %s', error.message);
          // Deferred because a patched dns.lookup can fail before it returns.
          failLater(callback, () => error);
          return;
        }
        debug('hot-shots UDP transport: DNS resolved %s to %s', args.host, address);
        dnsResolutionData.resolvedAddress = address;
        dnsResolutionData.timestamp = now;
        sendToSocket(buf, dnsResolutionData.resolvedAddress, callback);
      });
    } else {
      debug('hot-shots UDP transport: using cached DNS address %s', dnsResolutionData.resolvedAddress);
      sendToSocket(buf, dnsResolutionData.resolvedAddress, callback);
    }
  };

  return {
    emit: socket.emit.bind(socket),
    on: socket.on.bind(socket),
    removeListener: socket.removeListener.bind(socket),
    send: function (buf, callback) {
      if (args.cacheDns) {
        sendUsingDnsCache(callback, buf);
      } else {
        sendToSocket(buf, args.host, callback);
      }
    },
    close: () => {
      debug('hot-shots UDP transport: closing socket');
      socket.close();
    },
    unref: socket.unref.bind(socket)
  };
};

/**
 * Creates a Unix Domain Socket (UDS) transport for local IPC metric delivery.
 * Implements automatic retry logic with exponential backoff for EAGAIN and congestion errors.
 * Requires the optional unix-dgram dependency to be installed.
 * @param {Object} args - Configuration options including path and udsRetryOptions
 * @returns {Transport} A transport object implementing the Transport interface
 */
const createUdsTransport = args => {
  try {
    // This will not always be available, as noted in the error message below
    unixDgram = require('unix-dgram'); // eslint-disable-line global-require
  } catch (err) {
    throw new Error(
      'The library `unix_dgram`, needed for the uds protocol to work, is not installed. ' +
      'You need to pick another protocol to use hot-shots. ' +
      'See the hot-shots README for additional details.'
    );
  }
  // Only retry-related options live here now
  const udsOpts = args.udsRetryOptions || {};
  const udsPath = args.path ? args.path : UDS_PATH_DEFAULT;
  debug('hot-shots createUdsTransport: connecting to %s', udsPath);
  const socket = unixDgram.createSocket('unix_dgram');

  try {
    socket.connect(udsPath);
    debug('hot-shots createUdsTransport: connected successfully');
  } catch (err) {
    debug('hot-shots createUdsTransport: connection failed - %s', err.message);
    socket.close();
    throw err;
  }

  attachDefaultErrorListener(socket, 'uds');

  // Retry configuration with defaults (milliseconds)
  const maxRetries = (udsOpts.retries === undefined || udsOpts.retries === null) ? 3 : udsOpts.retries;
  const initialDelayMs = (udsOpts.retryDelayMs === undefined || udsOpts.retryDelayMs === null) ? 100 : udsOpts.retryDelayMs;
  const maxDelayMs = (udsOpts.maxRetryDelayMs === undefined || udsOpts.maxRetryDelayMs === null) ? 1000 : udsOpts.maxRetryDelayMs;
  const backoffFactor = (udsOpts.backoffFactor === undefined || udsOpts.backoffFactor === null) ? 2 : udsOpts.backoffFactor;
  const EAGAIN = os.constants.errno.EAGAIN;

  /**
   * Checks if an error is an EAGAIN error (resource temporarily unavailable).
   * @param {Error} err - The error to check
   * @returns {boolean} True if the error is EAGAIN
   */
  const isEagain = (err) => {
    if (!err) {
      return false;
    }
    if (err.code === 'EAGAIN') {
      return true;
    }
    return typeof err.errno === 'number' && err.errno === EAGAIN;
  };

  /**
   * Checks if an error is a congestion error from unix-dgram.
   * unix-dgram returns an internal 'congestion' error (err === 1) via callback.
   * @param {Error} err - The error to check
   * @returns {boolean} True if the error is a congestion error
   */
  const isCongestion = (err) => {
    if (!err) {
      return false;
    }
    if (err.code === 'congestion' || err.message === 'congestion') {
      return true;
    }
    // Some builds may expose the sentinel as errno===1
    return err.errno === 1;
  };

  /**
   * Checks if an error is retryable for UDS transport (EAGAIN or congestion).
   * @param {Error} err - The error to check
   * @returns {boolean} True if the error should be retried
   */
  const isRetryableUdsError = (err) => isEagain(err) || isCongestion(err);

  /**
   * Sends data to UDS socket with automatic retry logic using exponential backoff.
   * Retries on EAGAIN and congestion errors up to the configured maximum retry count.
   * @param {Buffer} buf - The data buffer to send
   * @param {Function} callback - Callback function to invoke after send completes or fails
   * @param {number} attempt - Current retry attempt number (default: 0)
   * @returns {Error|null} a failure known before this returns, if any
   */
  const sendWithRetry = (buf, callback, attempt = 0) => {
    if (attempt === 0) {
      debug('hot-shots UDS transport: sending %d bytes', buf.length);
    } else {
      debug('hot-shots UDS transport: retry attempt %d/%d', attempt, maxRetries);
    }
    // unix-dgram calls back inside socket.send(), so a throw from the user's
    // callback lands in the catch below.
    let calledBack = false;
    // A failure that is not retried, held until socket.send() has returned.
    let failedNow = null;
    try {
      socket.send(buf, (err) => {
        calledBack = true;
        if (err && isRetryableUdsError(err) && attempt < maxRetries) {
          const delay = Math.min(initialDelayMs * Math.pow(backoffFactor, attempt), maxDelayMs);
          debug('hot-shots UDS transport: retryable error (%s), retrying after %dms', err.message || err.code || err, delay);
          setTimeout(() => sendWithRetry(buf, callback, attempt + 1), delay);
        } else if (err) {
          debug('hot-shots UDS transport: send error - %s (attempts: %d)', err.message || err.code || err, attempt + 1);
          failLater(typeof callback === 'function' ? callback : null, () => err);
          failedNow = err;
        } else {
          debug('hot-shots UDS transport: send successful (attempts: %d)', attempt + 1);
          if (typeof callback === 'function') {
            callback(null);
          }
        }
      });
    } catch (socketError) {
      if (calledBack) {
        console.error(`hot-shots: a uds send callback threw: ${socketError && socketError.message}`);
        return null;
      }
      debug('hot-shots UDS transport: send exception - %s', socketError && socketError.message);
      failLater(callback, () => socketError);
      failedNow = socketError;
    }
    // Lets the client replace this socket before its next send. Replacing it
    // closes it, which unix-dgram must not do inside its own send callback.
    return failedNow;
  };

  return {
    emit: socket.emit.bind(socket),
    on: socket.on.bind(socket),
    removeListener: socket.removeListener.bind(socket),
    send: (buf, callback) => sendWithRetry(buf, callback),
    close: () => {
      socket.close();
      // close is synchronous, and the socket will not emit a
      // close event, hence emulating standard behaviour by doing this:
      socket.emit('close');
    },
    unref: () => {
      throw new Error('unix-dgram does not implement unref for sockets');
    }
  };
};

/**
 * Creates a stream transport using a provided raw stream for metric delivery.
 * Automatically adds newlines to messages. Useful for custom transport implementations.
 * @param {Object} args - Configuration options, must include a stream property
 * @returns {Transport} A transport object implementing the Transport interface
 */
const createStreamTransport = (args) => {
  const stream = args.stream;
  assert(stream, '`stream` option required');
  debug('hot-shots createStreamTransport: using provided stream');

  // Attach a named error listener so it can be removed on close. Without this,
  // `Client.sendMessage`'s legacy `socket.emit('error', ...)` re-emit path on a
  // user-supplied stream with no listener crashes the process.
  const defaultErrorListener = (err) => {
    debug('hot-shots stream default error listener: %s',
      err && err.message ? err.message : err);
  };
  stream.on('error', defaultErrorListener);

  return {
    // Client.sendMessage re-emits a send failure here as 'error' when there is
    // no callback or errorHandler. Once close() has removed
    // defaultErrorListener, the caller's stream can have no 'error' listener
    // left, and that emit would throw the failure out of the send. It is
    // dropped instead, as defaultErrorListener would have done. sendMessage
    // has already logged it.
    emit: (event, ...eventArgs) => {
      if (event === 'error' && typeof stream.listenerCount === 'function' && stream.listenerCount('error') === 0) {
        const err = eventArgs[0];
        debug('hot-shots stream transport: no error listener left, dropping: %s', err && err.message ? err.message : err);
        return false;
      }
      return stream.emit(event, ...eventArgs);
    },
    on: stream.on.bind(stream),
    removeListener: stream.removeListener.bind(stream),
    // Reports that close() will not produce a 'close' event because the stream
    // has already finished closing, after the owning application or an earlier
    // close destroyed it. destroy() only emits on the first call. Client._close
    // consults this rather than us synthesizing an event. This stream belongs
    // to the caller, and a second 'close' would run the application's own
    // listeners again.
    isSocketClosed: () => hasFinishedClosing(stream),
    // Whether isSocketClosed can tell a finished destroy from a pending one.
    // A stream without a closed flag reports closed once destroyed, so
    // Client._close keeps its error listener on it after calling back.
    canTellSocketClosed: () => canTellFinishedClosing(stream),
    // Reports a destroyed stream that will not emit 'close'. Client._close
    // consults this after closing, so it watches for the destroy to finish
    // instead of waiting on an event that never arrives.
    isClosingSilently: () => isClosingSilently(stream),
    send: (buf, callback) => {
      debug('hot-shots stream transport: sending %d bytes', buf.length);
      // Check if stream is destroyed before attempting to write
      // This prevents ERR_STREAM_DESTROYED errors (issue #247)
      if (stream.destroyed) {
        debug('hot-shots stream transport: stream destroyed, skipping send');
        failLater(callback, streamDestroyedError);
        return;
      }
      stream.write(addEol(buf), (err) => {
        if (err) {
          debug('hot-shots stream transport: send error - %s', err.message);
        } else {
          debug('hot-shots stream transport: send successful');
        }
        if (callback) {
          callback(err);
        }
      });
    },
    close: () => {
      debug('hot-shots stream transport: closing stream');
      stream.removeListener('error', defaultErrorListener);
      try {
        stream.destroy();
      } catch (err) {
        // If destroy throws synchronously the stream survives. Re-attach the
        // default error listener so future 'error' emits don't crash the host
        // process when no other listener is installed.
        stream.on('error', defaultErrorListener);
        throw err;
      }
    },
    unref: () => {
      throw new Error('stream transport does not support unref');
    }
  };
};

/**
 * Creates a mock transport that doesn't create actual sockets.
 * Used when mock mode is enabled to avoid unnecessary socket creation and connection attempts.
 * @returns {Transport} A mock transport object implementing the Transport interface
 */
const createMockTransport = () => {
  debug('hot-shots createMockTransport: creating mock transport (no actual socket)');
  const listeners = {};
  const mockSocket = {
    emit: (event, ...args) => {
      debug('hot-shots mock transport: emit called for event=%s', event);
      if (listeners[event]) {
        listeners[event].forEach(listener => listener(...args));
      }
    },
    on: (event, listener) => {
      debug('hot-shots mock transport: on called for event=%s', event);
      if (!listeners[event]) {
        listeners[event] = [];
      }
      listeners[event].push(listener);
    },
    removeListener: (event, listener) => {
      debug('hot-shots mock transport: removeListener called for event=%s', event);
      if (listeners[event]) {
        listeners[event] = listeners[event].filter(l => l !== listener);
      }
    },
    send: (buf, callback) => {
      debug('hot-shots mock transport: send called with %d bytes', buf.length);
      if (typeof callback === 'function') {
        callback(null, buf.length);
      }
    },
    close: () => {
      debug('hot-shots mock transport: close called');
      // Emit close event asynchronously to match real socket behavior
      setImmediate(() => {
        mockSocket.emit('close');
      });
    },
    unref: () => {
      debug('hot-shots mock transport: unref called');
    }
  };
  return mockSocket;
};

/**
 * Factory function that creates the appropriate transport based on the protocol specified in args.
 * Handles errors by invoking the instance's errorHandler or logging to console.
 * @param {Object} instance - The StatsD client instance
 * @param {Object} args - Configuration options including protocol, host, port, and protocol-specific options
 * @returns {Transport|null} A transport object with a type property, or null if creation failed
 */
module.exports = (instance, args) => {
  let transport = null;
  const protocol = args.protocol || PROTOCOL.UDP;

  try {
    if (args.mock) {
      // In mock mode, create a mock transport that doesn't create actual sockets
      transport = createMockTransport(args);
      transport.type = 'mock';
    } else if (protocol === PROTOCOL.TCP) {
      transport = createTcpTransport(args);
      transport.type = protocol;
    } else if (protocol === PROTOCOL.UDS) {
      transport = createUdsTransport(args);
      transport.type = protocol;
    } else if (protocol === PROTOCOL.UDP) {
      transport = createUdpTransport(args);
      transport.type = protocol;
    } else if (protocol === PROTOCOL.STREAM) {
      transport = createStreamTransport(args);
      transport.type = protocol;
    } else {
      throw new Error(`Unsupported protocol '${protocol}'`);
    }
    transport.createdAt = Date.now();
  } catch (e) {
    // Contained: callers reach this from the constructor, and from a socket
    // 'error' emit during a replacement, where a throwing handler would end
    // the process.
    reportError(instance, e, 'transport creation');
  }

  return transport;
};
