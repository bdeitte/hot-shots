// Calling back send failures on a later tick. Used by the transports and by
// Client, which fails some sends before they reach one.

/**
 * Invokes a send callback with a failure, containing anything it throws, which
 * would otherwise be an uncaught exception. Logged rather than given to
 * errorHandler, which is the most likely thing to have thrown.
 * @param {Function} callback - the send callback to invoke
 * @param {Error} error - the failure to report to it
 * @returns {void}
 */
const invokeCallback = (callback, error) => {
  try {
    callback(error);
  } catch (callbackError) {
    console.error('hot-shots: a send callback threw while reporting a failed send; original error: ' +
      `${error && error.message}; callback error: ${callbackError && callbackError.message}`);
  }
};

/**
 * Invokes a send callback with a failure on a later tick.
 *
 * Every failure that is known before send() returns goes through here. On the
 * send's own stack, a callback that sends a metric on failure would fail again
 * and recurse until the process threw RangeError. dgram and net errors already
 * arrive on a later tick.
 *
 * A transport can fail a great many sends in one tick, so each Error is only
 * built when its callback runs.
 * @param {Function} [callback] - the send callback, if any
 * @param {Function} createError - builds the Error, called on the later tick
 * @returns {void}
 */
const failLater = (callback, createError) => {
  if (!callback) {
    // Only a caller using a transport directly gives no callback.
    return;
  }
  setImmediate(() => invokeCallback(callback, createError()));
};

module.exports = {
  failLater: failLater
};
