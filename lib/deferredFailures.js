// Calling back send failures on a later tick. Used by the transports and by
// Client, which fails some sends before they reach one.

/**
 * Invokes a send callback, containing anything it throws. Failures are called
 * back in batches, and an escaping throw would abandon the rest of the batch,
 * which close() waits on. Logged rather than given to errorHandler, which is
 * the most likely thing to have thrown.
 * @param {Function} callback - the send callback to invoke
 * @param {Error} error - the failure to report to it
 * @param {string} context - what this fan-out was doing, for the log line
 * @returns {void}
 */
const invokeCallback = (callback, error, context) => {
  try {
    callback(error);
  } catch (callbackError) {
    console.error(`hot-shots: a send callback threw while ${context}; original error: ` +
      `${error && error.message}; callback error: ${callbackError && callbackError.message}`);
  }
};

// Failures waiting for the next tick. Shared by every client in the process, so
// a burst costs one setImmediate.
const pendingFailures = [];
// A test's fake clock swaps the global setImmediate, and restoring it loses
// whatever was scheduled on the fake. The drain is therefore also scheduled on
// the setImmediate hot-shots loaded with, and scheduled again if the global has
// changed since, in case hot-shots was itself loaded under a fake clock.
const originalSetImmediate = setImmediate;
let scheduledWith = null;

/**
 * Calls back every failure queued since the last drain.
 * @returns {void}
 */
const drainPendingFailures = () => {
  const batch = pendingFailures.splice(0, pendingFailures.length);
  for (let i = 0; i < batch.length; i++) {
    invokeCallback(batch[i].callback, batch[i].createError(), 'reporting a refused send');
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
 * A stalled transport can refuse hundreds of thousands of sends in one tick, so
 * they share one immediate, and each Error is only built when its callback runs.
 * A failure queued by one of those callbacks waits for the next tick.
 * @param {Function} [callback] - the send callback, if any
 * @param {Function} createError - builds the Error, called on the later tick
 * @returns {void}
 */
const failLater = (callback, createError) => {
  if (!callback) {
    // Only a caller using a transport directly gives no callback.
    return;
  }
  if (pendingFailures.length === 0 || scheduledWith !== setImmediate) {
    scheduledWith = setImmediate;
    setImmediate(drainPendingFailures);
    if (setImmediate !== originalSetImmediate) {
      originalSetImmediate(drainPendingFailures);
    }
  }
  pendingFailures.push({ callback: callback, createError: createError });
};

module.exports = {
  failLater: failLater,
  invokeCallback: invokeCallback
};
