const constants = require('./constants');
const fs = require('fs');
const util = require('util');

const debug = util.debuglog('hot-shots');

/**
 * Replace any characters that can't be sent on with an underscore.
 * Used for tag keys where colons are not allowed (colon separates key from value).
 */
function sanitizeTags(value, telegraf) {
  // Characters that break the protocol in tag keys:
  // : - separates tag key from value (not allowed in keys)
  // | - separates metric components
  // , - separates tags
  // @ - used for sample rate (StatsD only)
  // # - tag prefix character (DogStatsD only)
  // \n, \r - break the line protocol (some receivers split on \r as well as \n)
  const blocklist = telegraf ? /:|\||,|\n|\r/g : /:|\||@|,|#|\n|\r/g;
  // Replace reserved chars with underscores.
  let sanitized = String(value).replace(blocklist, '_');

  // For telegraf, replace trailing backslashes as they break the line protocol
  // by escaping the delimiter that comes after the tag value
  if (telegraf && sanitized.endsWith('\\')) {
    sanitized = sanitized.slice(0, -1) + '_';
  }

  return sanitized;
}

/**
 * Replace any characters that can't be sent on with an underscore.
 * Used for tag values where colons ARE allowed (e.g., URLs).
 */
function sanitizeTagValue(value, telegraf) {
  // Characters that break the protocol in tag values:
  // | - separates metric components
  // , - separates tags
  // @ - used for sample rate (StatsD only)
  // # - tag prefix character (DogStatsD only)
  // \n, \r - break the line protocol (some receivers split on \r as well as \n)
  // Note: colons ARE allowed in tag values
  const blocklist = telegraf ? /\||,|\n|\r/g : /\||@|,|#|\n|\r/g;
  // Replace reserved chars with underscores.
  let sanitized = String(value).replace(blocklist, '_');

  // For telegraf, replace trailing backslashes as they break the line protocol
  // by escaping the delimiter that comes after the tag value
  if (telegraf && sanitized.endsWith('\\')) {
    sanitized = sanitized.slice(0, -1) + '_';
  }

  return sanitized;
}

/**
 * Replace any characters in metric names that can't be sent on with an underscore
 */
function sanitizeMetricName(value) {
  // Characters that break the protocol in metric names:
  // : - separates metric name from value
  // | - separates metric components
  // \n, \r - break the line protocol (some receivers split on \r as well as \n)
  const blocklist = /:|\||\n|\r/g;
  return String(value).replace(blocklist, '_');
}

/**
 * Replace the characters that end a field (|) or a line (\n, \r) with an
 * underscore. Used for set values and for event and service check fields.
 * Colons are kept: set values such as IPv6 addresses contain them, and
 * receivers accept them in these fields.
 */
function sanitizeFieldValue(value) {
  return String(value).replace(/\||\n|\r/g, '_');
}

/**
 * Replace :, |, \n and \r with an underscore. Used for values of metric types
 * other than sets that are not numbers. The Datadog Agent reads a : in these
 * values as a separator between several values, so one call could otherwise
 * send many samples.
 */
function sanitizeNumericValue(value) {
  return String(value).replace(/:|\||\n|\r/g, '_');
}

/**
 * Escape newlines as the two characters \n and remove carriage returns. Used
 * for event titles and text and for service check messages, where line breaks
 * matter to the reader. This is the escape the official DogStatsD clients use,
 * and the Datadog agent turns it back into a newline in events.
 */
function escapeNewlines(value) {
  return String(value).replace(/\r/g, '').replace(/\n/g, '\\n');
}

/**
 * Format tags properly before sending on
 */
function formatTags(tags, telegraf) {
  if (Array.isArray(tags)) {
    // Sanitize each tag in the array
    return tags.map(tag => {
      // If tag contains a colon (not at position 0), sanitize key and value separately
      const colonIndex = typeof tag === 'string' ? tag.indexOf(':') : -1;
      if (colonIndex > 0) {
        const key = tag.substring(0, colonIndex);
        const value = tag.substring(colonIndex + 1);
        return `${sanitizeTags(key, telegraf)}:${sanitizeTagValue(value, telegraf)}`;
      }
      // For tags without colons (or colon at start), sanitize as a key (most restrictive)
      return sanitizeTags(tag, telegraf);
    });

  } else {
    return Object.keys(tags).map(key => {
      return `${sanitizeTags(key, telegraf)}:${sanitizeTagValue(tags[key], telegraf)}`;
    });
  }
}

/**
 * Overrides tags in parent with tags from child with the same name (case sensitive) and return the result as new
 * array. parent and child are not mutated.
 */
function overrideTags (parent, child, telegraf) {
  if (! child) {
    return parent;
  }

  const formattedChild = formatTags(child, telegraf);
  const childCopy = new Map();
  const toAppend = [];

  formattedChild.forEach(tag => {
    const idx = typeof tag === 'string' ? tag.indexOf(':') : -1;
    if (idx < 1) {
      toAppend.push(tag);
    } else {
      const key = tag.substring(0, idx);
      if (!childCopy.has(key)) {
        childCopy.set(key, []);
      }
      childCopy.get(key).push(tag);
    }
  });

  const result = parent.filter(tag => {
    const idx = typeof tag === 'string' ? tag.indexOf(':') : -1;
    if (idx < 1) {
      return true;
    }
    const key = tag.substring(0, idx);
    return !childCopy.has(key);
  });

  for (const tags of childCopy.values()) {
    for (const tag of tags) {
      result.push(tag);
    }
  }
  result.push(...toAppend);
  return result;
}

/**
 * Formats a date for use with DataDog
 */
function formatDate(date) {
  let timestamp;
  if (date instanceof Date) {
    // Datadog expects seconds.
    timestamp = Math.round(date.getTime() / 1000);
  } else if (date instanceof Number || typeof date === 'number') {
    // Make sure it is an integer, not a float.
    timestamp = Math.round(date);
  }
  return timestamp;
}

/**
 * Converts int to a string IP
 */
function intToIP(int) {
  const part1 = int & 255;
  const part2 = ((int >> 8) & 255);
  const part3 = ((int >> 16) & 255);
  const part4 = ((int >> 24) & 255);

  return `${part4}.${part3}.${part2}.${part1}`;
}

/**
 * Returns the system default interface on Linux
 */
function getDefaultRoute() {
  try {
    const fileContents = fs.readFileSync('/proc/net/route', 'utf8'); // eslint-disable-line no-sync
    const routes = fileContents.split('\n');
    for (const route of routes) {
      const fields = route.trim().split('\t');
      if (fields[1] === '00000000') {
        const address = fields[2];
        // Convert to little endian by splitting every 2 digits and reversing that list
        const littleEndianAddress = address.match(/.{2}/g).reverse().join('');
        return intToIP(parseInt(littleEndianAddress, 16));
      }
    }
  } catch (e) {
    console.error('Could not get default route from /proc/net/route');
  }
  return null;
}

/**
 * Normalize prefix to ensure it ends with a period separator if non-empty
 */
function normalizePrefix(prefix) {
  if (prefix && !prefix.endsWith('.')) {
    return prefix + '.';
  }
  return prefix || '';
}

/**
 * Normalize suffix to ensure it starts with a period separator if non-empty
 */
function normalizeSuffix(suffix) {
  if (suffix && !suffix.startsWith('.')) {
    return '.' + suffix;
  }
  return suffix || '';
}

/**
 * Validates a cardinality value against the allowed set, returning the
 * normalized lowercase value or undefined (with a console.error on invalid).
 */
function validateCardinality(value) {
  if (value === undefined || value === null || value === '') {
    return undefined;
  }
  const normalized = String(value).toLowerCase();
  if (constants.CARDINALITY_VALUES.indexOf(normalized) === -1) {
    console.error(`hot-shots: invalid cardinality '${value}' — expected one of ` +
      `${constants.CARDINALITY_VALUES.join(', ')}; ignoring`);
    return undefined;
  }
  return normalized;
}

/**
 * Sanitizes External Data (DD_EXTERNAL_ENV) by trimming and stripping control
 * characters and pipe characters. Returns undefined for empty input.
 */
function sanitizeExternalData(value) {
  if (!value) {
    return undefined;
  }
  // Strip control characters and the pipe delimiter, matching the C# client.
  const sanitized = String(value).trim().replace(/[\x00-\x1f|]+/g, ''); // eslint-disable-line no-control-regex
  return sanitized === '' ? undefined : sanitized;
}

/**
 * Returns true if an env var value represents a disabled/false setting.
 */
function isFalseyEnvValue(value) {
  if (value === undefined || value === null) {
    return false;
  }
  return constants.FALSEY_ENV_VALUES.indexOf(String(value).toLowerCase()) !== -1;
}

/**
 * Determines whether Datadog mode should auto-enable. True when not telegraf and
 * a Datadog signal env var is set. The `uds` protocol alone does NOT enable it.
 */
function detectDatadogMode(telegraf) {
  if (telegraf) {
    return false;
  }
  return constants.DATADOG_SIGNAL_ENV_VARS.some(name => process.env[name]);
}

/**
 * Parses a DD_DOGSTATSD_URL-style transport URL into hot-shots transport options.
 * Supports udp://host[:port], unix:///path/to/socket and unixgram:///path/to/socket.
 * Returns null (with a console.error) for unsupported or malformed URLs.
 */
function parseDogstatsdUrl(url) {
  const value = String(url);
  if (value.startsWith('unixstream://')) {
    console.error(`hot-shots: unsupported DD_DOGSTATSD_URL '${value}' — stream Unix sockets are not supported; ignoring`);
    return null;
  }
  const udsPrefix = ['unixgram://', 'unix://'].find(prefix => value.startsWith(prefix));
  if (udsPrefix) {
    const path = value.substring(udsPrefix.length);
    if (path === '') {
      console.error(`hot-shots: invalid DD_DOGSTATSD_URL '${value}' — missing socket path; ignoring`);
      return null;
    }
    return { protocol: constants.PROTOCOL.UDS, path: path };
  }
  if (value.startsWith('udp://')) {
    const rest = value.substring('udp://'.length);
    let host = rest;
    let portStr;
    const bracketMatch = rest.match(/^\[(.+)\](?::(\d+))?$/);
    if (bracketMatch) {
      host = bracketMatch[1];
      portStr = bracketMatch[2];
    } else {
      const firstColon = rest.indexOf(':');
      // A single colon separates host from port. Multiple colons without
      // brackets means a bare IPv6 address with no port.
      if (firstColon !== -1 && firstColon === rest.lastIndexOf(':')) {
        host = rest.substring(0, firstColon);
        portStr = rest.substring(firstColon + 1);
      }
    }
    if (host === '') {
      console.error(`hot-shots: invalid DD_DOGSTATSD_URL '${value}' — missing host; ignoring`);
      return null;
    }
    const config = { protocol: constants.PROTOCOL.UDP, host: host };
    if (portStr !== undefined) {
      if (!(/^\d+$/).test(portStr)) {
        console.error(`hot-shots: invalid port in DD_DOGSTATSD_URL '${value}'; ignoring`);
        return null;
      }
      const port = parseInt(portStr, 10);
      if (port < 1 || port > 65535) {
        console.error(`hot-shots: invalid port in DD_DOGSTATSD_URL '${value}'; ignoring`);
        return null;
      }
      config.port = port;
    } else {
      // Default to the standard DogStatsD port so the URL stays authoritative and
      // DD_DOGSTATSD_PORT is not consulted when a URL without a port is given.
      config.port = 8125;
    }
    return config;
  }
  console.error(`hot-shots: unsupported scheme in DD_DOGSTATSD_URL '${value}' — expected udp://, unix:// or unixgram://; ignoring`);
  return null;
}

/**
 * Resolves transport configuration from the DD_DOGSTATSD_URL env var or the
 * legacy DD_DOGSTATSD_SOCKET env var. Returns null when neither yields a config.
 */
function getDogstatsdEnvTransport() {
  if (process.env.DD_DOGSTATSD_URL) {
    const parsed = parseDogstatsdUrl(process.env.DD_DOGSTATSD_URL);
    if (parsed) {
      return parsed;
    }
    // The URL was set but invalid/unsupported (parseDogstatsdUrl already logged
    // why). Fall through to DD_DOGSTATSD_SOCKET rather than silently defaulting to
    // UDP localhost — e.g. a unixstream:// URL we reject paired with a usable
    // DD_DOGSTATSD_SOCKET should still reach the agent over UDS.
  }
  if (process.env.DD_DOGSTATSD_SOCKET) {
    // Trim and reject empty/whitespace-only paths so a stray blank value does not
    // silently route the client to an invalid socket (mirrors the URL parser's
    // missing-path validation).
    const socketPath = process.env.DD_DOGSTATSD_SOCKET.trim();
    if (socketPath === '') {
      console.error('hot-shots: invalid DD_DOGSTATSD_SOCKET — empty or whitespace-only socket path; ignoring');
      return null;
    }
    return { protocol: constants.PROTOCOL.UDS, path: socketPath };
  }
  return null;
}

/**
 * Clones caller-provided tags so later mutation of the original array/object
 * does not change what gets emitted at flush time.
 * @param tags {Array|Object=} Per-call tags, exactly as passed by the caller.
 * @returns {Array|Object=} A shallow copy of the tags, or the value unchanged
 *   when there is nothing to copy.
 */
function cloneTags(tags) {
  if (Array.isArray(tags)) {
    return tags.slice();
  }
  if (tags && typeof tags === 'object') {
    return Object.assign({}, tags);
  }
  return tags;
}

// Whether a metric sent now counts as sent from inside an errorHandler, across
// every client. Set by withSendOrigin, which callErrorHandler and the buffer and
// aggregator flushes go through.
let sendingFromErrorHandler = false;

/**
 * Runs fn with every metric sent during it counted as sent from inside an
 * errorHandler, or not. A send counted that way whose failure has no callback
 * is logged rather than passed back to an errorHandler, so a handler that sends
 * a metric on every failure cannot loop. callErrorHandler runs the handler this
 * way. A buffer or aggregator flush sends metrics later than, and away from,
 * where they were sent, so it runs its send this way with the origin it
 * recorded for them.
 * @param fromErrorHandler {Boolean} Whether sends during fn count as sent from inside an errorHandler.
 * @param fn {Function} The code to run.
 * @returns {*} what fn returns
 */
function withSendOrigin(fromErrorHandler, fn) {
  const outer = sendingFromErrorHandler;
  sendingFromErrorHandler = fromErrorHandler;
  try {
    return fn();
  } finally {
    sendingFromErrorHandler = outer;
  }
}

/**
 * Whether a metric sent now counts as sent from inside an errorHandler. See
 * withSendOrigin.
 * @returns {boolean} true inside an errorHandler call, or a flush of only metrics sent from one
 */
function isSendFromErrorHandler() {
  return sendingFromErrorHandler;
}

/**
 * Binds the current send origin to a callback that continues the caller's
 * code, so its sends count as the caller's. Without this, a callback run on
 * this stack inside a flush's origin, or later from a timer or a promise,
 * outside any, would get the origin of where it ran.
 * @param callback {Function} The callback to bind.
 * @returns {Function} The callback, run with the origin current now.
 */
function bindSendOrigin(callback) {
  const fromErrorHandler = sendingFromErrorHandler;
  return (...args) => withSendOrigin(fromErrorHandler, () => callback(...args));
}

/**
 * Calls a client's errorHandler, containing a throw so it cannot escape. Most
 * callers reach this from an event emit, a timer, or a transport's I/O
 * callback, where nothing above would catch it and the process would end. The
 * synchronous callers use it so one handler bug cannot surface at an unrelated
 * call site. Callers must check that client.errorHandler is set.
 * @param client The client whose errorHandler should run.
 * @param err {Error} The error to report to it.
 * @param context {String} A label for the call site, used in the log message.
 * @returns {void}
 */
function callErrorHandler(client, err, context) {
  try {
    withSendOrigin(true, () => client.errorHandler(err));
  } catch (handlerErr) {
    console.error(`hot-shots: errorHandler threw inside ${context}; ` +
      `original error: ${err && err.message}; handler error: ${handlerErr && handlerErr.message}`);
  }
}

/**
 * Reports a real failure: to the client's errorHandler when one is set, with a
 * throw contained by callErrorHandler, and otherwise to console.error, so the
 * failure is visible without NODE_DEBUG.
 * @param client The client whose errorHandler should run.
 * @param err {Error} The error to report.
 * @param context {String} A label for the call site, used in the log message.
 * @param [fallback] What console.error prints when there is no errorHandler.
 *   Defaults to the error itself.
 * @returns {void}
 */
function reportError(client, err, context, fallback) {
  if (client.errorHandler) {
    callErrorHandler(client, err, context);
  } else {
    console.error(fallback === undefined ? err : fallback);
  }
}

/**
 * Builds the Error for a failure hot-shots classified itself, carrying its
 * HOTSHOTS_* code on both `code` and `hotShotsCode`.
 * @param message {String} The error message.
 * @param hotShotsCode {String} The HOTSHOTS_* code.
 * @returns {Error} the coded error
 */
function hotShotsError(message, hotShotsCode) {
  const error = new Error(message);
  error.code = hotShotsCode;
  error.hotShotsCode = hotShotsCode;
  return error;
}

/**
 * Error for a send rejected because close() shut the cacheDns queue. It says
 * the client is closed rather than that a lookup was cancelled, because close()
 * shuts the queue on every close, including one where nothing was ever queued.
 * @param host {String} The hostname the transport resolves.
 * @returns {Error} the error, coded DNS_CLOSED_CODE
 */
function dnsQueueClosedError(host) {
  return hotShotsError(`hot-shots: send rejected, DNS-cached sends for ${host} ` +
    'are no longer accepted (the client is closed)', constants.DNS_CLOSED_CODE);
}

/**
 * Wraps a flush callback so it runs exactly once: when the flush calls back, or
 * once FLUSH_TIMEOUT has passed, with a FLUSH_TIMEOUT_CODE error, whichever is
 * first. The flush's callback fires from the transport's send callback, and
 * every transport has a way to never fire it. Two examples are a cold-start DNS
 * lookup that never resolves, and a tcp/stream write sitting in a socket whose
 * connect never completes. close() and flush(callback) must not hang on either.
 *
 * The timer is deliberately not unref'd. It can be the only thing left holding
 * the process open, and the callback must still run.
 *
 * A flush that fails after the wait on it ended has nowhere else to report:
 * its send callback is this wrapper, so the send failure path does not call
 * errorHandler itself. That late error is reported through the client instead
 * of being dropped, unless close() has closed the socket since. Closing it is
 * then what failed the send.
 * @param client The client flushing, for reporting a late error.
 * @param callback {Function} The callback to bound.
 * @param what {String} Names the wait, for the error message.
 * @param beforeTimeout {Function} [beforeTimeout] Runs when the time is up,
 *   before the timeout error. It may settle the flush through its normal path
 *   instead.
 * @returns {Function} The bounded callback.
 */
function boundFlushCallback(client, callback, what, beforeTimeout) {
  // The socket the flush is sent on, to tell a late failure that close()
  // caused from one of the send's own.
  const socket = client.socket;
  let settled = false;
  let timedOut = false;
  let timer = null;
  const settle = (err) => {
    if (settled) {
      if (err && timedOut && socket && socket.closeRequested) {
        // Destroying a socket fails the writes still pending on it, such as
        // one sitting in a tcp connect that never completed. The flush was
        // already reported as dropped with FLUSH_TIMEOUT_CODE, so reporting
        // this too would report one dropped flush twice.
        debug('hot-shots: %s failed once close() closed its socket, already reported as dropped: %s',
          what, err.message);
      } else if (err && timedOut) {
        reportError(client, err, `${what} after it was no longer waited on`,
          `hot-shots: ${what} failed after it was no longer waited on: ${err && err.message}`);
      }
      return;
    }
    settled = true;
    clearTimeout(timer);
    callback(err);
  };
  timer = setTimeout(() => {
    timedOut = true;
    if (beforeTimeout) {
      beforeTimeout();
    }
    if (settled) {
      return;
    }
    debug('hot-shots: %s did not settle within %dms, no longer waiting on it', what, constants.FLUSH_TIMEOUT);
    settle(hotShotsError(`hot-shots: stopped waiting on ${what}, it did not complete within ` +
      `${constants.FLUSH_TIMEOUT}ms`, constants.FLUSH_TIMEOUT_CODE));
  }, constants.FLUSH_TIMEOUT);
  return settle;
}

module.exports = {
  callErrorHandler: callErrorHandler,
  isSendFromErrorHandler: isSendFromErrorHandler,
  bindSendOrigin: bindSendOrigin,
  withSendOrigin: withSendOrigin,
  hotShotsError: hotShotsError,
  dnsQueueClosedError: dnsQueueClosedError,
  reportError: reportError,
  boundFlushCallback: boundFlushCallback,
  formatTags: formatTags,
  cloneTags: cloneTags,
  overrideTags: overrideTags,
  formatDate: formatDate,
  getDefaultRoute: getDefaultRoute,
  sanitizeTags: sanitizeTags,
  sanitizeTagValue: sanitizeTagValue,
  sanitizeMetricName: sanitizeMetricName,
  sanitizeFieldValue: sanitizeFieldValue,
  sanitizeNumericValue: sanitizeNumericValue,
  escapeNewlines: escapeNewlines,
  normalizePrefix: normalizePrefix,
  normalizeSuffix: normalizeSuffix,
  validateCardinality: validateCardinality,
  sanitizeExternalData: sanitizeExternalData,
  isFalseyEnvValue: isFalseyEnvValue,
  detectDatadogMode: detectDatadogMode,
  parseDogstatsdUrl: parseDogstatsdUrl,
  getDogstatsdEnvTransport: getDogstatsdEnvTransport,
  // Expose intToIP for testing purposes
  intToIP: intToIP
};
