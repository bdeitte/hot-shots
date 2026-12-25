const os = require('os');
const process = require('process');

exports.PROTOCOL = {
  TCP: 'tcp',
  UDS: 'uds',
  UDP: 'udp',
  STREAM: 'stream'
};

/**
 * Determines error codes that signify a connection to a TCP socket
 * has failed in a way that can be retried. These are string error codes
 * matching Node.js socket error.code values (e.g., 'EPIPE', 'ECONNRESET').
 * @returns {string[]} An array of the error codes.
 */
function tcpErrors() {
  return [
    'WSAENOTCONN',
    'WSAECONNREFUSED',
    'WSAECONNRESET',
    'EDESTADDRREQ',
    'ECONNRESET',
    'EPIPE',
    'ENOTCONN',
    'ECONNREFUSED',
    // The tcp transport's own code for a send on a socket that is already
    // destroyed. A connection error inside the restart rate limit leaves the
    // socket destroyed without replacing it, and every later send then fails
    // with this rather than with the original connection error. A socket that
    // close() destroyed is never replaced, see protocolErrorHandler.
    'ERR_SOCKET_DESTROYED',
  ];
}

/**
 * Determines error codes that signify a connection to a Unix Domain Socket (UDS)
 * has failed in a way that can be retried. OS-specific.
 *
 * Includes both:
 * - string Node.js-style codes (e.g. 'ENOTCONN'), and
 * - negative numeric errnos from unix-dgram (e.g. -107 on Linux for ENOTCONN),
 *   which sets `err.code = errorno` rather than a string name.
 *
 * The numeric errnos are derived from `os.constants.errno` rather than
 * hardcoded, so they stay correct on architectures whose errno values differ
 * from the common x86/arm ones (e.g. mips/sparc Linux).
 *
 * @returns {Array<string|number>} An array of the error codes.
 */
function udsErrors() {
  const errno = os.constants.errno;

  if (process.platform === 'linux') {
    // unix-dgram reports negative numeric errnos, not string codes
    return ['ENOTCONN', 'ECONNREFUSED', -errno.ENOTCONN, -errno.ECONNREFUSED];
  }

  if (process.platform === 'darwin') {
    // unix-dgram reports negative numeric errnos, not string codes
    return ['EDESTADDRREQ', 'ECONNRESET', -errno.EDESTADDRREQ, -errno.ECONNRESET];
  }

  // Unknown / not yet implemented
  return [];
}

// StatsD/DogStatsD metric type codes as they appear on the wire.
exports.METRIC_TYPES = {
  TIMING: 'ms',
  COUNT: 'c',
  HISTOGRAM: 'h',
  DISTRIBUTION: 'd',
  GAUGE: 'g',
  SET: 's',
};

// Valid Datadog tag cardinality values (DogStatsD `|card:` field).
exports.CARDINALITY_VALUES = ['none', 'low', 'orchestrator', 'high'];

// Maximum sends queued behind a cacheDns lookup. Past this the oldest is dropped.
exports.DNS_MAX_PENDING = 1000;

// A queued send dropped because of DNS_MAX_PENDING.
exports.DNS_QUEUE_FULL_CODE = 'HOTSHOTS_DNS_QUEUE_FULL';

// A send refused because a lookup failed recently and there is no address yet.
exports.DNS_COOLDOWN_CODE = 'HOTSHOTS_DNS_COOLDOWN';

// A lookup that failed. Not a refusal, so it is absent from REFUSED_CODES.
exports.DNS_LOOKUP_FAILED_CODE = 'HOTSHOTS_DNS_LOOKUP_FAILED';

// How long (ms) the first failed cacheDns lookup waits before another attempt,
// and the ceiling each consecutive failure doubles the wait up to.
exports.DNS_COOLDOWN_BASE_MS = 1000;
exports.DNS_COOLDOWN_MAX_MS = 5000;

// A send queued behind a lookup that close() stopped waiting on.
exports.DNS_CANCELLED_CODE = 'HOTSHOTS_DNS_CANCELLED';

// A send that arrived after close() shut the cacheDns queue.
exports.DNS_CLOSED_CODE = 'HOTSHOTS_DNS_CLOSED';

// A uds send whose retry was abandoned when its socket closed.
exports.UDS_RETRY_CANCELLED_CODE = 'HOTSHOTS_UDS_RETRY_CANCELLED';

// Maximum uds sends waiting out a retry backoff at once. Past this the oldest
// is dropped. udsRetryOptions.retries only caps the attempts for one send.
exports.UDS_MAX_PENDING_RETRIES = 1000;

// A uds send dropped because of UDS_MAX_PENDING_RETRIES.
exports.UDS_RETRY_QUEUE_FULL_CODE = 'HOTSHOTS_UDS_RETRY_QUEUE_FULL';

// Default maximum bytes unflushed in a tcp or stream socket before sends are
// refused. Node otherwise queues writes without limit while a socket is
// connecting or its peer is not reading.
exports.MAX_PENDING_WRITE_BYTES = 1024 * 1024;

// How long (ms) a tcp or stream socket may stay over the pending-write cap
// before sends are refused.
exports.WRITE_QUEUE_GRACE_MS = 1000;

// A send refused because of the pending-write cap.
exports.WRITE_QUEUE_FULL_CODE = 'HOTSHOTS_WRITE_QUEUE_FULL';

// A send with no socket, because creating it failed. Absent from both
// REFUSED_CODES and CLOSE_CONTINUE_CODES, so it still aborts close().
exports.SOCKET_NOT_CREATED_CODE = 'HOTSHOTS_SOCKET_NOT_CREATED';

// Sends the client gave up on itself, counted as queue drops. Every other
// failure counts as a writer drop.
exports.REFUSED_CODES = [
  exports.DNS_CANCELLED_CODE,
  exports.DNS_CLOSED_CODE,
  exports.DNS_COOLDOWN_CODE,
  exports.DNS_QUEUE_FULL_CODE,
  exports.UDS_RETRY_CANCELLED_CODE,
  exports.UDS_RETRY_QUEUE_FULL_CODE,
  exports.WRITE_QUEUE_FULL_CODE
];

// Refusals because a queue is at its cap. A stalled peer can refuse every
// metric, so the console gets only the first of a run.
exports.QUEUE_FULL_CODES = [
  exports.DNS_QUEUE_FULL_CODE,
  exports.UDS_RETRY_QUEUE_FULL_CODE,
  exports.WRITE_QUEUE_FULL_CODE
];

// How long (ms) sends must go without a queue-full refusal before a successful
// one ends the run. A peer that drains slowly completes older sends while newer
// ones are refused, so a success alone does not mean the queue has recovered.
// Longer than WRITE_QUEUE_GRACE_MS, since such a peer also gets a new grace
// period each time its backlog falls under the cap.
exports.REFUSAL_RUN_QUIET_MS = 5000;

// How often (ms) a run of queue-full refusals logs the count held back since the
// last line, so a peer that stays stalled does not go quiet. Checked as refusals
// arrive, not on a timer.
exports.REFUSAL_LOG_INTERVAL_MS = 60000;

// A flush did not complete within FLUSH_TIMEOUT, and close() or flush(callback)
// stopped waiting on it. Not a refusal - the send can still complete - but
// neither may hang forever.
exports.FLUSH_TIMEOUT_CODE = 'HOTSHOTS_FLUSH_TIMEOUT';

// Final-flush errors that must not stop close() from closing the socket.
exports.CLOSE_CONTINUE_CODES = exports.REFUSED_CODES.concat([
  exports.FLUSH_TIMEOUT_CODE,
  exports.DNS_LOOKUP_FAILED_CODE
]);

// How long (ms) close() waits for the final buffered flush before it stops
// waiting and proceeds to drain and close anyway. flush(callback) uses the same
// bound for its whole wait, including the drain of in-flight sends. Much larger
// than the drain budget at the default closingFlushInterval (50 * 11, ~550ms)
// on purpose. A first-ever DNS lookup or a TCP connect taking a few hundred ms
// is ordinary and must not lose the flush. This therefore only bounds a
// genuinely stuck transport.
exports.FLUSH_TIMEOUT = 5000;

// Env var values that mean "disabled" for DD_ORIGIN_DETECTION_ENABLED.
exports.FALSEY_ENV_VALUES = ['no', 'false', '0', 'n', 'off'];

// Env vars whose presence signals the client is talking to a Datadog Agent.
exports.DATADOG_SIGNAL_ENV_VARS = [
  'DD_AGENT_HOST',
  'DD_DOGSTATSD_PORT',
  'DD_ENTITY_ID',
  'DD_ENV',
  'DD_SERVICE',
  'DD_VERSION',
  'DD_EXTERNAL_ENV',
  'DD_CARDINALITY',
  'DD_TAGS',
  'DD_DOGSTATSD_URL',
  'DD_DOGSTATSD_SOCKET',
];

// Origin detection (container ID) constants. Linux-only paths.
exports.ORIGIN_DETECTION = {
  // Inode of /proc/self/ns/cgroup when in the host cgroup namespace.
  HOST_CGROUP_NAMESPACE_INODE: 0xEFFFFFFB,
  CGROUP_PATH: '/proc/self/cgroup',
  CGROUP_NS_PATH: '/proc/self/ns/cgroup',
  MOUNTINFO_PATH: '/proc/self/mountinfo',
  CGROUP_MOUNT_PATH: '/sys/fs/cgroup',
  CGROUPV1_BASE_CONTROLLER: 'memory',
  // Matches Docker (64 hex), ECS (32 hex + task id), and UUID/Garden container ids.
  // The UUID branch is a full 8-4-4-4-12 UUID; using {4} for the final group would
  // truncate real UUIDs to 28 chars and emit an invalid |c: value.
  CONTAINER_ID_RE: /([0-9a-f]{64})|([0-9a-f]{32}-\d+)|([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})/,
};

exports.tcpErrors = tcpErrors;
exports.udsErrors = udsErrors;
