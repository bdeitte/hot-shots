// Calling back send failures on a later tick, and containing a callback that
// throws. Shared by the transports and by Client, which fails some sends before
// they reach a transport.

/**
 * Invokes a send callback, containing anything it throws.
 *
 * Every fan-out of send failures calls a batch of send callbacks in a loop.
 * Each one lands in user code - a per-send callback, or the client's
 * errorHandler. An escaping throw would abandon the rest of the batch. Those
 * entries have already been spliced out of the queue that held them, so nothing
 * would ever call them back. That breaks the exactly-once contract the client's
 * drain logic depends on. From close()'s cancel path it also hangs close()
 * itself, before it can shut the socket.
 *
 * Reported rather than swallowed, per the convention in lib/statsd.js. The sink
 * is console.error rather than errorHandler because the errorHandler is the most
 * likely thing to have thrown here in the first place.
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

// Failures waiting to be called back on the next tick. Module-global so a burst
// across every transport in the process costs one setImmediate rather than one
// each. invokeCallback keeps one client's throwing callback from abandoning
// another client's entries in the shared batch.
const pendingFailures = [];
// The setImmediate that scheduled the pending drain. A test's fake clock swaps
// the global, and restoring it loses whatever was scheduled on the fake.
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
 * Every transport has at least one path that fails a send without attempting any
 * I/O: a destroyed socket, a refused write, a synchronous throw. Calling back
 * from those paths directly would run the callback on the same stack frame as
 * the send. A callback that sends a metric on failure would then re-enter the
 * same always-failing path with no terminating condition, growing the stack by
 * a constant per resend until the process throws RangeError.
 *
 * The invariant this maintains: a send failure never calls back on the same
 * stack frame as the send. Real I/O errors from dgram and net already satisfy
 * it by arriving from the event loop. unix-dgram does not: it calls back
 * inside send(), so the uds transport routes its failures through here too.
 *
 * Batched into a single immediate per tick, and the Error is built from a factory
 * only when the callback runs. A burst against a stalled transport can refuse
 * hundreds of thousands of sends in one tick. One immediate plus one
 * stack-capturing Error each would cost far more memory than the socket
 * backlog this exists to bound.
 *
 * Draining swaps the queue out first. A callback that resends and fails again
 * therefore lands in a fresh queue scheduled for the next tick, rather than
 * extending this drain. Each generation stays on its own tick, which is what
 * keeps the whole thing from becoming the recursion it is meant to prevent.
 * @param {Function} [callback] - the send callback, if any
 * @param {Function} createError - builds the Error, called on the later tick
 * @returns {void}
 */
const failLater = (callback, createError) => {
  if (!callback) {
    // Nowhere to report this. Client.sendMessage always supplies a callback, so
    // this is only reachable by a caller using a transport directly. Logging
    // here instead would let a single stalled-socket burst write hundreds of
    // thousands of lines to the console.
    return;
  }
  if (pendingFailures.length === 0 || scheduledWith !== setImmediate) {
    scheduledWith = setImmediate;
    setImmediate(drainPendingFailures);
  }
  pendingFailures.push({ callback: callback, createError: createError });
};

module.exports = {
  failLater: failLater,
  invokeCallback: invokeCallback
};
