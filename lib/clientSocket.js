const constants = require('./constants');
const createTransport = require('./transport');
const helpers = require('./helpers');
const { attachErrorListener, attachErrorListenerToCreatedSocket, detachErrorListener } = require('./errorListener');

const PROTOCOL = constants.PROTOCOL;
const TCP_ERROR_CODES = constants.tcpErrors();
const UDS_ERROR_CODES = constants.udsErrors();

// Creating a client's socket, and replacing a TCP/UDS socket after a
// connection error.

/**
 * Creates a transport from a client's options.
 * @param {Client} client - the client the transport is for
 * @returns {Object|null} the transport, or null if it could not be created
 */
function createClientTransport(client) {
  return createTransport(client, {
    host: client.host,
    cacheDns: client.cacheDns,
    cacheDnsTtl: client.cacheDnsTtl,
    path: client.path,
    maxPendingWriteBytes: client.maxPendingWriteBytes,
    udsRetryOptions: client.udsRetryOptions,
    port: client.port,
    protocol: client.protocol,
    stream: client.stream,
    udpSocketOptions: client.udpSocketOptions,
    mock: client.mock,
  });
}

/**
 * Try to replace a client's socket with a new transport. If the transport can't
 * be created this will still set the client's socket to `null`. This also
 * updates the socket creation time for UDS error handling.
 * @param client Client The statsd Client that will be getting a new socket
 */
function trySetNewSocket(client) {
  client._ownsSocket = true;
  client.socket = createClientTransport(client);
}

/**
 * Whether a client's restart rate limit has yet to pass since a given time. It
 * counts as passed for a time still to come, which means the clock was set
 * back. Waiting for the clock to catch up could take hours.
 * @param {Client} client - the tcp or uds client
 * @param {number|null} time - when a socket was created or an attempt failed
 * @returns {boolean} true if it is too soon to re-create the socket
 */
function isWithinRestartRateLimit(client, time) {
  const rateLimit = client.protocol === PROTOCOL.TCP ?
    client.tcpGracefulRestartRateLimit : client.udsGracefulRestartRateLimit;
  const elapsed = Date.now() - time;
  return time !== null && elapsed >= 0 && elapsed < rateLimit;
}

/**
 * Try to create the socket of a tcp or uds client that has none, unless an
 * attempt failed within the restart rate limit. The constructor's own attempt
 * does not count, so a client's first send can still try. The send that found
 * the socket missing still fails, but later ones can use the new socket.
 *
 * A failed creation is reported to errorHandler on this stack. A metric sent
 * by that handler finds the socket missing too, so without the _creatingSocket
 * guard it would try again here and recurse until the stack ran out.
 *
 * Nothing would close a socket created once the client has closed. The same
 * goes for a child sharing the socket of a closed parent, but not for one with
 * a socket of its own, which its own close() closes.
 * @param {Client} client - the client with no socket
 * @returns {void}
 */
function createMissingSocket(client) {
  if ((client.protocol !== PROTOCOL.TCP && client.protocol !== PROTOCOL.UDS) || client._creatingSocket) {
    return;
  }
  let owner = client;
  while (!owner._closed && owner._followsParentSocket) {
    owner = owner._parentClient;
  }
  if (owner._closed || isWithinRestartRateLimit(client, client._recreationFailedAt)) {
    return;
  }
  client._creatingSocket = true;
  try {
    trySetNewSocket(client);
  } finally {
    client._creatingSocket = false;
  }
  client._recreationFailedAt = client.socket ? null : Date.now();
  if (client.socket) {
    maybeAddProtocolErrorHandler(client, client.protocol);
    // The constructor and the errorHandler setter could not attach this while
    // there was no socket.
    attachErrorListenerToCreatedSocket(client);
  }
}

/**
 * Detect and handle an error connecting to a TCP/UDS socket. This will
 * attempt to create a new socket and replace and close the client's current
 * socket, registering a **new** `protocolErrorHandler()` on the newly created socket.
 * If a new socket can't be created (e.g. if no TCP/UDS currently exists at
 * `client.path`) then this will leave the existing socket intact.
 *
 * Note that this will no-op with an early exit if the last socket create time
 * was too recent (within the TCP/UDS graceful restart rate limit).
 *
 * A child still on its parent's shared socket does not replace the socket for
 * itself. The client that owns the socket replaces it, and the child follows.
 * @param client Client The statsd Client that may be getting a TCP/UDS error handler.
 * @param protocol Client configured protocol
 * @param err The error that we will handle if a TCP/UDS connection error is detected.
 * @param failedSocket The transport that failed. One failed send can be reported
 *   both before send() returns and on a later tick, so by then it may already
 *   have been replaced.
 */
function protocolErrorHandler(client, protocol, err, failedSocket) {
  // Every client on the shared socket reads the owner's current socket, so one
  // replacement moves them all. A replacement for the child alone would open a
  // connection per child. Children made per request are rarely closed, so
  // nothing would close those connections.
  while (client._followsParentSocket) {
    client = client._parentClient;
  }

  if (!err || !client.socket || !client.socket.createdAt) {
    return;
  }

  // Already replaced. The current socket is not the one that failed.
  if (client.socket !== failedSocket) {
    return;
  }

  // Set by Client._close on the socket it closes. Checked on the socket rather
  // than the client, since a child that was not closed itself can still be on
  // the socket its parent closed.
  if (client.socket.closeRequested) {
    return;
  }

  // Checked here rather than only in maybeAddProtocolErrorHandler, because
  // sendMessage's send callback also calls this, and turning graceful handling
  // off must stop replacement on both paths.
  if ((protocol === PROTOCOL.TCP && !client.tcpGracefulErrorHandling) ||
    (protocol === PROTOCOL.UDS && !client.udsGracefulErrorHandling)) {
    return;
  }

  if ((protocol === PROTOCOL.TCP && !TCP_ERROR_CODES.includes(err.code)) ||
    (protocol === PROTOCOL.UDS && !UDS_ERROR_CODES.includes(err.code))) {
    return;
  }

  // recreate the socket, but only once within `tcpGracefulRestartRateLimit`/`udsGracefulRestartRateLimit`.
  // Failed attempts count too, or every failing send would try again and report
  // the failure again.
  if (isWithinRestartRateLimit(client, client.socket.createdAt) ||
    isWithinRestartRateLimit(client, client._recreationFailedAt)) {
    return;
  }

  // A failed replacement is reported to errorHandler on this stack. A metric
  // sent by that handler must not start another.
  if (client._replacingSocket) {
    return;
  }
  client._replacingSocket = true;
  try {
    replaceSocket(client, protocol);
  } finally {
    client._replacingSocket = false;
  }
}

/**
 * Replace a client's socket with a new transport, closing the old one if the
 * client created it. If no new transport can be created, the old socket stays
 * and the failure is reported.
 * @param client Client The statsd Client whose socket is being replaced
 * @param protocol Client configured protocol
 */
function replaceSocket(client, protocol) {
  const newSocket = createClientTransport(client);
  if (!newSocket) {
    client._recreationFailedAt = Date.now();
    // The old socket stays in use, so it keeps its errorHandler listener.
    const errorMessage = `Could not replace ${protocol} connection with new socket`;
    helpers.reportError(client, new Error(errorMessage), 'a failed socket replacement', errorMessage);
    return;
  }

  // Detached only once a replacement exists, so errors from closing the old
  // socket do not reach errorHandler.
  detachErrorListener(client);
  // A socket this client did not create, such as one assigned to it directly,
  // is left for whoever created it to close.
  if (client._ownsSocket) {
    client.socket.close();
  }
  client.socket = newSocket;
  client._ownsSocket = true;
  client._recreationFailedAt = null;
  maybeAddProtocolErrorHandler(client, protocol);

  // Attached even with no errorHandler, since errorListener falls back to
  // console.error. Using the managed listener rather than a separate fallback
  // means a handler assigned later is not delivered to alongside a log line.
  // Pinned so that clearing the handler later leaves the fallback in place.
  attachErrorListener(client);
  client._errorListenerPinned = true;
}

/**
 * Add a TCP/UDS socket error handler to the client's socket, if the client
 * owns that socket and has graceful error handling enabled for TCP/UDS. A
 * child on its parent's shared socket does not own it, and the parent replaces
 * that socket. A child that built a socket of its own, because its parent had
 * none, does own it, and gets the handler for it like a root.
 * @param client Client The statsd Client that may be getting a TCP/UDS error handler.
 * @param protocol Client configured protocol
 */
function maybeAddProtocolErrorHandler(client, protocol) {
  if (!client._ownsSocket) {
    return;
  }

  if ((protocol === PROTOCOL.TCP && !client.tcpGracefulErrorHandling) || (protocol === PROTOCOL.UDS && !client.udsGracefulErrorHandling)) {
    return;
  }

  if (protocol === PROTOCOL.TCP || protocol === PROTOCOL.UDS) {
    const socket = client.socket;
    socket.on('error', (err) => {
      protocolErrorHandler(client, protocol, err, socket);
    });
  }
}

module.exports = {
  trySetNewSocket: trySetNewSocket,
  createMissingSocket: createMissingSocket,
  protocolErrorHandler: protocolErrorHandler,
  maybeAddProtocolErrorHandler: maybeAddProtocolErrorHandler
};
