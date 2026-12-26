const constants = require('./constants');
const helpers = require('./helpers');
const { failLater } = require('./deferredFailures');
const { hasErrorListenerOnSocket } = require('./errorListener');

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
 * Fails a send that never reached the transport, on a later tick: to its
 * callback, else to errorHandler, or to the console if that is cleared before
 * the tick runs.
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
  if (!client.errorHandler) {
    return false;
  }
  const sentFrom = helpers.getActiveErrorHandlers();
  failLater(() => {
    if (!reportToErrorHandler(client, error, context, sentFrom)) {
      console.error(String(error));
    }
  }, () => error);
  return true;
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
 * Creates the state that limits how often queue-full refusals are logged. A
 * parent and its children share one, as they share a socket.
 * @returns {Object} when one was last logged, and how many were held back since
 */
function createRefusalLog() {
  return { heldBack: 0, lastLoggedAt: null };
}

/**
 * Logs how many refusals were held back since the last one logged, if any were.
 * @param {Client} client - a client sharing the refusal log
 * @returns {void}
 */
function logHeldBackRefusals(client) {
  const refusals = client._refusalLog;
  if (refusals.heldBack > 0) {
    console.error(`hot-shots: dropped ${refusals.heldBack} more sends while a send queue was full`);
    refusals.heldBack = 0;
  }
}

/**
 * Whether a failure should be left out of the console: a queue-full refusal
 * less than REFUSAL_LOG_INTERVAL_MS after the last one logged.
 * @param {Client} client - the client whose send failed
 * @param {Error} error - the failure
 * @returns {boolean} true if the failure was held back
 */
function holdBackRefusal(client, error) {
  if (!constants.QUEUE_FULL_CODES.includes(error.hotShotsCode)) {
    return false;
  }
  const refusals = client._refusalLog;
  const now = performance.now();
  if (refusals.lastLoggedAt !== null && now - refusals.lastLoggedAt < constants.REFUSAL_LOG_INTERVAL_MS) {
    refusals.heldBack++;
    return true;
  }
  logHeldBackRefusals(client);
  refusals.lastLoggedAt = now;
  return false;
}

/**
 * Gives a send failure to the client's errorHandler. A failure of a metric that
 * errorHandler itself sent is logged instead, since passing it back would loop
 * for a handler that sends on every failure.
 * @param {Client} client - the client whose send failed
 * @param {Error} error - the failure, from formatSendError
 * @param {string} context - the call site, for log lines
 * @param {Function[]} sentFrom - the errorHandlers the send came from
 * @returns {boolean} false with no errorHandler, leaving the fallback to the caller
 */
function reportToErrorHandler(client, error, context, sentFrom) {
  if (!client.errorHandler) {
    return false;
  }
  if (!sentFrom.includes(client.errorHandler)) {
    helpers.callErrorHandler(client, error, context, sentFrom);
  } else if (!holdBackRefusal(client, error)) {
    console.error('hot-shots: a metric sent from inside errorHandler failed, so it is logged rather than ' +
      `passed back to errorHandler: ${error && error.message}`);
  }
  return true;
}

/**
 * Reports a failed send that has no callback: to errorHandler, else to the
 * console and as an 'error' event on the socket. A queue-full refusal is only
 * logged. The socket still works, and on the application's own stream an
 * 'error' would make it look broken.
 * @param {Client} client - the client whose send failed
 * @param {Error} error - the failure, from formatSendError
 * @param {Object} send
 * @param {Object} send.socket - the transport the send was made on
 * @param {Function[]} send.sentFrom - the errorHandlers the send came from
 * @returns {void}
 */
function reportSendFailure(client, error, { socket, sentFrom }) {
  if (reportToErrorHandler(client, error, 'a send failure', sentFrom)) {
    return;
  }
  if (constants.QUEUE_FULL_CODES.includes(error.hotShotsCode)) {
    if (!holdBackRefusal(client, error)) {
      console.error(String(error));
    }
    return;
  }
  // An errorListener on the socket logs the emit below itself.
  if (!hasErrorListenerOnSocket(client, socket)) {
    console.error(String(error));
  }
  // For backwards compatibility with listeners on client.socket.
  socket.emit('error', error);
}

module.exports = {
  formatSendError: formatSendError,
  recordDrop: recordDrop,
  failSendLater: failSendLater,
  failUnsent: failUnsent,
  createRefusalLog: createRefusalLog,
  logHeldBackRefusals: logHeldBackRefusals,
  reportToErrorHandler: reportToErrorHandler,
  reportSendFailure: reportSendFailure
};
