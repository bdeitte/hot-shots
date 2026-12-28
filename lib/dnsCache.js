const dns = require('dns');
const util = require('util');
const { DNS_COOLDOWN_BASE_MS, DNS_COOLDOWN_CODE, DNS_COOLDOWN_MAX_MS, DNS_LOOKUP_FAILED_CODE,
  DNS_MAX_PENDING, DNS_QUEUE_FULL_CODE } = require('./constants');
const { dnsQueueClosedError, hotShotsError } = require('./helpers');
const { failLater, invokeCallback } = require('./deferredFailures');

const debug = util.debuglog('hot-shots');

// The cacheDns lookup cache that sits in front of a udp socket. NETWORKING.md
// has a flowchart of the path a send takes through it.

/**
 * Marks a resolver error as a failed DNS lookup, so Client.close() can tell it
 * apart from a write failure. The resolver's own code stays on `code`.
 * @param {Error|null} error - the lookup error, or null on success
 * @returns {Error|null} the same error
 */
const markLookupFailed = (error) => {
  if (error && typeof error === 'object' && !error.hotShotsCode) {
    error.hotShotsCode = DNS_LOOKUP_FAILED_CODE;
  }
  return error;
};

/**
 * Creates the cache for one hostname. Sends share a single lookup while there
 * is no address yet, and past the TTL they keep using the old address while one
 * refresh runs. After two TTLs with no lookup, which only a client that sends
 * rarely reaches, they wait for one and use the old address only if it fails.
 * @param {Object} options
 * @param {string} options.host - the hostname to resolve
 * @param {number} options.ttl - how long an address stays fresh, in ms
 * @param {number} options.family - the socket's address family, 4 or 6. An
 *   unpinned lookup can answer with an address the socket cannot send to.
 * @param {Function} options.sendToSocket - sends (buf, address, callback)
 * @param {Function} options.reportRefreshFailure - given (error, cachedAddress)
 *   for the first failed refresh of a streak, which has no send to report to
 * @returns {Object} send, cancelPending and isCancelled
 */
const createDnsCache = ({ host, ttl, family, sendToSocket, reportRefreshFailure }) => {
  let address;
  let lookupInFlight = false;
  // Sends waiting for the lookup in flight, as { buf, callback }.
  let pending = [];
  // Set for good by cancelPending. Without it, a cancelled callback that sends
  // again would queue an entry that nothing would ever call back.
  let cancelled = false;
  // Both timestamps use performance.now(), since a system clock set back would
  // extend the TTL or the cooldown by as much.
  let resolvedAt = 0;
  let failedAt = 0;
  let consecutiveFailures = 0;
  let lastError = null;

  /**
   * Whether the last lookup failed too recently to try another. Without the
   * wait, a resolver that fails fast would mean one lookup per send. It doubles
   * from a short start so that a brief outage recovers quickly, and its ceiling
   * is seconds because only a send retries the lookup: it is also how long
   * sends are still refused after the resolver recovers.
   * @returns {boolean} true while the cooldown is in effect
   */
  const isCoolingDown = () => {
    if (consecutiveFailures === 0) {
      return false;
    }
    const cooldownMs = Math.min(DNS_COOLDOWN_MAX_MS, DNS_COOLDOWN_BASE_MS * Math.pow(2, consecutiveFailures - 1));
    return performance.now() - failedAt <= cooldownMs;
  };

  /**
   * Whether a send has to wait for a lookup rather than use the address. Once
   * one send waits, later ones do too until that lookup finishes.
   * @returns {boolean} true if there is no address, or none checked recently
   */
  const mustWaitForLookup = () => {
    if (address === undefined || pending.length > 0) {
      return true;
    }
    const lastLookupAt = Math.max(resolvedAt, failedAt);
    return !lookupInFlight && !isCoolingDown() && performance.now() - lastLookupAt > 2 * ttl;
  };

  /**
   * Empties the queue, returning what was in it.
   * @returns {Array} the queued sends
   */
  const takePending = () => {
    const taken = pending;
    pending = [];
    return taken;
  };

  /**
   * Records a failed lookup. With no address it fails the queued sends.
   * Otherwise they go to the old address, and the first failure of a streak is
   * reported.
   * @param {Error} error - the lookup error
   * @returns {void}
   */
  const onLookupFailed = (error) => {
    debug('hot-shots DNS cache: lookup error - %s', error && error.message);
    failedAt = performance.now();
    consecutiveFailures++;
    lastError = markLookupFailed(error);
    if (address === undefined) {
      takePending().forEach(entry => failLater(entry.callback, () => error));
      return;
    }
    takePending().forEach(entry => sendToSocket(entry.buf, address, entry.callback));
    if (consecutiveFailures === 1) {
      reportRefreshFailure(error, address);
    }
  };

  /**
   * Records a resolved address and sends whatever was waiting for it.
   * @param {string} resolved - the resolved address
   * @returns {void}
   */
  const onResolved = (resolved) => {
    debug('hot-shots DNS cache: resolved %s to %s', host, resolved);
    address = resolved;
    resolvedAt = performance.now();
    consecutiveFailures = 0;
    lastError = null;
    takePending().forEach(entry => sendToSocket(entry.buf, resolved, entry.callback));
  };

  /**
   * Starts a lookup, unless one is running or the last failed too recently.
   * @returns {void}
   */
  const startLookupIfDue = () => {
    if (lookupInFlight || isCoolingDown()) {
      return;
    }
    lookupInFlight = true;
    debug('hot-shots DNS cache: looking up %s', host);
    try {
      dns.lookup(host, { family: family }, (error, resolved) => {
        lookupInFlight = false;
        if (cancelled) {
          debug('hot-shots DNS cache: result arrived after cancellation, ignoring');
        } else if (error) {
          onLookupFailed(error);
        } else {
          onResolved(resolved);
        }
      });
    } catch (lookupError) {
      // dns.lookup throws for some invalid input, such as a non-string host.
      lookupInFlight = false;
      onLookupFailed(lookupError);
    }
  };

  /**
   * Makes room in a full queue: the oldest send goes to the old address, or
   * fails if there is none.
   * @returns {void}
   */
  const evictOldestPending = () => {
    const oldest = pending.shift();
    if (address !== undefined) {
      sendToSocket(oldest.buf, address, oldest.callback);
      return;
    }
    failLater(oldest.callback, () => hotShotsError(
      `hot-shots: dropped metric while resolving ${host}, ${DNS_MAX_PENDING} sends already queued`,
      DNS_QUEUE_FULL_CODE));
  };

  /**
   * Refuses a send made during the cooldown with no address to use. The
   * resolver's own code stays on `code`, so a handler matching ENOTFOUND keeps
   * matching for the whole failure streak.
   * @param {Function} callback - the send callback
   * @returns {void}
   */
  const refuseCoolingDown = (callback) => {
    debug('hot-shots DNS cache: dropping send, the lookup for %s is in cooldown', host);
    // Read now, since a lookup can finish before the factory below runs.
    const resolverCode = lastError && lastError.code;
    failLater(callback, () => {
      const error = hotShotsError(`hot-shots: dropped metric, the DNS lookup for ${host} ` +
        'recently failed and the next attempt is not due yet', DNS_COOLDOWN_CODE);
      error.code = resolverCode || DNS_COOLDOWN_CODE;
      return error;
    });
  };

  return {
    send: (buf, callback) => {
      // Before the cached address is used: the socket may already be closed.
      if (cancelled) {
        failLater(callback, () => dnsQueueClosedError(host));
        return;
      }
      if (!mustWaitForLookup()) {
        sendToSocket(buf, address, callback);
        if (performance.now() - resolvedAt > ttl) {
          startLookupIfDue();
        }
        return;
      }
      if (!lookupInFlight && isCoolingDown()) {
        refuseCoolingDown(callback);
        return;
      }
      pending.push({ buf: buf, callback: callback });
      if (pending.length > DNS_MAX_PENDING) {
        evictOldestPending();
      }
      startLookupIfDue();
    },

    /**
     * Fails every queued send and refuses all later ones. Calls back before
     * returning, unlike other failures, because close() reads
     * messagesInFlight straight after.
     * @param {Error} error - the error each queued callback receives
     * @returns {void}
     */
    cancelPending: (error) => {
      cancelled = true;
      takePending().forEach(entry => {
        if (entry.callback) {
          invokeCallback(entry.callback, error, 'cancelling the DNS queue');
        }
      });
    },

    isCancelled: () => cancelled
  };
};

module.exports = {
  createDnsCache: createDnsCache,
  markLookupFailed: markLookupFailed
};
