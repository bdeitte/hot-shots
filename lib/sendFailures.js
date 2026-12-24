const constants = require('./constants');
const helpers = require('./helpers');
const { failLater } = require('./deferredFailures');
const { hasErrorListenerOnSocket } = require('./errorListener');
const { markReplacementTried } = require('./clientSocket');

// Where a failed send is reported, and how its drop is counted.

/**
 * Wraps a send failure with the prefix every hot-shots send error has, which
 * callers match on. Keeps `code` and any `hotShotsCode`.
 * @param {Error} err - the underlying failure
 * @returns {Error} the wrapped error
 */
function formatSendError(err) {
  const wrapped = new Error(`Error sending hot-shots message: ${err}`);
  wrapped.code = err.code;
  if (err.hotShotsCode) {
    wrapped.hotShotsCode = err.hotShotsCode;
  }
  return wrapped;
}

/**
 * Counts a dropped send as a queue drop when the client gave up on it itself,
 * and as a writer drop otherwise.
 * @param {Telemetry|null} telemetry - null for a send that is not counted
 * @param {Error} err - the failure
 * @param {number} bytes - the size of the message
 * @returns {void}
 */
function recordDrop(telemetry, err, bytes) {
  if (!telemetry) {
    return;
  }
  if (constants.REFUSED_CODES.includes(err.hotShotsCode)) {
    telemetry.recordBytesDroppedQueue(bytes);
  } else {
    telemetry.recordBytesDroppedWriter(bytes);
  }
}

/**
 * Logs the failure of a metric that the client's errorHandler sent. Passing it
 * back to errorHandler would loop for a handler that sends on every failure.
 * @param {Error} error - the send failure
 * @returns {void}
 */
function logErrorHandlerSendFailure(error) {
  console.error('hot-shots: a metric sent from inside errorHandler failed, so it is logged rather than ' +
    `passed back to errorHandler: ${error && error.message}`);
}

/**
 * Fails a send that never reached the transport, on a later tick: to its
 * callback, else to errorHandler. The errorHandler is read again when the tick
 * runs, since it can be cleared in between.
 * @param {Client} client - the client that refused the send
 * @param {Function} [callback] - the send callback, if any
 * @param {Error} error - the failure to report
 * @param {string} context - the call site, for log lines
 * @returns {boolean} false when neither is set, leaving the fallback to the caller
 */
function failSendLater(client, callback, error, context) {
  if (callback) {
    failLater(callback, () => error);
    return true;
  }
  const sentFrom = helpers.getActiveErrorHandlers();
  if (sentFrom.includes(client.errorHandler)) {
    logErrorHandlerSendFailure(error);
    return true;
  }
  if (client.errorHandler) {
    failLater(err => helpers.reportError(client, err, context, String(err), sentFrom), () => error);
    return true;
  }
  return false;
}

/**
 * Fails a send that Client gave up on before handing it to a transport.
 * @param {Client} client - the client that refused the send
 * @param {Error} err - the failure, not yet wrapped
 * @param {Object} send
 * @param {Function} [send.callback] - the send callback, if any
 * @param {Telemetry|null} send.telemetry - null for a send that is not counted
 * @param {number} send.bytes - the size of the message
 * @param {string} send.context - the call site, for log lines
 * @param {Object} [send.socket] - the transport it was for, if there is one
 * @returns {void}
 */
function failUnsent(client, err, { callback, telemetry, bytes, context, socket }) {
  recordDrop(telemetry, err, bytes);
  const error = formatSendError(err);
  if (failSendLater(client, callback, error, context)) {
    return;
  }
  console.error(String(error));
  if (socket) {
    // For listeners on client.socket, as reportSendFailure does.
    setImmediate(() => socket.emit('error', error));
  }
}

/**
 * Creates the state of a run of queue-full refusals. A parent and its children
 * share one, as they share a socket. heldBack counts the refusals not logged
 * since the first, or is null when no run is in progress.
 * @returns {Object} the run
 */
function createRefusalRun() {
  return { heldBack: null, lastRefusalAt: 0 };
}

/**
 * Ends a client's run of refusals, logging how many were held back.
 * @param {Client} client - a client sharing the run
 * @returns {void}
 */
function endRefusalRun(client) {
  const run = client._refusalRun;
  if (run.heldBack > 0) {
    console.error(`hot-shots: dropped ${run.heldBack} more metrics while a send queue was full, ` +
      'after logging the first');
  }
  run.heldBack = null;
}

/**
 * Ends a client's run of refusals if a successful send shows it is over.
 * @param {Client} client - the client whose send succeeded
 * @returns {void}
 */
function noteSendSucceeded(client) {
  const run = client._refusalRun;
  if (run.heldBack !== null && performance.now() - run.lastRefusalAt >= constants.REFUSAL_RUN_QUIET_MS) {
    endRefusalRun(client);
  }
}

/**
 * Whether a failure should be left out of the console: a queue-full refusal
 * after the first of its run. Counts it for the summary line.
 * @param {Client} client - the client whose send failed
 * @param {Error} error - the failure
 * @returns {boolean} true if the failure was held back
 */
function holdBackRefusal(client, error) {
  if (!constants.QUEUE_FULL_CODES.includes(error.hotShotsCode)) {
    return false;
  }
  const run = client._refusalRun;
  run.lastRefusalAt = performance.now();
  if (run.heldBack === null) {
    run.heldBack = 0;
    return false;
  }
  run.heldBack++;
  return true;
}

/**
 * Reports a failed send that has no callback: to errorHandler, else to the
 * console and as an 'error' event on the socket.
 * @param {Client} client - the client whose send failed
 * @param {Error} error - the failure, from formatSendError
 * @param {Object} send
 * @param {Object} send.socket - the transport the send was made on
 * @param {Function[]} send.sentFrom - the errorHandlers the send came from
 * @param {boolean} send.replacementTried - whether the failure has already
 *   been given a socket replacement
 * @returns {void}
 */
function reportSendFailure(client, error, { socket, sentFrom, replacementTried }) {
  const sentFromErrorHandler = sentFrom.includes(client.errorHandler);
  if (client.errorHandler && !sentFromErrorHandler) {
    helpers.callErrorHandler(client, error, 'a send failure', sentFrom);
    return;
  }
  if (holdBackRefusal(client, error)) {
    return;
  }
  if (sentFromErrorHandler) {
    // Not emitted on the socket, whose errorListener would call errorHandler.
    logErrorHandlerSendFailure(error);
    return;
  }
  // An errorListener on the socket logs the emit below itself.
  if (!hasErrorListenerOnSocket(client, socket)) {
    console.error(String(error));
  }
  if (replacementTried) {
    markReplacementTried(error);
  }
  // For backwards compatibility with listeners on client.socket.
  socket.emit('error', error);
}

module.exports = {
  formatSendError: formatSendError,
  recordDrop: recordDrop,
  logErrorHandlerSendFailure: logErrorHandlerSendFailure,
  failSendLater: failSendLater,
  failUnsent: failUnsent,
  createRefusalRun: createRefusalRun,
  endRefusalRun: endRefusalRun,
  noteSendSucceeded: noteSendSucceeded,
  reportSendFailure: reportSendFailure
};
