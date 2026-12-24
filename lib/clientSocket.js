const constants = require('./constants');
const createTransport = require('./transport');
const helpers = require('./helpers');
const { attachErrorListener, attachErrorListenerToCreatedSocket, detachErrorListener } = require('./errorListener');

const PROTOCOL = constants.PROTOCOL;
const TCP_ERROR_CODES = constants.tcpErrors();
const UDS_ERROR_CODES = constants.udsErrors();

// Creating a client's socket, and replacing a TCP/UDS socket after a
// connection error.

// Send failures whose socket replacement sendMessage has already tried. With no
// errorHandler, the failure is also emitted on the socket, whose 'error'
// listener would otherwise try the replacement a second time.
const replacementTried = new WeakSet();

/**
 * Marks a send failure whose socket replacement was already tried, so
 * protocolErrorHandler ignores it when it is emitted on the socket.
 * @param {Error} err - the send failure as it will be emitted
 * @returns {void}
 */
function markReplacementTried(err) {
  replacementTried.add(err);
}

/**
 * Try to replace a client's socket with a new transport. If `createTransport()`
 * returns `null` this will still set the client's socket to `null`. This also
 * updates the socket creation time for UDS error handling.
 * @param client Client The statsd Client that will be getting a new socket
 */
function trySetNewSocket(client) {
  client._ownsSocket = true;
  client.socket = createTransport(client, {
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
 * Try to create the socket of a tcp or uds client that has none. The send that
 * found it missing still fails, but later ones can use the new socket.
 *
 * A failed creation is reported to errorHandler on this stack. A metric sent
 * by that handler finds the socket missing too, so without the _creatingSocket
 * guard it would try again here and recurse until the stack ran out.
 * @param {Client} client - the client with no socket
 * @returns {void}
 */
function createMissingSocket(client) {
  if ((client.protocol !== PROTOCOL.TCP && client.protocol !== PROTOCOL.UDS) || client._creatingSocket) {
    return;
  }
  client._creatingSocket = true;
  try {
    trySetNewSocket(client);
  } finally {
    client._creatingSocket = false;
  }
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
 */
function protocolErrorHandler(client, protocol, err) {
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

  if (typeof err === 'object' && replacementTried.has(err)) {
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

  // recreate the socket, but only once within `tcpGracefulRestartRateLimit`/`udsGracefulRestartRateLimit`.
  // Counted from the last attempt, whether it made a socket or failed. A failed
  // attempt leaves the old socket, so its creation time alone would let every
  // failing send try again. Each failed attempt reports to errorHandler, and a
  // handler that sends a metric on each report would then multiply the failed
  // sends on every turn of the event loop.
  const lastAttempt = Math.max(client.socket.createdAt, client._replacementFailedAt || 0);

  if (protocol === PROTOCOL.TCP && (!TCP_ERROR_CODES.includes(err.code) || Date.now() - lastAttempt < client.tcpGracefulRestartRateLimit)) {
    return;
  } else if (protocol === PROTOCOL.UDS && (!UDS_ERROR_CODES.includes(err.code) || Date.now() - lastAttempt < client.udsGracefulRestartRateLimit)) {
    return;
  }

  // A failed replacement leaves the old socket, and its creation time, in
  // place, and reports the failure to errorHandler on this stack. A handler
  // that sends a metric would send on that same socket, and the send would try
  // the replacement again, recursing until the stack ran out. A send made
  // while a replacement is under way leaves it to that replacement.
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
  const newSocket = createTransport(client, {
    host: client.host,
    path: client.path,
    maxPendingWriteBytes: client.maxPendingWriteBytes,
    udsRetryOptions: client.udsRetryOptions,
    port: client.port,
    protocol: client.protocol,
  });
  if (!newSocket) {
    client._replacementFailedAt = Date.now();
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
  client._replacementFailedAt = 0;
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
    client.socket.on('error', (err) => {
      protocolErrorHandler(client, protocol, err);
    });
  }
}

module.exports = {
  trySetNewSocket: trySetNewSocket,
  createMissingSocket: createMissingSocket,
  protocolErrorHandler: protocolErrorHandler,
  maybeAddProtocolErrorHandler: maybeAddProtocolErrorHandler,
  markReplacementTried: markReplacementTried
};
