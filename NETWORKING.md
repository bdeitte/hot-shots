# Networking in hot-shots

This document covers how a metric leaves the process, and how that can fail, for each
of the five transports (udp, tcp, uds, stream, mock).

- [The shared pipeline](#the-shared-pipeline)
- [Invariants](#invariants)
- [UDP](#udp)
- [TCP](#tcp)
- [UDS](#uds)
- [Stream and mock](#stream-and-mock)
- [Transport comparison](#transport-comparison)
- [Closing](#closing)
- [Error code reference](#error-code-reference)

## The shared pipeline

Everything above sendMessage in the diagram is protocol-independent. this.socket is not a
Node socket but the transport object lib/transport.js builds: send, close, the
EventEmitter passthroughs, and a few protocol-specific hooks that callers feature-check.

```mermaid
flowchart TD
    A["increment / gauge / timing / ...<br/>(lib/statsFunctions.js)"] --> B["sendAll"]
    B --> C["sendStat<br/>telemetry, name sanitize,<br/>sampling, timestamp"]
    C -->|"count/gauge/set,<br/>aggregation on"| AGG["aggregator.record<br/>callback fires immediately"]
    AGG -.->|"flush interval"| E
    C --> D["send<br/>merge tags, append datadog<br/>container/external/cardinality fields"]
    D --> E["_send"]
    E -->|"this.dnsError<br/>(set only by callers)"| ERR1["later tick: callback / errorHandler<br/>else a single metric throws,<br/>an array send logs each failure"]
    E -->|"mock client"| MB["mockBuffer.push"]
    E -->|"maxBufferSize === 0"| SM["sendMessage"]
    E -->|"maxBufferSize > 0"| Q["enqueue → bufferHolder.buffer<br/>callback fires synchronously ('queued')"]
    Q -->|"buffer full:<br/>send the old payload"| SM
    Q -.->|"bufferFlushInterval timer"| FQ["flushQueue"]
    FQ --> SM
    SM --> T["socket.send(buf, handleCallback)"]
    T --> UDP["udp"]
    T --> TCP["tcp"]
    T --> UDS["uds"]
    T --> STR["stream"]
```

Every send converges on sendMessage. It:

- recreates a missing tcp or uds socket (createMissingSocket), though the send that found it
  missing still fails with HOTSHOTS_SOCKET_NOT_CREATED. After a failed attempt, sends inside
  the restart rate limit only fail. A metric errorHandler sends while the creation is being
  reported does not start another
- refuses a cacheDns hostname send once close() has latched the DNS queue shut
  (isDnsSendBlocked), before counting it in flight
- counts messagesInFlight so close() can drain, records telemetry, and triggers tcp/uds
  socket replacement

A failure goes to the send's callback, else errorHandler, else console.error plus an
'error' emit on the socket. A send that found no socket is only logged. So is a send with no
callback that the same errorHandler made, so a handler that sends a metric on every failure
cannot loop. A handler can send on another client, whose own errorHandler still gets the
failure. Each send keeps the list of handlers that led to it (helpers.getActiveErrorHandlers),
so two handlers that send on each other's client cannot loop either. While that 'error' emit
runs, the list holds the socket, so a metric that an application's own listener on it sends is
only logged too. The list holds the handlers on the stack when the send reaches sendMessage:

- A flush the handler causes, by calling flush() or overflowing the buffer, is logged too,
  even when it holds app metrics.
- A metric the handler leaves in the buffer or the aggregator is sent by a later flush, so
  its failure reaches errorHandler again. The handler can then be called on every flush
  while the transport is failing, but not in between.
- A metric sent after an await, from a timer, or from a flush() or close() callback that
  runs later reaches errorHandler again.

When a failure goes to the console, queue-full refusals (QUEUE_FULL_CODES) are logged at most
once per REFUSAL_LOG_INTERVAL_MS (60 s), so a stalled peer does not log a line per metric.
They are not emitted as 'error': the socket still works, and it can be the application's own
stream. The rest are counted, and the count is logged with the next refusal logged or when the
client closes. No timer is used, so after a stall ends the count waits for one of those. It
counts sends, and a buffered send can hold many metrics. To see every refusal, use errorHandler
or a send callback. A parent and its children share the count (_refusalLog), as they share the
socket.

## Invariants

These hold for every transport and explain most of the non-obvious code.

| Invariant | Why |
|---|---|
| A send failure never calls back on the send's own stack frame (failLater) | A callback that sends a metric when a send fails would otherwise recurse until RangeError against an always-failing path. dgram and net errors already arrive on a later tick. Transport refusals, unix-dgram's synchronous callback, and sends Client refuses before reaching a transport all go through failLater |
| Every queued send is called back exactly once | close() waits for messagesInFlight to reach 0, and a lost callback hangs it |
| A user callback that throws never escapes a fan-out (invokeCallback) | It would be an uncaught exception, or abandon the rest of a batch or the close itself |
| Every queue hot-shots keeps is capped | A gone peer would otherwise grow it without bound. See the Queue cap row in [Transport comparison](#transport-comparison). The exception is udp with a hostname and no cacheDns, where Node holds each send until its own lookup finishes, so a stalled resolver has no cap |
| Every socket-backed transport attaches a default 'error' listener | An 'error' emit with no listener crashes the process |
| Telemetry splits drops by cause | REFUSED_CODES, where the client gave up on the send itself, count as bytes_dropped_queue / packets_dropped_queue. Every other failure counts as the _writer pair |

## UDP

The default. Connectionless, so "sent" means "handed to the kernel".

The host picks the socket type unless udpSocketOptions.type is set: an IPv6 literal gives
udp6, and anything else (an IPv4 literal, a hostname, or no host) gives udp4. Lookups are
pinned to the socket's family. dgram passes the family on each per-packet lookup, and the
cacheDns path passes it itself. A resolver that answers localhost with ::1 therefore cannot
hand a udp4 socket an address that fails every send with EINVAL. Unless
udpSocketOptions.lookup is given, hot-shots installs a socket lookup that answers IP
literals itself, so APM tools do not record a DNS span per packet. A caller-supplied lookup
is used by the socket instead, with its failures tagged HOTSHOTS_DNS_LOOKUP_FAILED. The
cacheDns path resolves the hostname with dns.lookup directly, so with cacheDns a caller's
lookup only sees the resolved address.

Without cacheDns, a hostname costs a dns.lookup per packet. With cacheDns (cacheDnsTtl,
default 60000 ms), lib/dnsCache.js sits in front of the socket:

```mermaid
flowchart TD
    S["send(buf, cb)"] --> IP{"host missing<br/>or an IP literal?"}
    IP -->|yes| DIRECT["sendToSocket"]
    IP -->|no| CANC{"cancelled latch set?"}
    CANC -->|yes| C1["failLater: HOTSHOTS_DNS_CLOSED"]
    CANC -->|no| WARM{"address cached?"}
    WARM -->|yes| OLD{"sends already waiting, or no lookup<br/>for 2 TTLs and not cooling down?"}
    OLD -->|yes| PUSH
    OLD -->|no| W1["sendToSocket(cached address)"]
    W1 --> STALE{"past cacheDnsTtl, no lookup<br/>in flight, not cooling down?"}
    STALE -->|yes| RL["start a lookup (background refresh)"]
    WARM -->|no| COOL{"no lookup in flight<br/>and cooling down?"}
    COOL -->|yes| C2["failLater: HOTSHOTS_DNS_COOLDOWN"]
    COOL -->|no| PUSH["queue the send; past 1000, the oldest<br/>goes to the cached address, or with none<br/>fails: HOTSHOTS_DNS_QUEUE_FULL"]
    PUSH --> LK{"lookup in flight?"}
    LK -->|no| CL["start a lookup"]
```

- Cold: sends queue behind one shared lookup. A failed lookup fails the whole queue with the
  resolver's error, which keeps its code and carries HOTSHOTS_DNS_LOOKUP_FAILED on
  hotShotsCode.
- Warm: a send past the TTL goes out on the cached address and starts one background
  refresh. A failed refresh keeps the old address. It has no send callback to report to, so
  it is emitted as 'error' on the socket once per failure streak, carrying
  HOTSHOTS_DNS_LOOKUP_FAILED on hotShotsCode, and also logged when no user 'error' listener
  is attached.
- Idle: a client that sends less often than the TTL would otherwise always use the address
  from its previous send, however old. So once two TTLs pass with no lookup finishing, sends
  queue behind a new one, and go to the old address if it fails. Sends do not queue while a
  background refresh is slow or during the cooldown.
- Cooldown: after a failed lookup, the next one waits 1 s, doubling per consecutive failure
  up to 5 s (DNS_COOLDOWN_BASE_MS, DNS_COOLDOWN_MAX_MS). A success resets it. Without it, a
  fast-failing resolver means one lookup per send again. Only a send starts a lookup, so on
  a cold client the cooldown is also how long sends are still refused after the resolver
  recovers. That is why the ceiling is seconds rather than the TTL. A refused send keeps the
  resolver's code on code and carries HOTSHOTS_DNS_COOLDOWN on hotShotsCode.
- Close: cancelPendingSends fails the queued sends with HOTSHOTS_DNS_CANCELLED and latches
  the transport shut for good. Every later hostname send fails with HOTSHOTS_DNS_CLOSED, even
  with a cached address, and sendMessage refuses it before counting it in flight. IP
  literals, no host, and non-cacheDns clients are not latched.
- A lookup cannot be aborted. getaddrinfo keeps the process alive until it returns, even
  after close().

## TCP

One persistent, keep-alive, unref'd net connection. Messages are newline-terminated.

With no host, it connects to 127.0.0.1 rather than localhost, the same address UDP uses. That
skips a DNS lookup and a try at ::1 on each connect. Pass host: '::1' to reach an agent bound
only to IPv6. For a hostname, Node 20+ tries every resolved address family unless the process
turns that off, such as with --no-network-family-autoselection.

```mermaid
flowchart TD
    S["send(buf, cb)"] --> D{"socket.destroyed?"}
    D -->|yes| E1["failLater: ERR_SOCKET_DESTROYED,<br/>also returned from send()"]
    D -->|no| W{"over maxPendingWriteBytes<br/>for 1 s or more?"}
    W -->|yes| E2["failLater: HOTSHOTS_WRITE_QUEUE_FULL"]
    W -->|no| WR["socket.write(addEol(buf), cb)"]
```

The write cap exists because Node queues writes without limit while a socket is connecting
or its peer is not keeping up. A socket that has stayed over maxPendingWriteBytes (default
1 MiB, Infinity for no cap) for WRITE_QUEUE_GRACE_MS (1 s) refuses sends until its backlog is
back under the cap (createWriteGate). The backlog is checked on each send,
when an accepted send completes, and on 'drain', since an application can write to its own
stream between sends. Being over is not enough by itself: writableLength only
falls once Node has flushed a whole batch, so a burst to a healthy peer stays counted in full
for a while. Memory is therefore bounded by the cap plus what the application writes in the
grace period. A burst too big for its peer to take within the grace period has the sends after
it refused until it drains.

### Graceful restart

TCP and UDS replace a failed socket. This is on by default, and tcpGracefulErrorHandling or
udsGracefulErrorHandling set to false turns it off.

```mermaid
sequenceDiagram
    participant App
    participant Client
    participant Old as old socket
    participant New as new socket

    App->>Client: increment(...)
    Client->>Old: write
    Old-->>Client: ECONNRESET
    Note over Client: protocolErrorHandler
    Client->>Client: code in tcpErrors() / udsErrors()?
    Client->>Client: outside the restart rate limit?
    Client->>New: createTransport
    Client->>Old: close(), if this client created it
    Client->>New: move errorHandler listener,<br/>add protocol error listener
    App->>Client: increment(...)
    Client->>New: write
```

protocolErrorHandler tries at most one replacement per tcpGracefulRestartRateLimit /
udsGracefulRestartRateLimit (default 1000 ms), counted from the socket's creation or the
last failed attempt (_recreationFailedAt, shared with createMissingSocket). A time still to
come means the clock was set back, and counts as outside the limit. If the new transport
cannot be created, the old socket stays, and errorHandler (or the console) gets two reports:
the creation error and the failed replacement. Three paths call it:

- The socket's 'error' listener, added by maybeAddProtocolErrorHandler.
- sendMessage, when send() returns an Error. The tcp transport does so when it finds its
  socket destroyed, and the uds transport when a first attempt fails without a retry. It
  runs for every client, with or without an errorHandler, and replaces the socket before the
  rest of a synchronous burst is sent. The failed send itself still fails.
- handleCallback, for a failed send with a callback or errorHandler.

The rules:

- Each path passes the socket that failed, and nothing happens if the client has already
  moved off it. One failed send can be reported on more than one path, and a late report must
  not replace a healthy socket.
- ERR_SOCKET_DESTROYED is in tcpErrors(). A connection error inside the rate limit leaves
  the socket destroyed, and the first send past the limit replaces it.
- Nothing opens a socket that outlives close(). A socket that Client._close has marked
  closeRequested is never replaced, and createMissingSocket creates none once the client, or a
  parent whose socket it shares, has closed. A child with a socket of its own still can, since
  its own close() closes it.
- An errorHandler that sends a metric on every report must not multiply the work.
  _replacingSocket keeps a send made from a report on the same stack from starting a second
  replacement. Counting failed attempts in the rate limit means a failing send inside the
  limit only fails, rather than trying again and producing two more reports.
- A failure with no callback or errorHandler is emitted on the socket that made the send,
  even if it was just replaced.
- A child on its parent's socket never adds a listener to it. It reads the socket through
  the socket getter, and protocolErrorHandler walks up to the client that owns the socket.
  The parent and all its children then move to the new socket together, rather than each
  child opening its own connection.

## UDS

Unix domain datagrams through the optional unix-dgram dependency, at path (default
/var/run/datadog/dsd.socket). If the socket cannot be created, this.socket is null and the
error goes to errorHandler or console.error.

Buffering is on by default: maxBufferSize defaults to 8192, Datadog's recommendation, and
cannot go higher. A per-metric callback therefore means "queued", not "delivered".

unix-dgram calls the send callback synchronously, inside send(), so failures go through
failLater. Its native send turns EAGAIN, EWOULDBLOCK and ENOBUFS into a congestion
sentinel (err.code === 1, message 'congestion'), meaning the receiver's buffer is full.
hot-shots retries that:

```mermaid
flowchart TD
    S["sendWithRetry(buf, cb, attempt)"] --> W["socket.send(buf, cb)"]
    W -->|"no error"| OK["cb(null)"]
    W -->|"congestion / EAGAIN"| R{"attempt < retries (3)?"}
    R -->|yes| B["setTimeout(min(100 * 2^attempt, 1000))<br/>→ retry"]
    B --> W
    R -->|no| F["failLater → cb(err)"]
    W -->|"other error, or throws"| F
```

udsRetryOptions defaults: retries 3, retryDelayMs 100, maxRetryDelayMs 1000, backoffFactor
2. A send waiting out a backoff stays counted in messagesInFlight. retries caps attempts per
send, not sends retrying at once, so at most UDS_MAX_PENDING_RETRIES (1000) can wait. Past
that the oldest is dropped with HOTSHOTS_UDS_RETRY_QUEUE_FULL. Closing the socket, for close()
or a replacement, abandons the waiting retries with HOTSHOTS_UDS_RETRY_CANCELLED.

Retry and replacement are separate. Retry fires on congestion or an EAGAIN code.
Replacement fires on constants.udsErrors(), which lists negative numeric errnos, since
unix-dgram puts the raw errno on err.code. The list is empty outside Linux and macOS, so
there is no replacement on other platforms. The replacement runs only after socket.send()
returns, because unix-dgram must not be closed inside its own send callback.

close() emits the 'close' event unix-dgram never does. unref() throws, and the socket holds
the process open.

## Stream and mock

Stream is a caller-supplied writable. It is newline-terminated and has the same destroyed
check and write cap as TCP, but no socket replacement. A stream with no writableLength
counts as empty, so the cap never refuses it. In object mode writableLength counts writes,
not bytes, so the cap does too. Because the application owns the stream:

- close() removes the default 'error' listener, and re-attaches it if destroy() throws.
  After that, the transport's emit drops an 'error' that no listener would receive, so a
  send failure after close() does not throw.
- Client._close never emits 'close' into the application's listeners. See
  [Closing](#closing) for an already-destroyed stream.
- unref() throws.

Mock builds no socket, only an object with its own listener map. _send writes to mockBuffer
before sendMessage, so the mock's send is never on the metric path. It exists so listeners
and close() behave as they do on a real transport.

## Transport comparison

| | udp | tcp | uds | stream | mock |
|---|---|---|---|---|---|
| Connection | none | persistent | connected datagram | caller's stream | none |
| Newline-terminated | no | yes | no | yes | n/a |
| Default maxBufferSize | 0 | 0 | 8192 (also the max) | 0 | 0 |
| DNS | per packet, or cached with cacheDns | at each connect, none for an IP literal or no host | n/a | n/a | n/a |
| Queue cap | cacheDns lookup queue, 1000. None for a hostname without cacheDns | maxPendingWriteBytes, after 1 s over it | waiting retries, 1000 | maxPendingWriteBytes, after 1 s over it | none |
| Retries | none | none | congestion / EAGAIN, per udsRetryOptions | none | none |
| Socket replaced on error | no | yes | Linux and macOS only | no | no |
| Socket recreated if missing | no | yes | yes | no | no |
| unref() | works | works | throws | throws | no-op |
| Delivery guarantee | none | TCP-level only | none | stream-dependent | n/a |

## Closing

close() must always call its callback, whatever state the buffer, in-flight sends,
transport, and DNS queue are in.

```mermaid
sequenceDiagram
    participant App
    participant Client
    participant Transport

    App->>Client: close(cb)
    Client->>Client: clearInterval(buffer flush, aggregation flush)
    Client->>Client: aggregator.flush(), then aggregator.closed = true
    Client->>Client: telemetry.stop() + final flush (guarded)
    Client->>Transport: flushQueue(boundFlushCallback(onFlushSettled))

    alt flush completes
        Transport-->>Client: callback
    else flush stuck for FLUSH_TIMEOUT (5s)
        Client->>Transport: cancelPendingSends (udp/cacheDns)
        Client->>Client: onFlushSettled(HOTSHOTS_DNS_CANCELLED if that<br/>settled the flush, else HOTSHOTS_FLUSH_TIMEOUT)
    end

    Note over Client: a flush error never stops the close. CLOSE_REPORTED_CODES go to<br/>errorHandler or the console, any other to cb if there is one
    Client->>Client: wait for messagesInFlight → 0<br/>(closingFlushInterval * 11, ~550ms)
    Client->>Transport: cancelPendingSends
    Client->>Client: force messagesInFlight = 0 if still non-zero<br/>("could not clear out messages in flight")
    Client->>Transport: setImmediate → _close → socket.close()
    Transport-->>Client: 'close' (or isSocketClosed() → complete ourselves)
    Client-->>App: cb(), or cb(flush error)
```

- The 5 s flush guard (boundFlushCallback) covers the two ways a transport can never call
  back: a cold-start DNS lookup, and a write behind a connect that never completes. It is
  much longer than the drain budget because a slow first lookup or connect is normal.
  flush(callback) uses the same bound over its whole wait, including the drain, but cancels
  nothing. A flush that fails after the guard stopped waiting is still reported to
  errorHandler or the console. The exception is a failure that close() caused by closing the
  socket (closeRequested), since that flush was already reported with HOTSHOTS_FLUSH_TIMEOUT.
- The socket is closed even when the final flush fails, because the failed send may have
  created or replaced it. The callback gets the flush error once the close has finished, and
  a socket error before that goes to errorHandler or the console.
- A second close(), on the same client or another sharing its socket, does not close a udp or
  uds socket again. That throws on udp, and in unix-dgram aborts the process. tcp and stream
  allow it, so there it goes ahead and waits for a stream's pending destroy.
- DNS cancellation waits for the drain to end, so a send whose lookup resolves within the
  budget still goes out. Only the flush guard cancels earlier, since the flush is already
  stuck.
- _close runs on setImmediate, because unix-dgram crashes if closed inside its own send
  callback.
- destroy() emits 'close' only once, so for tcp and stream _close checks isSocketClosed()
  first and completes an already-destroyed socket itself. A stream with no closed flag
  counts as closed once destroyed (canTellSocketClosed is false), so _close calls back at
  once but keeps its listeners until a 'close' arrives. A stream built with emitClose: false
  never emits 'close' (isClosingSilently), so _close polls for the destroy to finish, for up
  to 5 s.
- The drain covers this client plus every client the aggregator sent through, which can be
  a child. A child's own unaggregated sends do not hold up the parent's close.

## Error code reference

Every HOTSHOTS_* code is on the error's hotShotsCode, which Client reads to pick the
telemetry bucket and decide where close() reports a failed final flush. It is on code too, except for the
two marked below, where code keeps the resolver's own code, such as ENOTFOUND.

| Code | Transport | Meaning | Telemetry bucket |
|---|---|---|---|
| HOTSHOTS_DNS_QUEUE_FULL | udp (cacheDns) | 1000 sends already queued behind a lookup, with no older address to use; oldest dropped | queue |
| HOTSHOTS_DNS_COOLDOWN (code stays the resolver's) | udp (cacheDns) | a recent lookup failed and the next attempt is not due yet | queue |
| HOTSHOTS_DNS_LOOKUP_FAILED (code stays the resolver's) | udp | the lookup failed: a cold or refreshing cacheDns lookup, or a per-packet one. Also set on a send refused because this.dnsError is set, which telemetry does not count | writer |
| HOTSHOTS_DNS_CANCELLED | udp (cacheDns) | queued behind a lookup, cancelled by close() | queue |
| HOTSHOTS_DNS_CLOSED | udp (cacheDns) | send arrived after close() latched the queue shut | queue |
| HOTSHOTS_UDS_RETRY_CANCELLED | uds | a retry was waiting out its backoff when its socket was closed or replaced | queue |
| HOTSHOTS_UDS_RETRY_QUEUE_FULL | uds | 1000 sends already waiting out a retry backoff; oldest dropped | queue |
| HOTSHOTS_WRITE_QUEUE_FULL | tcp, stream | over maxPendingWriteBytes for 1 s or more | queue |
| HOTSHOTS_SOCKET_NOT_CREATED | any (recreated on tcp/uds only) | no socket to write to, because creating or recreating it failed | writer |
| HOTSHOTS_FLUSH_TIMEOUT | any | close() stopped waiting on the final flush, or flush(callback) on its flush | n/a |
| ERR_SOCKET_DESTROYED | tcp | write attempted on a destroyed socket | writer |
| ERR_STREAM_DESTROYED | stream | write attempted on a destroyed stream | writer |
| EAGAIN / congestion | uds | receiver buffer full; retried before surfacing | writer |

The seven queue-bucket codes are REFUSED_CODES. Everything else counts as a writer drop,
including a failed DNS lookup. CLOSE_REPORTED_CODES is REFUSED_CODES plus
HOTSHOTS_FLUSH_TIMEOUT and HOTSHOTS_DNS_LOOKUP_FAILED, the final-flush errors that go to
errorHandler or the console rather than to the close() callback.

Every send failure reaches the callback or errorHandler wrapped in a new Error with the
message prefix `Error sending hot-shots message:`, with the original code and hotShotsCode
copied onto it. That includes refusals raised before a transport is reached: no socket,
this.dnsError, and a closed cacheDns queue.
