const helpers = require('./helpers');
const { hasErrorListenerOnSocket } = require('./errorListener');

// Where a failed send is reported.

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
 * Gives a send failure to the client's errorHandler. A failure of a metric that
 * errorHandler itself sent is logged instead, since passing it back would loop
 * for a handler that sends on every failure.
 * @param {Client} client - the client whose send failed
 * @param {Error} error - the failure, from formatSendError
 * @param {string} context - the call site, for log lines
 * @param {Array<Function|Object>} sentFrom - what the send came from, from getActiveErrorHandlers
 * @returns {boolean} false with no errorHandler, leaving the fallback to the caller
 */
function reportToErrorHandler(client, error, context, sentFrom) {
  if (!client.errorHandler) {
    return false;
  }
  if (!sentFrom.includes(client.errorHandler)) {
    helpers.callErrorHandler(client, error, context, sentFrom);
  } else {
    console.error('hot-shots: a metric sent from inside errorHandler failed, so it is logged rather than ' +
      `passed back to errorHandler: ${error && error.message}`);
  }
  return true;
}

/**
 * Reports a failed send that has no callback: to errorHandler, else to the
 * console and as an 'error' event on the socket. The failure of a metric that an
 * 'error' listener on the socket itself sent is only logged, since emitting it
 * would loop.
 * @param {Client} client - the client whose send failed
 * @param {Error} error - the failure, from formatSendError
 * @param {Object} send
 * @param {Object} [send.socket] - the transport the send was made on, if there was one
 * @param {Array<Function|Object>} send.sentFrom - what the send came from, from getActiveErrorHandlers
 * @returns {void}
 */
function reportSendFailure(client, error, { socket, sentFrom }) {
  if (reportToErrorHandler(client, error, 'a send failure', sentFrom)) {
    return;
  }
  if (socket && sentFrom.includes(socket)) {
    console.error('hot-shots: a metric sent from inside a socket error listener failed, so it is logged rather ' +
      `than emitted on the socket: ${error.message}`);
    return;
  }
  // An errorListener on the socket logs the emit below itself.
  if (!socket || !hasErrorListenerOnSocket(client, socket)) {
    console.error(String(error));
  }
  if (socket) {
    // For backwards compatibility with listeners on client.socket.
    helpers.runAsErrorHandler(socket, sentFrom, () => socket.emit('error', error));
  }
}

module.exports = {
  formatSendError: formatSendError,
  reportToErrorHandler: reportToErrorHandler,
  reportSendFailure: reportSendFailure
};
