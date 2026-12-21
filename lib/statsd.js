const process = require('process'),
  util = require('util'),
  helpers = require('./helpers'),
  applyStatsFns = require('./statsFunctions');

const constants = require('./constants');
const failLater = require('./deferredFailures').failLater;
const { trySetNewSocket, protocolErrorHandler, maybeAddProtocolErrorHandler, markReplacementTried } = require('./clientSocket');
const originDetection = require('./originDetection');
const debug = util.debuglog('hot-shots');
const Telemetry = require('./telemetry');
const Aggregator = require('./aggregator');

const {
  attachErrorListener, detachErrorListener, attachErrorListenerToCreatedSocket,
  hasErrorListenerOnSocket, isErrorHandlerOnSocket
} = require('./errorListener');

const callErrorHandler = helpers.callErrorHandler;
const reportError = helpers.reportError;
const boundFlushCallback = helpers.boundFlushCallback;
const PROTOCOL = constants.PROTOCOL;

/**
 * Wraps a send failure in the message shape every hot-shots send error has had,
 * carrying `code` and any `hotShotsCode` through. Callers have long been able to
 * match on the prefix, so every path that reports a failed send goes through
 * here.
 * @param err {Error} the underlying failure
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

const TCP_DEFAULT_GRACEFUL_RESTART_LIMIT = 1000;
const UDS_DEFAULT_GRACEFUL_RESTART_LIMIT = 1000;
const CACHE_DNS_TTL_DEFAULT = 60000;
const METRIC_TYPES = constants.METRIC_TYPES;
// DD_ENV_GLOBAL_TAGS_MAPPING is a mapping of each "DD_" prefixed environment variable to a specific tag name.
const DD_ENV_GLOBAL_TAGS_MAPPING = {
  DD_ENTITY_ID: 'dd.internal.entity_id', // Client-side entity ID injection for container tagging.
  DD_ENV: 'env', // The name of the env in which the service runs.
  DD_SERVICE: 'service', // The name of the running service.
  DD_VERSION: 'version', // The current version of the running service.
};

/**
 * The Client for StatsD.  The main entry-point for hot-shots.  Note adding new parameters
 * to the constructor is deprecated- please use the constructor as one options object.
 * @constructor
 */
const Client = function (host, port, prefix, suffix, globalize, cacheDns, mock,
    globalTags, maxBufferSize, bufferFlushInterval, telegraf, sampleRate, protocol) {
  let options = host || {};

  // Adding options below is DEPRECATED.  Use the options object instead.
  if (arguments.length > 1 || typeof(host) === 'string') {
    options = {
      host        : host,
      port        : port,
      prefix      : prefix,
      suffix      : suffix,
      globalize   : globalize,
      cacheDns    : cacheDns,
      mock        : mock === true,
      globalTags  : globalTags,
      maxBufferSize : maxBufferSize,
      bufferFlushInterval: bufferFlushInterval,
      telegraf    : telegraf,
      sampleRate  : sampleRate,
      protocol    : protocol
    };
  }

  // Transport configuration from DD_DOGSTATSD_URL / DD_DOGSTATSD_SOCKET. Explicit
  // transport options always win — env config applies only when none are given.
  // Skipped for telegraf: these are Datadog-agent env vars and must not silently
  // reroute a Telegraf client to the Datadog socket (mirrors detectDatadogMode,
  // which also excludes telegraf).
  if (!options.telegraf && !options.useDefaultRoute &&
      !options.protocol && !options.host && !options.port && !options.path && !options.stream) {
    const envTransport = helpers.getDogstatsdEnvTransport();
    if (envTransport) {
      options.protocol = envTransport.protocol;
      options.host = envTransport.host;
      options.port = envTransport.port;
      options.path = envTransport.path;
    }
  }

  // Warn on clearly-invalid options. Invalid values are then cleared to undefined so
  // the existing `|| <default>` chains downstream pick up the safe fallback
  if (options.port !== undefined && options.port !== null) {
    const p = options.port;
    if (typeof p !== 'number' || !Number.isInteger(p) || p < 1 || p > 65535) {
      console.error(`hot-shots: 'port' should be an integer in [1, 65535], got ${p} — using default`);
      options.port = undefined;
    }
  }
  if (options.sampleRate !== undefined && options.sampleRate !== null) {
    const s = options.sampleRate;
    // sampleRate <= 0 (dropping every metric — just don't call the method) and > 1
    // are nonsense. Warn and reset to default.
    if (typeof s !== 'number' || Number.isNaN(s) || s <= 0 || s > 1) {
      console.error(`hot-shots: 'sampleRate' should be a number in (0, 1], got ${s} — using default`);
      options.sampleRate = undefined;
    }
  }
  options.bufferFlushInterval = validateInterval(options.bufferFlushInterval, 'bufferFlushInterval');

  // hidden global_tags option for backwards compatibility
  options.globalTags = options.globalTags || options.global_tags;

  this.protocol = (options.protocol && options.protocol.toLowerCase());
  if (! this.protocol) {
    this.protocol = PROTOCOL.UDP;
  }
  this.cacheDns = options.cacheDns === true;
  this.cacheDnsTtl = options.cacheDnsTtl || CACHE_DNS_TTL_DEFAULT;
  this.host = options.host || (process.env.DD_AGENT_HOST  || undefined);
  this.port = options.port || parseInt(process.env.DD_DOGSTATSD_PORT, 10) || 8125;
  this.path = options.path;
  // Retry-only options for UDS
  this.udsRetryOptions = options.udsRetryOptions;
  // Ceiling on bytes waiting to flush in a tcp or stream socket before sends are
  // refused. See createWriteStallGate in transport.js for when it engages.
  this.maxPendingWriteBytes = options.maxPendingWriteBytes;
  this.stream = options.stream;
  this.prefix = helpers.normalizePrefix(options.prefix);
  this.suffix = helpers.normalizeSuffix(options.suffix);
  this.tagPrefix = options.tagPrefix || '#';
  this.tagSeparator = options.tagSeparator || ',';
  this.mock        = options.mock;
  this.globalTags  = typeof options.globalTags === 'object' ?
      helpers.formatTags(options.globalTags, options.telegraf) : [];
  setupDatadogGlobalTags(this, options);
  this.telegraf = options.telegraf || false;
  setupDatadogMode(this, options);
  if (options.maxBufferSize !== undefined) {
    this.maxBufferSize = options.maxBufferSize;
    // For UDS protocol, enforce 8k limit
    if (this.protocol === PROTOCOL.UDS && this.maxBufferSize > 8192) {
      console.warn(`hot-shots: maxBufferSize (${this.maxBufferSize}) exceeds the 8192 byte limit for UDS protocol. ` +
        'Setting maxBufferSize to 8192.');
      this.maxBufferSize = 8192;
    }
  } else if (this.protocol === PROTOCOL.UDS) {
    this.maxBufferSize = 8192; // 8KiB as recommended by Datadog for UDS
  } else {
    this.maxBufferSize = 0;
  }
  this.sampleRate = options.sampleRate || 1;
  this.bufferFlushInterval = options.bufferFlushInterval || 1000;
  // All children and parent share the same buffer, so its byte length lives on the
  // shared holder too: a per-client counter would let the buffer exceed maxBufferSize
  // hasMetricSentOutsideErrorHandler says whether any buffered metric was sent
  // outside an errorHandler call, so a flush of only such metrics is not passed
  // back to errorHandler (see flushQueue).
  this.bufferHolder = options.isChild ? options.bufferHolder :
    { buffer: '', length: 0, hasMetricSentOutsideErrorHandler: false };
  if (this.bufferHolder.length === undefined) {
    this.bufferHolder.length = Buffer.byteLength(this.bufferHolder.buffer);
  }
  this.errorHandler = options.errorHandler;
  // What actually gets attached to the socket's 'error' event, rather than the
  // user's function itself. EventEmitter has nowhere to report a listener that
  // throws, so an unwrapped handler ends the process. Built once per client and
  // reused, because every attach site has a matching removeListener that
  // depends on the identity. Always built, even with no errorHandler yet: a
  // caller can assign one after construction, and on() / removeListener()
  // throw when handed undefined.
  this.errorListener = (err) => {
    reportError(this, err, 'the socket error event', `hot-shots: socket error: ${err && err.message}`);
  };
  // The socket this client's errorListener is attached to, or null. Every
  // attach and detach goes through attachErrorListener / detachErrorListener,
  // so _close and the errorHandler setter read where the listener really is
  // rather than a flag copied at construction.
  this._errorListenerSocket = null;
  // Set while the listener is on a replacement socket from
  // protocolErrorHandler, where it stays even with no errorHandler. Clearing
  // the handler then leaves it in place rather than detaching it.
  this._errorListenerPinned = false;
  this.tcpGracefulErrorHandling = 'tcpGracefulErrorHandling' in options ? options.tcpGracefulErrorHandling : true;
  this.tcpGracefulRestartRateLimit = options.tcpGracefulRestartRateLimit || TCP_DEFAULT_GRACEFUL_RESTART_LIMIT; // only recreate once per second
  this.udsGracefulErrorHandling = 'udsGracefulErrorHandling' in options ? options.udsGracefulErrorHandling : true;
  this.udsGracefulRestartRateLimit = options.udsGracefulRestartRateLimit || UDS_DEFAULT_GRACEFUL_RESTART_LIMIT; // only recreate once per second
  this.isChild = options.isChild;
  // Whether this client created its current socket, and so owns its 'error'
  // listener. A root always does. A child starts on its parent's shared socket
  // and owns one only after trySetNewSocket builds it its own because its
  // parent has none, or protocolErrorHandler replaces that one.
  this._ownsSocket = false;
  // Whether the socket getter reads the parent's current socket. True for a
  // child until its socket is assigned. See the socket accessor.
  this._followsParentSocket = Boolean(options.isChild && this._parentClient);
  this.closingFlushInterval = options.closingFlushInterval || 50;
  // Don't set a default type here - let transport.js auto-detect based on host IP version
  this.udpSocketOptions = options.udpSocketOptions || {};

  setupDatadogTelemetry(this, options);
  setupAggregation(this, options);

  // If we're mocking the client, create a buffer to record the outgoing calls.
  if (this.mock) {
    this.mockBuffer = [];
  }

  // We only want a single flush event per parent and all its child clients
  if (!options.isChild && this.maxBufferSize > 0) {
    this.intervalHandle = setInterval(() => {
      try {
        this.onBufferFlushInterval();
      } catch (err) {
        reportError(this, err, 'buffer flush interval',
          `hot-shots: buffer flush interval threw: ${err && err.message}`);
      }
    }, this.bufferFlushInterval);
    // do not block node from shutting down
    this.intervalHandle.unref();
  }

  if (options.isChild) {
    if (options.dnsError) {
      this.dnsError = options.dnsError;
    }
    // No socket is stored for a child. The socket getter reads the parent's
    // until the child's socket is assigned, as when it builds one of its own.
  } else if (options.useDefaultRoute) {
    const defaultRoute = helpers.getDefaultRoute();
    if (defaultRoute) {
      console.log(`Got ${defaultRoute} for the system's default route`);
      this.host = defaultRoute;
    }
  }

  if (!this.socket) {
    trySetNewSocket(this);
  }

  attachErrorListenerToCreatedSocket(this);

  if (options.globalize) {
    global.statsd = this;
  }

  // Start telemetry if enabled (only for parent clients)
  startDatadogTelemetry(this);

  debug('hot-shots client initialized: protocol=%s, host=%s, port=%s, prefix=%s, maxBufferSize=%s, mock=%s',
    this.protocol, this.host, this.port, this.prefix, this.maxBufferSize, this.mock);

  // only for TCP/UDS (options.protocol tcp/uds)
  // enabled with the extra flag options.tcpGracefulErrorHandling/options.udsGracefulErrorHandling
  // will gracefully (attempt) to re-open the socket with a small delay
  // options.tcpGracefulRestartRateLimit/options.udsGracefulRestartRateLimit is the minimum time (ms) between creating sockets
  // skipped for a child on its parent's shared socket, which the parent re-creates
  if (this.socket) {
    // The lowercased protocol, which is what maybeAddProtocolErrorHandler
    // compares against. options.protocol keeps the caller's casing.
    maybeAddProtocolErrorHandler(this, this.protocol);
  }

  this.messagesInFlight = 0;
  // heldBack counts the queue-full refusals held back from the console since
  // the first of the current run was logged, or is null when no run is in
  // progress. Shared by a parent and its children, which send on the same
  // socket, so whichever of them closes reports the run.
  this._refusalRun = options.isChild ? options.refusalRun : { heldBack: null };
  // Drain signaling for graceful close: when messagesInFlight transitions 0 -> 1,
  // we lazily allocate a Promise; the 1 -> 0 transition resolves it.
  this.drainResolve = null;
  this.drainPromise = null;
  this.CHECKS = {
    OK: 0,
    WARNING: 1,
    CRITICAL: 2,
    UNKNOWN: 3,
  };
};

applyStatsFns(Client);

/**
 * errorHandler is an accessor so that assigning it after construction behaves
 * like passing it to the constructor: the socket's 'error' listener is attached
 * when a handler is first set and detached when it is cleared. Without this, a
 * late handler never saw socket 'error' events. A child without a handler of
 * its own reads its parent's, so a handler assigned to or cleared from the
 * parent later is followed rather than copied once at creation.
 */
Object.defineProperty(Client.prototype, 'errorHandler', {
  configurable: true,
  enumerable: true,
  /**
   * @returns {Function|undefined} the current errorHandler
   */
  get() {
    if (this._errorHandler === undefined && this._parentClient) {
      return this._parentClient.errorHandler;
    }
    return this._errorHandler;
  },
  /**
   * @param {Function|undefined} handler - the new errorHandler
   * @returns {void}
   */
  set(handler) {
    const hadHandler = Boolean(this._errorHandler);
    // null clears like undefined, so a child cleared either way falls back to
    // its parent's handler.
    this._errorHandler = handler || undefined;
    if (hadHandler === Boolean(handler)) {
      return;
    }
    if (!handler) {
      // Wherever this client attached, including a socket a child built for
      // itself. A replacement socket from protocolErrorHandler, or a child's
      // own socket, keeps it: the listener is the only one on that socket that
      // reports anything, and it falls back to console.error.
      if (!this._errorListenerPinned) {
        detachErrorListener(this);
      }
    } else if (this._ownsSocket) {
      // Children never attach to the shared socket, only to one they created.
      // _ownsSocket is still unset during construction, which attaches once
      // the socket exists.
      attachErrorListener(this);
    }
  }
});

/**
 * socket is an accessor so that a child still on its parent's shared socket
 * follows the parent's current socket. When the parent replaces that socket
 * after a connection error, it closes the old one, and a child that kept its
 * own reference would send on the closed socket from then on. A child stops
 * following once its socket is assigned, which is how it gets one of its own.
 * A root reads the one it holds.
 */
Object.defineProperty(Client.prototype, 'socket', {
  configurable: true,
  enumerable: true,
  /**
   * @returns {Object|null|undefined} the transport this client sends on
   */
  get() {
    if (this._followsParentSocket) {
      return this._parentClient.socket;
    }
    return this._socket;
  },
  /**
   * @param {Object|null} socket - the transport this client now holds
   * @returns {void}
   */
  set(socket) {
    this._followsParentSocket = false;
    this._socket = socket;
  }
});

/**
 * Builds the DogStatsD extension fields (container id, external data, cardinality)
 * to append to a metric/event/check when datadog mode is active. Returns an array
 * of field strings WITHOUT leading pipes (e.g. ['c:abc', 'e:xyz', 'card:low']).
 * @param {String=} cardinality Per-call cardinality override. Optional.
 * @returns {String[]} The extension fields, possibly empty.
 */
Client.prototype.getDatadogExtensionFields = function (cardinality) {
  const fields = [];
  if (!this.datadog) {
    return fields;
  }
  if (this.containerID) {
    fields.push(`c:${this.containerID}`);
  }
  if (this.externalData) {
    fields.push(`e:${this.externalData}`);
  }
  const card = helpers.validateCardinality(cardinality) || this.cardinality;
  if (card) {
    fields.push(`card:${card}`);
  }
  return fields;
};

/**
 * Checks if stats is an array and sends all stats calling back once all have sent
 * @param stat {String|Array} The stat(s) to send
 * @param value The value to send
 * @param type The type of the metric
 * @param sampleRate {Number|Object=} The Number of times to sample (0 to 1), or an options object. Optional.
 *   @option sampleRate {Number=} The Number of times to sample (0 to 1). Optional.
 *   @option tags {Array=} The Array of tags to add to metrics. Optional.
 *   @option timestamp {Date|Number=} Timestamp to send with the metric (DogStatsD only). Optional.
 *   @option cardinality {String=} Tag cardinality for this metric (DogStatsD datadog mode only). Optional.
 * @param tags {Array=} The Array of tags to add to metrics. Optional.
 * @param callback {Function=} Callback when message is done being delivered. Optional.
 */
Client.prototype.sendAll = function (stat, value, type, sampleRate, tags, callback) {
  let completed = 0;
  let calledback = false;
  let sentBytes = 0;
  let timestamp;
  let cardinality;
  const self = this;
  // An array send gives each message onSend as its callback, so sendMessage
  // cannot tell whether the caller gave one. Checked here instead.
  const sentFromErrorHandler = helpers.isSendFromErrorHandler();

  // Handle options object: sendAll(stat, value, type, { sampleRate, tags, timestamp }, callback)
  // Check for known option keys to distinguish from a tags object
  if (sampleRate && typeof sampleRate === 'object' && !Array.isArray(sampleRate) &&
      ('sampleRate' in sampleRate || 'tags' in sampleRate || 'timestamp' in sampleRate ||
        'cardinality' in sampleRate)) {
    callback = tags;
    timestamp = sampleRate.timestamp;
    cardinality = sampleRate.cardinality;
    tags = sampleRate.tags;
    sampleRate = sampleRate.sampleRate;
  }

  if (sampleRate && typeof sampleRate !== 'number') {
    // Only shift parameters if tags wasn't provided as a separate argument.
    // If tags is present and is an object (array or object), keep it as tags.
    // This fixes the case where an empty object {} is passed for sampleRate.
    if (tags !== undefined && tags !== null && typeof tags === 'object') {
      // sampleRate is invalid (not a number), but tags looks valid - don't shift
      debug('hot-shots sendAll: sampleRate is not a number but tags parameter present, ignoring invalid sampleRate');
      sampleRate = undefined;
    } else {
      callback = tags;
      tags = sampleRate;
      sampleRate = undefined;
    }
  }

  if (tags && typeof tags !== 'object') {
    callback = tags;
    tags = undefined;
  }

  /**
   * Gets called once for each callback, when all callbacks return we will
   * call back from the function
   * @private
   */
  function onSend(error, bytes) {
    completed += 1;
    if (calledback) {
      return;
    }

    if (error) {
      if (typeof callback === 'function') {
        calledback = true;
        callback(error);
      } else if (self.errorHandler) {
        calledback = true;
        if (sentFromErrorHandler) {
          logErrorHandlerSendFailure(error);
        } else {
          callErrorHandler(self, error, 'a multi-message send failure');
        }
      }
      return;
    }

    if (bytes) {
      sentBytes += bytes;
    }

    if (completed === stat.length && typeof callback === 'function') {
      callback(null, sentBytes);
    }
  }

  if (Array.isArray(stat)) {
    stat.forEach(item => {
      self.sendStat(item, value, type, sampleRate, tags, timestamp, cardinality, onSend);
    });
  } else {
    this.sendStat(stat, value, type, sampleRate, tags, timestamp, cardinality, callback);
  }
};

/**
 * Sends a stat across the wire
 * @param stat {String|Array} The stat(s) to send
 * @param value The value to send
 * @param type {String} The type of message to send to statsd
 * @param sampleRate {Number} The Number of times to sample (0 to 1)
 * @param tags {Array} The Array of tags to add to metrics
 * @param timestamp {Date|Number} The timestamp to send with the metric (DogStatsD only). Optional.
 * @param cardinality {String=} The cardinality to send with the metric (DogStatsD only). Optional.
 * @param callback {Function=} Callback when message is done being delivered. Optional.
 */
Client.prototype.sendStat = function (stat, value, type, sampleRate, tags, timestamp, cardinality, callback) {
  // Track metric in telemetry (even if sampled out, matching official Datadog behavior)
  if (this.telemetry) {
    this.telemetry.recordMetric(type);
  }

  // Sanitize metric name to prevent protocol-breaking characters
  const sanitizedStat = helpers.sanitizeMetricName(stat);
  // Sanitize the value as well, before aggregation sees it: a string value (sets
  // accept any string) could otherwise end the line and inject other metrics.
  // Set values keep colons, since IPv6 addresses contain them. Other values lose
  // them, since the Datadog Agent reads a : there as a separator between values.
  // Numbers are the common case and need nothing.
  if (typeof value !== 'number') {
    value = type === METRIC_TYPES.SET ?
      helpers.sanitizeFieldValue(value) :
      helpers.sanitizeNumericValue(value);
  }
  // The per-call sample rate, captured before applying the client default below.
  // Aggregation keys off this, not the default: a client constructed with a
  // default sampleRate < 1 must not silently disable aggregation entirely — only
  // an explicit per-call sample rate bypasses aggregation (as documented).
  const callSampleRate = sampleRate;
  sampleRate = sampleRate || this.sampleRate;

  // Client-side aggregation: counts, gauges and sets with no timestamp and no
  // per-call sampling are combined per context and sent on the aggregation flush
  // interval. Delta gauges (string values like '+5'), non-numeric counts and NaN
  // values pass through unaggregated (NaN would otherwise poison the whole
  // window's sum). Records after close() are not aggregated either — the closed
  // aggregator never flushes again — so they fall through to surface the normal
  // closed-socket error instead of reporting a silent success. The callback fires
  // synchronously as a "queued" signal, like buffered mode.
  if (this.aggregator && !this.aggregator.closed &&
      (type === METRIC_TYPES.COUNT || type === METRIC_TYPES.GAUGE || type === METRIC_TYPES.SET) &&
      timestamp === undefined &&
      (!callSampleRate || callSampleRate >= 1) &&
      (type === METRIC_TYPES.SET || (typeof value === 'number' && !Number.isNaN(value)))) {
    debug('hot-shots sendStat: aggregating - stat=%s, type=%s', stat, type);
    if (this.aggregator.record(this, this.prefix + sanitizedStat + this.suffix, value, type, tags, cardinality)) {
      return callback ? callback() : undefined;
    }
    // Context cap reached for a new context: fall through to the direct-send path below.
  }

  let message = `${this.prefix + sanitizedStat + this.suffix}:${value}|${type}`;
  if (sampleRate && sampleRate < 1) {
    if (Math.random() < sampleRate) {
      message += `|@${sampleRate}`;
      debug('hot-shots sendStat: sampled in - stat=%s, type=%s, sampleRate=%s', stat, type, sampleRate);
    } else {
      // don't want to send if we don't meet the sample ratio
      debug('hot-shots sendStat: sampled out - stat=%s, type=%s, sampleRate=%s', stat, type, sampleRate);
      return callback ? callback() : undefined;
    }
  }
  // Timestamp support for DogStatsD (not supported by Telegraf)
  if (timestamp !== undefined) {
    if (this.telegraf) {
      debug('hot-shots sendStat: timestamp provided but not supported for Telegraf, ignoring');
    } else {
      const ts = helpers.formatDate(timestamp);
      if (ts) {
        message += `|T${ts}`;
      }
    }
  }
  // A gauge that bypasses aggregation (delta, NaN, timestamped, or per-call
  // sampled) must not reach the wire before an earlier same-context aggregated
  // gauge still pending in the aggregator — the server would apply them out of
  // order and settle on the stale aggregated value. Flush the pending one first,
  // but only now that this gauge will actually be sent: a sampled-out gauge is
  // dropped above and must not force the pending aggregate onto the wire.
  if (type === METRIC_TYPES.GAUGE && this.aggregator && !this.aggregator.closed) {
    this.aggregator.flushContext(this, this.prefix + sanitizedStat + this.suffix, METRIC_TYPES.GAUGE, tags, cardinality);
  }

  debug('hot-shots sendStat: sending message=%s, tags=%j', message, tags);
  this.send(message, tags, cardinality, callback);
};

/**
 * Send a stat or event across the wire
 * @param message {String} The constructed message without tags
 * @param tags {Array} The tags to include (along with global tags). Optional.
 * @param cardinality {String=} The cardinality to send with the metric (DogStatsD only). Optional.
 * @param callback {Function=} Callback when message is done being delivered (only if maxBufferSize == 0). Optional.
 */
Client.prototype.send = function (message, tags, cardinality, callback) {
  // Backward-compat: support the older send(message, tags, callback) call shape.
  if (typeof cardinality === 'function' && callback === undefined) {
    callback = cardinality;
    cardinality = undefined;
  }
  // mergedTags must stay read-only after assignment. When tags are empty we alias
  // this.globalTags directly (skipping overrideTags' fresh-copy allocation); any
  // mutation here would corrupt the shared globalTags array.
  let mergedTags = this.globalTags;
  if (tags && typeof tags === 'object' &&
      (Array.isArray(tags) ? tags.length > 0 : Object.keys(tags).length > 0)) {
    mergedTags = helpers.overrideTags(mergedTags, tags, this.telegraf);
  }
  if (mergedTags.length > 0) {
    if (this.telegraf) {
      message = message.split(':');
      const tagStr = mergedTags.map(tag => {
        const idx = tag.indexOf(':');
        if (idx < 1) {
          return tag;
        }
        return tag.substring(0, idx) + '=' + tag.substring(idx + 1);
      }).join(',');
      message = `${message[0]},${tagStr}:${message.slice(1).join(':')}`;
    } else {
      message += `|${this.tagPrefix}${mergedTags.join(this.tagSeparator)}`;
    }
  }

  // DogStatsD extension fields (container id / external data / cardinality),
  // appended after tags. Only present in datadog mode.
  const extensionFields = this.getDatadogExtensionFields(cardinality);
  if (extensionFields.length > 0) {
    message += `|${extensionFields.join('|')}`;
  }

  this._send(message, callback);
};

/**
 * Send a stat or event across the wire
 * @param message {String} The constructed message without tags
 * @param callback {Function=} Callback when message is done being delivered (only if maxBufferSize == 0). Optional.
 */
Client.prototype._send = function (message, callback) {
  // we may have a cached error rather than a cached lookup, so
  // throw it on
  if (this.dnsError) {
    debug('hot-shots send: DNS error - %s', this.dnsError);
    // Wrapped and marked like a failed cacheDns lookup, which is what a cached
    // DNS error stands for. The resolver's own code stays on `code`.
    const error = formatSendError(this.dnsError);
    if (!error.hotShotsCode) {
      error.hotShotsCode = constants.DNS_LOOKUP_FAILED_CODE;
    }
    if (failSendLater(this, callback, error, 'a cached DNS error')) {
      return;
    }
    throw error;
  }

  // Only send this stat if we're not a mock Client.
  if (!this.mock) {
    if (this.maxBufferSize === 0) {
      debug('hot-shots sending immediately (no buffering) - message=%s', message);
      this.sendMessage(message, callback);
    } else {
      debug('hot-shots _send: enqueueing for buffer - message=%s', message);
      this.enqueue(message, callback);
    }
  } else {
    debug('hot-shots send: mock mode - buffering message=%s', message);
    this.mockBuffer.push(message);
    if (typeof callback === 'function') {
      callback(null, 0);
    }
  }
};

/**
 * Add the message to the buffer and flush the buffer if needed.
 *
 * @param message {String} The constructed message without tags
 * @param callback {Function=} Invoked synchronously with no arguments once the
 *   message is queued. This is a "queued" signal, not a "delivered" signal — it
 *   does not report errors from any prior buffer's overflow-triggered flush, which
 *   are surfaced via errorHandler / the socket error path like any other buffered
 *   send failure. Optional.
 */
Client.prototype.enqueue = function (message, callback) {
  const messageToAdd = (this.bufferHolder.buffer === '' ? '' : '\n') + message;
  const messageBytes = Buffer.byteLength(messageToAdd);
  const sentOutsideErrorHandler = !helpers.isSendFromErrorHandler();

  if (this.bufferHolder.length + messageBytes > this.maxBufferSize) {
    debug('hot-shots enqueue: buffer full (%d + %d > %d), flushing',
      this.bufferHolder.length, messageBytes, this.maxBufferSize);
    // Flush the *prior* buffer with no callback — the callback belongs to the new
    // message we are about to enqueue, not to the bytes already buffered.
    this.flushQueue();

    // Do not re-use messageToAdd, it ends with '\n' which we don't want.
    this.bufferHolder.buffer = message;
    this.bufferHolder.length = Buffer.byteLength(this.bufferHolder.buffer);
    this.bufferHolder.hasMetricSentOutsideErrorHandler = sentOutsideErrorHandler;
    if (callback) {
      callback();
    }
  }
  else {
    this.bufferHolder.buffer += messageToAdd;
    this.bufferHolder.length = Buffer.byteLength(this.bufferHolder.buffer);
    if (sentOutsideErrorHandler) {
      this.bufferHolder.hasMetricSentOutsideErrorHandler = true;
    }
    debug('hot-shots enqueue: added to buffer, new size=%d', this.bufferHolder.length);
    if (callback) {
      callback();
    }
  }
};

/**
 * Flush the buffer, sending on the messages. Whether it is sent as a send from
 * inside errorHandler depends on the metrics it holds, not on where the flush
 * runs: a flush on the interval sends metrics an errorHandler sent earlier, and
 * one an errorHandler overflows sends metrics sent outside it.
 * @param callback {Function=} Called once the send is done. It runs with the
 *   flush's origin when it fires on this stack, so a callback that continues
 *   the caller's code is bound with helpers.bindSendOrigin, as flush() and
 *   close() bind theirs.
 */
Client.prototype.flushQueue = function (callback) {
  if (this.bufferHolder.length > 0) {
    debug('hot-shots flushQueue: flushing %d bytes', this.bufferHolder.length);
  }
  const message = this.bufferHolder.buffer;
  const fromErrorHandler = !this.bufferHolder.hasMetricSentOutsideErrorHandler;
  // Emptied before sending, since the callback can run on this stack and
  // buffer a metric that must not be cleared with the payload sent here.
  this.bufferHolder.buffer = '';
  this.bufferHolder.length = 0;
  this.bufferHolder.hasMetricSentOutsideErrorHandler = false;
  helpers.withSendOrigin(fromErrorHandler, () => this.sendMessage(message, callback));
};

/**
 * Send on the message through the socket
 *
 * @param message {String} The constructed message without tags
 * @param callback {Function=} Callback when message is done being delivered. Optional.
 * @param isTelemetry {Boolean=} Whether this is a telemetry message (to avoid tracking telemetry). Optional.
 */
Client.prototype.sendMessage = function (message, callback, isTelemetry) {
  // don't waste the time if we aren't sending anything
  if (message === '' || this.mock) {
    if (callback) {
      callback();
    }
    return;
  }

  const messageBytes = Buffer.byteLength(message);
  debug('hot-shots sendMessage: message size in bytes is %d', messageBytes);

  const socketWasMissing = !this.socket;
  if (socketWasMissing && (this.protocol === PROTOCOL.TCP || this.protocol === PROTOCOL.UDS)) {
    debug('hot-shots sendMessage: socket missing, attempting to recreate for protocol=%s', this.protocol);
    trySetNewSocket(this);
    if (this.socket) {
      // On success, add custom TCP/UDS error handling.
      maybeAddProtocolErrorHandler(this, this.protocol, Date.now());
      // Also attach the errorHandler listener, which the constructor or the
      // errorHandler setter could not do while there was no socket.
      attachErrorListenerToCreatedSocket(this);
      debug('hot-shots sendMessage: socket recreated successfully');
    }
  }

  if (socketWasMissing) {
    const socketError = helpers.hotShotsError('Socket not created properly. Check previous errors for details.',
      constants.SOCKET_NOT_CREATED_CODE);
    // Raised before the transport is reached, so wrapped here as handleCallback
    // wraps every send error that comes back from it.
    const error = formatSendError(socketError);
    debug('hot-shots sendMessage: socket creation failed - %s', error.message);
    // Track bytes dropped due to socket error (only for non-telemetry messages)
    if (this.telemetry && !isTelemetry) {
      this.telemetry.recordBytesDroppedWriter(messageBytes);
    }
    // Deferred: for tcp/uds a resend on this stack frame would also try to
    // rebuild the socket on every level of the recursion.
    if (!failSendLater(this, callback, error, 'a failed socket creation')) {
      console.error(String(error));
    }
    return;
  }

  // close() latches the transport's cacheDns queue shut (see
  // cancelDnsPendingSends). Check that latch BEFORE incrementing
  // messagesInFlight below. Incrementing here and letting the transport reject
  // the send would leave the counter non-zero the instant close()'s finish()
  // reads it, such as for a metric an errorHandler sends for a cancelled send,
  // tripping the force-close warning. This applies to a warm cached address too.
  // IP literals and non-cacheDns transports are untouched.
  if (this.socket && typeof this.socket.isDnsSendBlocked === 'function' && this.socket.isDnsSendBlocked()) {
    // Wrapped exactly as handleCallback wraps every other send error. This
    // rejection is raised before the transport is reached, so without this it
    // would not carry the prefix callers have always been able to match on.
    const error = formatSendError(helpers.dnsQueueClosedError(this.host));
    debug('hot-shots sendMessage: rejecting send, this client\'s DNS-cached queue was closed');
    // Counted as a queue drop, not a writer error. The cacheDns queue refused
    // this send, exactly as it does on overflow. Nothing was handed to the
    // transport, so no write was attempted or failed.
    if (this.telemetry && !isTelemetry) {
      this.telemetry.recordBytesDroppedQueue(messageBytes);
    }
    if (!failSendLater(this, callback, error, 'a send refused after close')) {
      console.error(String(error));
      // Emit on the socket for backwards compatibility, matching
      // handleCallback's fallback below, so a `client.socket.on('error', ...)`
      // listener still sees a post-close send failure. Deferred for the same
      // reentrancy reason as the branches above.
      if (this.socket) {
        setImmediate(() => this.socket.emit('error', error));
      }
    }
    return;
  }

  // Set once handleCallback has run, for the catch below.
  let callbackRan = false;
  // The socket this send goes to. replaceSocketNow can replace this.socket
  // before handleCallback runs, and a failure with no callback or errorHandler
  // is emitted on the socket that made the send, where its listeners are.
  const sendSocket = this.socket;
  // Set once replaceSocketNow has run for this send, so handleCallback does not
  // try the same replacement again.
  let replacementTried = false;
  // A send made inside an errorHandler call, or a flush of only metrics sent
  // from one. With no callback, its failure is logged rather than passed back to
  // an errorHandler that would send again.
  const sentFromErrorHandler = helpers.isSendFromErrorHandler();
  /**
   * Given by the tcp and uds transports a send failure they know of before
   * send() returns, ahead of the deferred callback. Replacing the socket here
   * rather than in handleCallback keeps the sends issued before that callback
   * runs, such as the rest of a synchronous burst, off the failed socket.
   * @param {Error} err - the send failure
   * @returns {void}
   */
  const replaceSocketNow = err => {
    if (this.protocol !== PROTOCOL.TCP && this.protocol !== PROTOCOL.UDS) {
      return;
    }
    replacementTried = true;
    // Contained: this runs inside the transport's send(), and a throw would
    // reach the catch below, which would call handleCallback a second time.
    try {
      protocolErrorHandler(this, this.protocol, err);
    } catch (replaceErr) {
      reportError(this, replaceErr, 'a socket replacement after a failed send',
        `hot-shots: replacing the socket after a failed send threw: ${replaceErr && replaceErr.message}`);
    }
  };
  const handleCallback = (err, bytes) => {
    callbackRan = true;
    // Clamp at zero. close()'s finish() force-zeroes messagesInFlight once it
    // stops waiting on drain, but a send it gave up on can still call back
    // afterwards, such as a write that completes late or a failure failLater
    // already scheduled. Without the clamp those late decrements would drive the
    // counter negative. The `=== 0` check just below would then never re-arm
    // drainPromise for a later close() on this client.
    if (this.messagesInFlight > 0) {
      this.messagesInFlight--;
    }
    if (this.messagesInFlight === 0 && this.drainResolve) {
      const resolve = this.drainResolve;
      this.drainResolve = null;
      this.drainPromise = null;
      resolve();
    }
    const errFormatted = err ? formatSendError(err) : null;
    if (errFormatted) {
      debug('hot-shots sendMessage: error sending - %s (code: %s)', err.message, err.code);
      // Track bytes dropped (only for non-telemetry messages). The split is by
      // cause. A client-side capacity or lifecycle refusal, such as the cacheDns
      // queue overflowing or a closed client, counts as a queue drop. Anything
      // that actually failed to resolve or write counts as a writer error.
      if (this.telemetry && !isTelemetry) {
        if (constants.REFUSED_CODES.includes(err.hotShotsCode)) {
          this.telemetry.recordBytesDroppedQueue(messageBytes);
        } else {
          this.telemetry.recordBytesDroppedWriter(messageBytes);
        }
      }
      // handle TCP/UDS error that requires socket replacement when we are not
      // emitting the `error` event on `this.socket`, and the transport did not
      // already report it to replaceSocketNow
      if ((this.protocol === PROTOCOL.TCP || this.protocol === PROTOCOL.UDS) &&
        (callback || this.errorHandler || sentFromErrorHandler) && !replacementTried) {
        protocolErrorHandler(this, this.protocol, err);
      }
    } else {
      debug('hot-shots sendMessage: successfully sent %d bytes', messageBytes);
      // Track bytes sent successfully (only for non-telemetry messages)
      if (this.telemetry && !isTelemetry) {
        this.telemetry.recordBytesSent(messageBytes);
      }
      // A send got through, so a run of queue-full refusals is over.
      endHeldBackRefusals(this);
    }
    if (callback) {
      callback(errFormatted, bytes);
    } else if (errFormatted) {
      const queueFull = constants.QUEUE_FULL_CODES.includes(err.hotShotsCode);
      if (this.errorHandler && !sentFromErrorHandler) {
        // Contained: this runs inside the transport's I/O completion callback,
        // so a throw here escapes as an uncaught exception rather than reaching
        // any caller that could handle it.
        callErrorHandler(this, errFormatted, 'a send failure');
      } else if (queueFull && this._refusalRun.heldBack !== null) {
        // A stalled peer refuses every metric sent. The first of the run was
        // already logged, so count the rest rather than writing a line each.
        this._refusalRun.heldBack++;
      } else {
        if (queueFull) {
          this._refusalRun.heldBack = 0;
        }
        if (sentFromErrorHandler) {
          // Not emitted on the socket either, where the errorListener would
          // pass it to errorHandler.
          logErrorHandlerSendFailure(errFormatted);
          return;
        }
        // A replacement socket carries its owner's errorListener even with no
        // errorHandler, and that listener logs the emit below itself.
        if (!hasErrorListenerOnSocket(this, sendSocket)) {
          console.error(String(errFormatted));
        }
        // replaceSocketNow already tried this failure's socket replacement, so
        // the socket's own 'error' listener must not try it again.
        if (replacementTried) {
          markReplacementTried(errFormatted);
        }
        // emit error ourselves on the socket for backwards compatibility
        sendSocket.emit('error', errFormatted);
      }
    }
  };

  try {
    if (this.messagesInFlight === 0) {
      this.drainPromise = new Promise(resolve => { this.drainResolve = resolve; });
    }
    this.messagesInFlight++;
    debug('hot-shots sendMessage: sending %d bytes via %s transport (messagesInFlight=%d)',
      messageBytes, this.protocol, this.messagesInFlight);
    sendSocket.send(Buffer.from(message), handleCallback, replaceSocketNow);
  } catch (err) {
    // Backstop for a transport that throws synchronously without catching it
    // itself. Deferred to hold the same rule the transports do. A send failure
    // never calls back on the same stack frame as the send, so a resending
    // callback cannot recurse without bound. failLater also contains a
    // callback that throws.
    debug('hot-shots sendMessage: exception during send - %s', err.message);
    // A transport that calls back inside send() and then throws has already
    // run handleCallback, and the throw came from the caller's own callback.
    // Running handleCallback again would call that callback a second time
    // and count the send twice, so the throw goes back to the caller.
    if (callbackRan) {
      throw err;
    }
    failLater(handleCallback, () => err);
  }
};

/**
 * Called every bufferFlushInterval to flush any buffer that is around
 */
Client.prototype.onBufferFlushInterval = function () {
  this.flushQueue();
};

/**
 * Flushes any buffered metrics to the transport immediately, without waiting for
 * the buffer flush interval. With client-side aggregation enabled, pending
 * aggregated metrics are flushed first. Useful for serverless and other
 * short-lived environments.
 * @param callback {Function=} Called when the buffered payload has been handed
 *   to the transport. Optional.
 */
Client.prototype.flush = function (callback) {
  safeAggregatorFlush(this, 'flush aggregation flush');
  if (!callback) {
    this.flushQueue();
    return;
  }
  // Bounds the whole wait below, the send and the drain of in-flight sends
  // alike, the same way close() bounds its final flush. The callback continues
  // the caller's code, so it runs with the caller's origin however it is
  // reached: on this stack, after the drain, or at the timeout.
  callback = boundFlushCallback(this, helpers.bindSendOrigin(callback), 'the flush');
  this.flushQueue(err => {
    if (err) {
      return callback(err);
    }
    // The aggregator may have routed metrics through this and/or child clients —
    // including from an earlier interval-driven flush whose send is still in
    // flight. In unbuffered mode (maxBufferSize === 0) those sends are
    // asynchronous, as is any earlier unbuffered send, so wait for every client
    // with an in-flight aggregator-routed send (plus this one) to drain before
    // signaling completion. This keeps the documented serverless "flush then exit"
    // use case correct rather than firing the callback early.
    const drainClients = collectDrainClients(this);
    const pending = [];
    drainClients.forEach(client => {
      if (client.drainPromise) {
        pending.push(client.drainPromise);
      }
    });
    if (pending.length === 0) {
      return callback();
    }
    Promise.all(pending).then(() => callback(), () => callback());
  });
};

/**
 * Close the underlying socket and stop listening for data on it.
 */
Client.prototype.close = function (callback) {
  // The callback continues the caller's code, so it runs with the caller's
  // origin from every path below, the final flush failing included.
  if (callback) {
    callback = helpers.bindSendOrigin(callback);
  }
  // stop trying to flush the queue on an interval
  if (this.intervalHandle) {
    clearInterval(this.intervalHandle);
  }

  // stop the aggregation flush interval (parent only) and flush any aggregated
  // metrics into the send path before the final buffer flush below. Children
  // share the parent's aggregator, so a child closing directly still flushes its
  // recorded metrics rather than dropping them.
  if (this.aggregationIntervalHandle) {
    clearInterval(this.aggregationIntervalHandle);
  }
  // Aggregated contexts are sent through their recording client (which may be a
  // child); the aggregator records each client whose send is still in flight in
  // activeClients, which we drain below before closing the shared socket —
  // otherwise child-recorded metrics could be dropped.
  if (this.aggregator) {
    safeAggregatorFlush(this, 'close aggregation flush');
    // Mark closed so post-close records (through this client or any child sharing
    // the aggregator) are not silently aggregated into a window that will never
    // flush — they fall through to the normal send path and surface an error.
    this.aggregator.closed = true;
  }

  // Stop telemetry and flush one last time. Guard the final flush so a synchronous
  // failure during shutdown can't abort close() and skip the caller's callback.
  if (this.includeDatadogTelemetry && this.telemetry) {
    this.telemetry.stop();
    try {
      this.telemetry.flush();
    } catch (err) {
      reportError(this, err, 'final telemetry flush',
        `hot-shots: final telemetry flush threw: ${err && err.message}`);
    }
  }

  /**
   * Runs the rest of close() once the final flush has settled. That is either
   * the flush calling back, or boundFlushCallback no longer waiting on it.
   * @param {Error|null} err - the flush error, if any
   * @returns {void}
   */
  const onFlushSettled = (err) => {
    // A flush the client refused outright, or one close() stopped waiting on,
    // must not abort the close. The socket still needs closing, and the caller's
    // callback still needs to fire. On a repeat close, finish() also still needs
    // to clear a stale messagesInFlight/drainPromise. Report and continue. Any
    // other flush error keeps the existing early-return.
    if (err && constants.CLOSE_CONTINUE_CODES.includes(err.hotShotsCode)) {
      reportError(this, err, 'a refused final flush',
        `hot-shots: final flush dropped while closing: ${err && err.message}`);
    }
    else if (err) {
      if (callback) {
        return callback(err);
      }
      return reportError(this, err, 'final buffer flush');
    }

    // Wait for in-flight messages to drain. Match the existing polling implementation's
    // budget exactly: it increments intervalAttempts before checking `> 10`, so the
    // force-close fires on the 11th tick — i.e. closingFlushInterval * 11 ms after close().
    // Using * 10 would shorten the grace period by one tick and could force-close a
    // message that would have drained under the prior implementation.
    const drainTimeoutMs = this.closingFlushInterval * 11;
    const closeStart = Date.now();

    // Drain this client plus any other client with an in-flight aggregator-routed
    // send (child clients track their own messagesInFlight) — including from an
    // interval-driven flush that ran before close(). Closing the shared socket
    // before these drain would drop their in-flight aggregated metrics.
    const drainClients = collectDrainClients(this);
    const totalInFlight = () => drainClients.reduce((sum, client) => sum + client.messagesInFlight, 0);

    const finish = () => {
      // Fail sends still queued behind an in-flight DNS lookup so their callbacks
      // decrement messagesInFlight before we read it below. Draining them later,
      // in transport.close(), would fire those callbacks after the counter was
      // forced to 0, leaving it negative. Doing it here rather than before the
      // drain wait preserves every send whose lookup resolves within the budget.
      drainClients.forEach(client => cancelDnsPendingSends(client));
      // A run of queue-full refusals that no send ended reports its count now.
      endHeldBackRefusals(this);

      if (totalInFlight() > 0) {
        // Match the prior force-close behavior: zero out and proceed. Resolve any
        // pending drain promise rather than just nulling it — a concurrent
        // flush(callback) may be awaiting it, and dropping the resolver would hang
        // that callback forever (the later transport callback can't resolve it
        // either once messagesInFlight has been forced to 0).
        console.error('hot-shots could not clear out messages in flight but closing anyways');
        drainClients.forEach(client => {
          client.messagesInFlight = 0;
          const resolve = client.drainResolve;
          client.drainResolve = null;
          client.drainPromise = null;
          if (resolve) {
            resolve();
          }
        });
      }
      // Use setImmediate to ensure _close is never called synchronously from within
      // a native socket send callback (e.g. unix-dgram crashes if close() is called
      // from inside a send completion callback on the same tick).
      setImmediate(() => { this._close(callback); });
    };

    // Wait for drain with re-check after each cycle. If a send completes and its
    // user callback synchronously issues a new send, messagesInFlight goes 0→1 again
    // and a fresh drainPromise is allocated. Without the re-check loop we'd snapshot
    // the original drain promise, see it resolve, then force-close the new in-flight
    // message. This matches the prior polling implementation's "wait until messagesInFlight
    // actually stays at zero" semantics, capped by the same overall timeout budget.
    const waitForDrain = () => {
      const remaining = drainTimeoutMs - (Date.now() - closeStart);
      if (remaining <= 0) {
        finish();
        return;
      }

      if (totalInFlight() === 0) {
        // Provisional drain. Reaching zero synchronously is not enough — a user callback
        // might have queued a follow-up send via process.nextTick / Promise.then /
        // setImmediate / setTimeout that has not run yet. Wait one closingFlushInterval
        // tick to match the prior polling implementation's tolerance for delayed
        // follow-ups (which observed the counter every closingFlushInterval ms). Using
        // a real setTimeout — not setImmediate — covers the timer phase too. Cap the
        // wait at the remaining budget so we never exceed the overall close timeout.
        // If a queued send fires during this window, messagesInFlight will be > 0 and
        // we loop.
        const provisionalWait = Math.min(this.closingFlushInterval, remaining);
        setTimeout(() => {
          if (totalInFlight() === 0) {
            finish();
          } else {
            waitForDrain();
          }
        }, provisionalWait);
        return;
      }

      // Note: deliberately do NOT unref the timer. close() may be the last referenced
      // work in the process (UDP/TCP transports unref their own sockets), and an unref'd
      // timer would let Node exit before the timeout fires — the force-close path and
      // the caller's close callback would never run.
      let timer = null;
      const timeoutPromise = new Promise(resolve => {
        timer = setTimeout(resolve, remaining);
      });

      // Defensive: if no client has a drainPromise while messages are in flight
      // (possible if a caller mutates messagesInFlight directly without going through
      // sendMessage — see close.js: the existing 'force close after 10 attempts' test
      // does exactly this), fall back to waiting on the timeout alone. We must NOT pass
      // `null` to Promise.race — non-thenables are treated as already-resolved and would
      // skip the wait entirely.
      const racers = [timeoutPromise];
      drainClients.forEach(client => {
        if (client.drainPromise) {
          racers.push(client.drainPromise);
        }
      });

      Promise.race(racers).then(() => {
        if (timer) {
          clearTimeout(timer);
        }
        // Re-check: a new send may have started during this wait cycle.
        waitForDrain();
      });
    };

    waitForDrain();
  };

  // flush the queue one last time, if needed. When the time is up, fire the DNS
  // cancellation first. It calls the queued sends back synchronously, which may
  // settle the flush through its normal path and preserve the existing DNS
  // error codes.
  this.flushQueue(boundFlushCallback(this, onFlushSettled, 'the final flush', () => cancelDnsPendingSends(this)));
};

/**
 * Really close the socket and handle any errors related to it
 */
Client.prototype._close = function (callback) {
  // If there was an error creating it, nothing to do here
  if (! this.socket) {
    if (callback) {
      callback();
    }
    return;
  }

  // The socket being closed, which handleSocketErr is attached to.
  const closingSocket = this.socket;
  // Whether isSocketClosed can tell a finished destroy from a pending one. A
  // stream without a closed flag reports closed as soon as it is destroyed.
  const closedIsCertain = typeof closingSocket.canTellSocketClosed !== 'function' ||
    closingSocket.canTellSocketClosed();
  // error function to use in callback and catch below
  let handledError = false;
  // Set once close() has called back, or would have with no callback given.
  let closeHandled = false;
  // Set once handleSocketErr, left attached past a timed-out destroy, has
  // queued its own removal.
  let lateRemovalScheduled = false;

  // Called explicitly from the synchronous catch path. The catch path is NOT a socket
  // 'error' emit, so existing socket listeners (e.g. parent's errorHandler on a shared
  // socket) do NOT fire. Always try every fallback here.
  const handleErr = (err) => {
    const errMessage = `Error closing hot-shots socket: ${err}`;
    if (handledError) {
      console.error(errMessage);
      return;
    }
    // The combination of catch and error can lead to some errors showing up twice.
    // So we just show one of the errors that occur on close.
    handledError = true;
    if (callback) {
      callback(new Error(errMessage));
    } else {
      reportError(this, new Error(errMessage), 'close handleErr', errMessage);
    }
  };

  // Attached as a socket 'error' listener. Differs from handleErr in one place: when
  // this.errorHandler is the SAME function CURRENTLY attached as a socket listener
  // (typical for child clients that inherit the parent's handler), the socket emit
  // will already invoke it, so we must NOT call it again here. Checked when the
  // error arrives rather than when close() starts: an asynchronous close can
  // outlast a handler being cleared or reassigned, on this client or the
  // ancestor whose listener was delivering for it. A handler that detaches
  // itself from inside this same emit is not tracked: a child given the very
  // same function as its parent could then see the error twice. That is
  // accepted rather than recording every delivery.
  const handleSocketErr = (err) => {
    const errMessage = `Error closing hot-shots socket: ${err}`;
    if (closeHandled && closedIsCertain && !lateRemovalScheduled &&
      typeof closingSocket.isSocketClosed === 'function' && closingSocket.isSocketClosed()) {
      // Still attached only after close() stopped waiting on a silent destroy.
      // An error emitted while that destroy is pending, such as a send error,
      // leaves the listener in place for the destroy's own. Once the destroy
      // has finished, it reports at most once, but Node marks the stream
      // closed before emitting that error on process.nextTick, so this error
      // may have come in between. Removal waits for setImmediate, which runs
      // after the nextTick queue has drained. On a stream that cannot tell a
      // finished destroy from a pending one, any error could come ahead of the
      // destroy's own, so the listener stays until a 'close' removes it.
      lateRemovalScheduled = true;
      setImmediate(() => safeRemoveListener('error', handleSocketErr));
    }
    // Only one error reaches the close itself, through its callback or in
    // place of one. Later errors while close() waits are logged.
    if (handledError && !closeHandled) {
      console.error(errMessage);
      return;
    }
    handledError = true;
    // Past a close that already called back, which a destroy that outlasts the
    // wait can fail after, each error goes where it would with no callback.
    // More than one can arrive while the listener stays attached, such as the
    // stream's own error ahead of its destroy's.
    if (callback && !closeHandled) {
      callback(new Error(errMessage));
    } else if (this.errorHandler && !isErrorHandlerOnSocket(this, closingSocket)) {
      callErrorHandler(this, new Error(errMessage), 'close handleSocketErr');
    } else if (!this.errorHandler && !hasErrorListenerOnSocket(this, closingSocket)) {
      console.error(errMessage);
    }
    // else: errorHandler is on the socket and the emit already routed to it,
    // or a parent's fallback listener is, and the emit already logged it.
  };

  // Capability-checked listener helpers. Incomplete socket mocks in tests may not
  // implement on/removeListener — guard every call so an attempted cleanup never
  // becomes a separate TypeError that masks the real close failure.
  // Always on closingSocket, never this.socket. A connection error while
  // close waits can have protocolErrorHandler swap in a replacement, and the
  // listeners belong to the socket being closed.
  const safeOn = (event, fn) => {
    if (typeof closingSocket.on === 'function') {
      closingSocket.on(event, fn);
    }
  };
  const safeRemoveListener = (event, fn) => {
    if (typeof closingSocket.removeListener === 'function') {
      closingSocket.removeListener(event, fn);
    }
  };

  // For non-child clients we removed the user's errorHandler from the socket while
  // close runs (handleErr replaces it for the close-related events). Children share
  // the parent's socket and never attached their own errorHandler to it, so they
  // must NOT touch the parent's listeners — otherwise a child's close() can strip
  // the parent's error routing permanently. Detached with no errorHandler too: a
  // replacement socket carries the listener regardless, and its console.error
  // fallback would log a close error that handleSocketErr also logs.
  let detachedErrorListener = false;
  // Remembered so a close that fails synchronously can restore the listener
  // as it was, pin included.
  const wasErrorListenerPinned = this._errorListenerPinned;
  if (this._errorListenerSocket === closingSocket) {
    // Only detach if removeListener exists. On an incomplete mock without it the
    // listener stays attached and still delivers, which isErrorHandlerOnSocket
    // in handleSocketErr sees, so the handler is not called twice.
    if (typeof closingSocket.removeListener === 'function') {
      detachErrorListener(this);
      detachedErrorListener = true;
    }
  }

  // handle error and close events. Always attach a self-removing 'close' listener —
  // even when no caller callback was supplied — so we can remove handleSocketErr after
  // close completes. Without this cleanup, caller-owned streams (which outlive our
  // client) would accumulate handleSocketErr listeners every time a client is created
  // and closed against the same stream. (The transport interface does not expose
  // `once`, so we emulate one-shot semantics by removing the listener inside its own
  // handler.)
  //
  // handleSocketErr (not handleErr) is the listener: it knows when this.errorHandler
  // is the same function already on the socket (inherited child case) and skips the
  // redundant call. The async-emit path is critical for delivering errors to a
  // close callback, so we always attach this listener — regardless of whether the
  // errorHandler is inherited.
  safeOn('error', handleSocketErr);
  // Guarded so the callback runs at most once. A transport that emulates 'close'
  // because its socket was already destroyed could otherwise be followed by a
  // real 'close' from the underlying socket. A caller-supplied stream can also
  // emit 'close' more than once on its own.
  const finishClose = (err) => {
    if (closeHandled) {
      return;
    }
    closeHandled = true;
    if (callback && ! handledError) {
      callback(err);
    }
  };
  const onClose = (err) => {
    safeRemoveListener('close', onClose);
    safeRemoveListener('error', handleSocketErr);
    finishClose(err);
  };
  safeOn('close', onClose);

  /**
   * Completes the close without a 'close' event, once isSocketClosed reports
   * the socket closed. When that may be a destroy still running, the close
   * still calls back, but onClose and handleSocketErr stay attached: the
   * destroy's late 'error' is routed instead of escaping as an uncaught
   * exception, and a later 'close' removes them both.
   * @returns {void}
   */
  const completeWithoutCloseEvent = () => {
    if (closedIsCertain) {
      onClose();
    } else {
      finishClose();
    }
  };

  // Some transports (tcp, stream) are a no-op when their socket is already
  // destroyed and emit no 'close' event, because destroy() only emits on the
  // first call. onClose would then wait on an event that never arrives. Note it
  // BEFORE closing, since afterwards a normal close looks identical. We complete
  // the close ourselves below rather than have the transport synthesize a
  // 'close'. The stream transport's socket is caller-owned, and a second 'close'
  // on it would run the application's own listeners again.
  const alreadyClosed = typeof closingSocket.isSocketClosed === 'function' && closingSocket.isSocketClosed();
  let closeThrew = false;

  // Marked so protocolErrorHandler never replaces this socket. A connection
  // error while the close finishes, or a send after it from this client or a
  // child still on this socket, would otherwise open a socket that outlives
  // the close.
  closingSocket.closeRequested = true;

  try {
    closingSocket.close();
  } catch (err) {
    closeThrew = true;
    // The socket survived, so it can be replaced after a connection error again.
    closingSocket.closeRequested = false;
    // Synchronous failure — the 'close' event will not fire, so onClose will not run.
    // Remove the temporary listeners we just attached so caller-owned streams don't
    // accumulate them across repeated client lifecycles or close retries.
    safeRemoveListener('close', onClose);
    safeRemoveListener('error', handleSocketErr);
    // The socket survived a failed close. Restore the listener detached above so
    // future 'error' events on it still reach errorHandler or its console.error
    // fallback. Without this, a stream that survives a synchronous close failure
    // would lose its error routing entirely.
    if (detachedErrorListener) {
      attachErrorListener(this);
      this._errorListenerPinned = wasErrorListenerPinned;
    }
    handleErr(err);
  }

  // Deferred so the close callback never fires on this stack frame, matching the
  // event-driven path it stands in for. onClose is guarded to run once, so this
  // is harmless if the transport does emit a 'close' after all.
  if (closeThrew) {
    return;
  }
  if (alreadyClosed) {
    debug('hot-shots _close: socket was already closed, completing without a close event');
    setImmediate(completeWithoutCloseEvent);
    return;
  }
  // A stream built with emitClose: false finishes its destroy without any
  // 'close' event, whether the destroy was already under way or close() just
  // started it. Checked after close() for that reason. The destroy is watched
  // instead, with handleSocketErr kept attached until it finishes so a failing
  // destroy's 'error' is still routed.
  if (typeof closingSocket.isClosingSilently === 'function' && closingSocket.isClosingSilently()) {
    debug('hot-shots _close: waiting on a destroy that will not emit close');
    const socket = closingSocket;
    const deadline = Date.now() + constants.FLUSH_TIMEOUT;
    /**
     * Completes the close once the silent destroy has finished. A failed
     * destroy marks the stream closed and emits 'error' on the same tick, so
     * handleSocketErr has already seen that error by the time this observes it.
     * @returns {void}
     */
    const pollClosed = () => {
      if (closeHandled) {
        return;
      }
      if (socket.isSocketClosed()) {
        completeWithoutCloseEvent();
        return;
      }
      if (Date.now() >= deadline) {
        // A caller-owned destroy that never finishes must not hold close(), or
        // the process, open forever. Only the close is settled here, as a
        // failure.
        // handleSocketErr stays attached, because nothing else listens for
        // 'error' now and a destroy that fails later would otherwise crash
        // the process. It removes itself on that error. Polling stops, so no
        // timer holds this client or its stream in memory. If the destroy
        // later succeeds, the listener stays on the stream and lives only as
        // long as the stream does.
        const timeoutError = new Error('hot-shots: stopped waiting on the stream\'s destroy, it did not ' +
          `complete within ${constants.FLUSH_TIMEOUT}ms`);
        safeRemoveListener('close', onClose);
        // As in handleErr: the callback gets the error when there is one, and
        // errorHandler or the console otherwise.
        if (callback) {
          finishClose(timeoutError);
        } else {
          reportError(this, timeoutError, 'a stream destroy that did not finish', timeoutError.message);
          finishClose();
        }
        return;
      }
      // Kept referenced. Once the destroy finishes, it may have been the last
      // thing holding the process open, and the close callback must still run.
      // Capped so a long closingFlushInterval cannot run past the deadline.
      setTimeout(pollClosed, Math.max(0, Math.min(this.closingFlushInterval, deadline - Date.now())));
    };
    setImmediate(pollClosed);
  }
};

const ChildClient = function (parent, options) {
  options = options || {};
  // Set before the Client constructor runs, since the errorHandler getter
  // reads the parent's handler through it. Also lets _close tell, at close
  // time, whether the shared socket still delivers this child's handler. A
  // copy taken at creation goes stale once the parent's or this child's
  // errorHandler is reassigned.
  this._parentClient = parent;
  Client.call(this, {
    isChild     : true,
    // All children and parent share the same buffer via sharing an object (cannot mutate strings)
    bufferHolder: parent.bufferHolder,
    refusalRun  : parent._refusalRun,
    dnsError    : parent.dnsError, // Child inherits an error from parent (if it is there)
    // Only the child's own handler. Without one, the errorHandler getter reads
    // the parent's, so a handler the parent gains or loses later is followed.
    errorHandler: options.errorHandler,
    host        : parent.host,
    port        : parent.port,
    // What a child needs to build a socket of its own the way its parent
    // would: how a udp socket resolves and caches its host, the stream to
    // write to, where a uds socket lives, and whether and how often a failed
    // socket may be replaced.
    cacheDns    : parent.cacheDns,
    cacheDnsTtl : parent.cacheDnsTtl,
    udpSocketOptions: parent.udpSocketOptions,
    stream      : parent.stream,
    path        : parent.path,
    udsRetryOptions: parent.udsRetryOptions,
    tcpGracefulErrorHandling: parent.tcpGracefulErrorHandling,
    tcpGracefulRestartRateLimit: parent.tcpGracefulRestartRateLimit,
    udsGracefulErrorHandling: parent.udsGracefulErrorHandling,
    udsGracefulRestartRateLimit: parent.udsGracefulRestartRateLimit,
    tagPrefix   : parent.tagPrefix,
    tagSeparator : parent.tagSeparator,
    prefix      : helpers.normalizePrefix(options.prefix) + parent.prefix, // Child has its prefix prepended to parent's prefix
    suffix      : parent.suffix + helpers.normalizeSuffix(options.suffix), // Child has its suffix appended to parent's suffix
    globalize   : false, // Only 'root' client can be global
    mock        : parent.mock,
    // Append child's tags to parent's tags
    globalTags  : typeof options.globalTags === 'object' ?
        helpers.overrideTags(parent.globalTags, options.globalTags, parent.telegraf) : parent.globalTags,
    includeDataDogTags: parent.includeDataDogTags,
    maxBufferSize : parent.maxBufferSize,
    maxPendingWriteBytes: parent.maxPendingWriteBytes,
    bufferFlushInterval: parent.bufferFlushInterval,
    telegraf    : parent.telegraf,
    protocol    : parent.protocol,
    closingFlushInterval : parent.closingFlushInterval,
    // Child inherits telemetry from parent (for metric tracking)
    telemetry   : parent.telemetry,
    // Child shares the parent's aggregator instance
    aggregator  : parent.aggregator,
    datadog        : parent.datadog,
    originDetection: parent.originDetection,
    containerID    : parent.containerID,
    externalData   : parent.externalData,
    cardinality    : options.cardinality ?
        helpers.validateCardinality(options.cardinality) :
        parent.cardinality,
  });
};
util.inherits(ChildClient, Client);

/**
 * Creates a child client that adds prefix, suffix and/or tags to this client. Child client can itself have children.
 * @param options
 *   @option prefix      {String}  An optional prefix to assign to each stat name sent
 *   @option suffix      {String}  An optional suffix to assign to each stat name sent
 *   @option globalTags {Array=} Optional tags that will be added to every metric
 */
Client.prototype.childClient = function (options) {
  return new ChildClient(this, options);
};

exports = module.exports = Client;
exports.StatsD = Client;

/**
 * Flushes a client's aggregator (if any), isolating a synchronous throw so it
 * cannot escape close()/flush()/the interval and orphan a callback or drop the
 * remaining aggregated metrics. Errors route through errorHandler else console.error.
 * @param client The client whose aggregator should be flushed.
 * @param context {String} A label for the call site, used in error messages.
 */
function safeAggregatorFlush(client, context) {
  if (!client.aggregator) {
    return;
  }
  try {
    client.aggregator.flush();
  } catch (err) {
    reportError(client, err, context, `hot-shots: ${context} threw: ${err && err.message}`);
  }
}

/**
 * Validates an interval option: rejects non-finite, non-positive, or values above
 * setTimeout's signed-32-bit max (Node clamps oversized delays to 1ms, creating a
 * hot loop). Returns the value when valid, otherwise undefined (so a downstream
 * `|| <default>` applies).
 * @param value The option value to validate.
 * @param name {String} The option name, used in the warning.
 * @returns {Number|undefined} The valid value, or undefined.
 */
function validateInterval(value, name) {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > 2147483647) {
    console.error(`hot-shots: '${name}' should be a finite positive number <= 2147483647, ` +
      `got ${value} — using default`);
    return undefined;
  }
  return value;
}

/**
 * Fails a send that the client refused before reaching the transport, on a
 * later tick: to the send's callback when there is one, else to the
 * errorHandler. Goes through failLater, so a callback that resends cannot
 * recurse on the send's stack frame, and one that throws is contained rather
 * than escaping as an uncaught exception. The errorHandler is re-read when the
 * tick runs, since it can be cleared in between. With none left, the failure
 * goes to console.error. A send made inside an errorHandler call is logged
 * instead of reaching an errorHandler.
 * @param {Client} client - the client that refused the send
 * @param {Function} [callback] - the send callback, if any
 * @param {Error} error - the failure to report
 * @param {string} context - the call site, for the containment log line
 * @returns {boolean} false when neither is set, leaving the fallback to the caller
 */
function failSendLater(client, callback, error, context) {
  if (callback) {
    failLater(callback, () => error);
    return true;
  }
  if (helpers.isSendFromErrorHandler()) {
    logErrorHandlerSendFailure(error);
    return true;
  }
  if (client.errorHandler) {
    failLater(err => reportError(client, err, context, String(err)), () => error);
    return true;
  }
  return false;
}

/**
 * Ends a run of queue-full refusals whose console lines were held back after
 * the first, logging how many there were. Runs when a send next succeeds, and
 * when the client or any client sharing its run closes, so a run that never
 * recovers still reports its count.
 * @param {Client} client - a client of the parent and children whose run ends
 * @returns {void}
 */
function endHeldBackRefusals(client) {
  const run = client._refusalRun;
  if (run.heldBack > 0) {
    console.error(`hot-shots: dropped ${run.heldBack} more metrics while a send queue was full, ` +
      'after logging the first');
  }
  run.heldBack = null;
}

/**
 * Logs the failure of a metric sent inside an errorHandler call, in place of
 * passing it back to errorHandler. A handler that sends a metric on every
 * failure would otherwise loop for as long as the transport keeps failing,
 * and for good after close().
 * @param {Error} error - the send failure
 * @returns {void}
 */
function logErrorHandlerSendFailure(error) {
  console.error('hot-shots: a metric sent from inside errorHandler failed, so it is logged rather than ' +
    `passed back to errorHandler: ${error && error.message}`);
}

/**
 * Fails any sends queued behind an in-flight DNS lookup on the client's transport.
 * Only the UDP transport queues sends this way, so the hook is optional.
 * @param {Client} client - the client whose transport is drained
 * @returns {void}
 */
function cancelDnsPendingSends(client) {
  if (client.socket && typeof client.socket.cancelPendingSends === 'function') {
    const error = helpers.hotShotsError('hot-shots: closing while still resolving DNS', constants.DNS_CANCELLED_CODE);
    // Contained here as well as per-callback inside the transport. The transport
    // already keeps one throwing callback from abandoning its siblings. This
    // covers anything else the cancel path can throw. Both callers run inside
    // close(), where an escaping throw would skip the socket close and the
    // caller's callback, hanging close() for good.
    try {
      client.socket.cancelPendingSends(error);
    } catch (err) {
      console.error('hot-shots: cancelling DNS-queued sends during close threw: ' +
        `${err && err.message}`);
    }
  }
}

/**
 * Collects the clients whose in-flight sends a drain must wait for: this client
 * plus any client with an in-flight aggregator-routed send. De-duplicated.
 * @param client The closing/flushing client.
 * @returns {Array} The clients to drain.
 */
function collectDrainClients(client) {
  const clients = [client];
  if (client.aggregator) {
    client.aggregator.activeClients.forEach(active => {
      if (clients.indexOf(active) === -1) {
        clients.push(active);
      }
    });
  }
  return clients;
}

/**
 * Set up DataDog global tags from DD_* environment variables. When
 * `includeDataDogTags` is enabled, DD_ENTITY_ID/DD_ENV/DD_SERVICE/DD_VERSION are
 * mapped to their tag names and merged into the client's global tags, replacing
 * any matching tag already present.
 * @param client Client The statsd Client being configured.
 * @param options The resolved constructor options.
 */
function setupDatadogGlobalTags(client, options) {
  client.includeDataDogTags = options.includeDataDogTags !== false;
  if (!client.includeDataDogTags) {
    return;
  }
  // DD_TAGS / DATADOG_TAGS: comma- or whitespace-delimited tags applied as global
  // tags. A value containing a comma is split on commas; otherwise whitespace is the
  // separator, matching dd-trace-js and the Datadog Agent. Processed
  // before the DD_* mapping below so DD_ENV/DD_SERVICE/DD_VERSION win on conflict.
  // Skipped for child clients only: they already inherit DD_TAGS through the
  // parent's resolved globalTags, and re-applying would put the env tags on the
  // winning side of the child's own globalTags merge and clobber a child's
  // explicit override of an arbitrary user key. The DD_* mapping below still
  // re-applies for children so DD_ENV/DD_SERVICE/DD_VERSION/DD_ENTITY_ID keep
  // their documented precedence over a child's globalTags.
  if (!options.isChild) {
    const envTagsRaw = process.env.DD_TAGS || process.env.DATADOG_TAGS;
    if (envTagsRaw) {
      const envTagsString = String(envTagsRaw);
      const separator = envTagsString.includes(',') ? ',' : /\s+/;
      const envTags = envTagsString.split(separator).map(tag => tag.trim()).filter(tag => tag !== '');
      if (envTags.length > 0) {
        client.globalTags = helpers.overrideTags(client.globalTags, envTags, options.telegraf);
      }
    }
  }
  const availableDDEnvs = Object.keys(DD_ENV_GLOBAL_TAGS_MAPPING).filter(key => process.env[key]);
  if (availableDDEnvs.length > 0) {
    client.globalTags = client.globalTags.
      filter((item) => !availableDDEnvs.some(env => item.startsWith(`${DD_ENV_GLOBAL_TAGS_MAPPING[env]}:`))).
      concat(availableDDEnvs.map(env => `${DD_ENV_GLOBAL_TAGS_MAPPING[env]}:${helpers.sanitizeTags(process.env[env])}`));
  }
}

/**
 * Resolve DataDog mode along with the related origin-detection, external-data,
 * and cardinality settings, assigning them onto the client. Child clients
 * inherit the parent's resolved values. For top-level clients an explicit
 * `datadog` true/false wins; otherwise it is auto-detected from DD_* signals.
 * Telegraf and datadog are mutually exclusive, with telegraf taking precedence.
 * @param client Client The statsd Client being configured.
 * @param options The resolved constructor options.
 */
function setupDatadogMode(client, options) {
  if (options.isChild) {
    client.datadog = options.datadog === true;
    client.originDetection = options.originDetection === true;
    client.containerID = options.containerID;
    client.externalData = options.externalData;
    client.cardinality = options.cardinality;
    return;
  }

  if (options.datadog === true && client.telegraf) {
    console.error('hot-shots: datadog and telegraf options are mutually exclusive; ' +
      'telegraf takes precedence and datadog features are disabled');
    client.datadog = false;
  } else if (typeof options.datadog === 'boolean') {
    client.datadog = options.datadog;
  } else {
    client.datadog = helpers.detectDatadogMode(client.telegraf);
  }

  client.originDetection = false;
  client.containerID = undefined;
  client.externalData = undefined;
  client.cardinality = undefined;

  if (client.datadog) {
    client.originDetection = options.originDetection !== false &&
      !helpers.isFalseyEnvValue(process.env.DD_ORIGIN_DETECTION_ENABLED);
    if (options.containerID) {
      client.containerID = options.containerID;
    } else if (client.originDetection) {
      client.containerID = originDetection.getContainerID();
    }
    client.externalData = helpers.sanitizeExternalData(process.env.DD_EXTERNAL_ENV);
    client.cardinality = helpers.validateCardinality(
      options.cardinality || process.env.DD_CARDINALITY || process.env.DATADOG_CARDINALITY);
  }
}

/**
 * Resolve and initialize DataDog client telemetry. Telemetry defaults on
 * whenever datadog mode is active — which only happens via an explicit
 * `datadog: true` or a DD_* env var, never from the `uds` protocol alone. An
 * explicit `includeDatadogTelemetry` always wins. Telemetry is always disabled
 * for telegraf, mock, and child clients; child clients instead share the
 * parent's telemetry instance.
 * @param client Client The statsd Client being configured.
 * @param options The resolved constructor options.
 */
function setupDatadogTelemetry(client, options) {
  const telemetryDefault = client.datadog === true;
  const telemetryRequested = options.includeDatadogTelemetry === undefined ?
    telemetryDefault :
    options.includeDatadogTelemetry === true;
  client.includeDatadogTelemetry = telemetryRequested &&
    !options.telegraf &&
    !options.mock &&
    !options.isChild;

  if (client.includeDatadogTelemetry) {
    client.telemetryFlushInterval = options.telemetryFlushInterval || Telemetry.DEFAULT_TELEMETRY_FLUSH_INTERVAL;
    client.telemetry = new Telemetry({
      protocol: client.protocol,
      flushInterval: client.telemetryFlushInterval,
      tagPrefix: client.tagPrefix,
      tagSeparator: client.tagSeparator,
      client: client
    });
  } else if (options.isChild && options.telemetry) {
    // Child clients share parent's telemetry instance
    client.telemetry = options.telemetry;
  } else {
    client.telemetry = null;
  }
}

/**
 * Set up optional client-side aggregation of counts, gauges and sets. Opt-in
 * via the `aggregation` option (`true` or `{ flushInterval }`). Child clients
 * share the parent's aggregator instance; only the parent runs the flush
 * interval.
 * @param client Client The statsd Client being configured.
 * @param options The resolved constructor options.
 */
function setupAggregation(client, options) {
  if (options.isChild) {
    client.aggregator = options.aggregator || null;
    return;
  }
  if (!options.aggregation) {
    client.aggregator = null;
    return;
  }
  const aggregationOptions = typeof options.aggregation === 'object' ? options.aggregation : {};
  const flushInterval = validateInterval(aggregationOptions.flushInterval, 'aggregation.flushInterval');
  let maxContexts = aggregationOptions.maxContexts;
  if (maxContexts !== undefined && maxContexts !== null) {
    if (typeof maxContexts !== 'number' || !Number.isInteger(maxContexts) || maxContexts < 1) {
      console.error('hot-shots: aggregation maxContexts should be a positive integer, ' +
        `got ${maxContexts} — using default`);
      maxContexts = undefined;
    }
  }
  client.aggregator = new Aggregator({ flushInterval: flushInterval, maxContexts: maxContexts });
  client.aggregationIntervalHandle = setInterval(() => {
    safeAggregatorFlush(client, 'aggregation flush interval');
  }, client.aggregator.flushInterval);
  // do not block node from shutting down
  client.aggregationIntervalHandle.unref();
}

/**
 * Start DataDog client telemetry, if enabled. Must be called after the client's
 * socket exists, since telemetry sends through `sendMessage`. Only top-level
 * clients with telemetry enabled start the telemetry flush loop.
 * @param client Client The statsd Client whose telemetry should start.
 */
function startDatadogTelemetry(client) {
  if (!client.includeDatadogTelemetry || !client.telemetry) {
    return;
  }
  // Set the send function for telemetry to use. We use sendMessage directly to
  // bypass metric tracking (avoid an infinite loop).
  client.telemetry.setSendFunction((message, callback) => {
    client.sendMessage(message, callback, true); // true = isTelemetry
  });
  client.telemetry.start();
}
