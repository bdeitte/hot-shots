# Networking in hot-shots

Connections and DNS in hot-shots are difficult to follow and have many failure modes.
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

Everything above sendMessage in the diagram below is protocol-independent. Below it, this.socket is
not a Node socket but the transport object lib/transport.js builds. That object holds send, close,
the EventEmitter passthroughs, and a few protocol-specific hooks the caller feature-checks. It is
where the protocol differences live.

```mermaid
flowchart TD
    A["increment / gauge / timing / ...<br/>(lib/statsFunctions.js)"] --> B["sendAll"]
    B --> C["sendStat<br/>telemetry, name sanitize,<br/>sampling, timestamp"]
    C -->|"count/gauge/set,<br/>aggregation on"| AGG["aggregator.record<br/>callback fires immediately"]
    AGG -.->|"flush interval"| E
    C --> D["send<br/>merge tags, append datadog<br/>container/external/cardinality fields"]
    D --> E["_send"]
    E -->|"this.dnsError<br/>(set only by callers)"| ERR1["later tick: callback / errorHandler<br/>else throw"]
    E -->|"mock client"| MB["mockBuffer.push"]
    E -->|"maxBufferSize === 0"| SM["sendMessage"]
    E -->|"maxBufferSize > 0"| Q["enqueue → bufferHolder.buffer<br/>callback fires synchronously ('queued')"]
    Q -->|"buffer full"| FQ["flushQueue"]
    Q -.->|"bufferFlushInterval timer"| FQ
    FQ --> SM
    SM --> T["socket.send(Buffer, handleCallback)"]
    T --> UDP["udp"]
    T --> TCP["tcp"]
    T --> UDS["uds"]
    T --> STR["stream"]
    T --> MOCK["mock"]
```

sendMessage is where every send converges. It recreates a missing socket (tcp/uds only),
though the send that found it missing still fails. It refuses a cacheDns hostname send
once close() has latched the DNS queue shut, before counting it in flight. It also tracks
messagesInFlight so close() can drain, records telemetry bytes, triggers TCP/UDS socket
replacement, and routes errors:

```mermaid
flowchart LR
    E["send error"] --> C{"per-metric<br/>callback?"}
    C -->|yes| CB["callback(err)"]
    C -->|no| H{"errorHandler?"}
    H -->|yes| EH["errorHandler(err)"]
    H -->|no| L["console.error +<br/>socket.emit('error', err)"]
```

On that last branch, a run of queue-full refusals (QUEUE_FULL_CODES: the DNS queue, the uds
retry queue, and the tcp/stream write cap) logs and emits only its first refusal. The rest
are counted, and one summary line is logged when a send next succeeds. A stalled peer
refuses every metric sent, and a line per metric would flood the console.

## Invariants

These hold for every transport and explain most of the non-obvious code.

| Invariant | Why |
|---|---|
| A send failure never calls back on the send's own stack frame (failLater) | The documented errorHandler pattern is "emit a metric when a send fails". An inline callback would recurse into the same failing path until RangeError. unix-dgram calls its send callback synchronously, so the uds transport routes its failures through failLater too. So does Client, for a send it refuses before reaching a transport. Only the callback waits: a tcp or uds failure known before send() returns also goes at once to send()'s optional third argument, so the socket is replaced before the next send (see Graceful restart) |
| Every queued send is called back exactly once | The drain in close() waits on messagesInFlight, and a swallowed callback hangs it |
| A user callback that throws never escapes a fan-out (invokeCallback) | Batch flushes would otherwise abandon the rest of the batch, or the close itself |
| In-memory queueing is capped in every transport | Each transport can otherwise accumulate without bound when its peer is gone |
| Every socket-backed transport attaches a default 'error' listener | An EventEmitter emitting 'error' with no listener crashes the process |
| Telemetry splits drops by cause | REFUSED_CODES, meaning a client-side capacity or lifecycle refusal, count as bytes_dropped_queue / packets_dropped_queue. Every other resolve or write failure counts as the _writer pair |

The caps:

| Transport | What accumulates | Cap | Code on drop |
|---|---|---|---|
| udp (cacheDns) | sends waiting on an in-flight lookup | DNS_MAX_PENDING = 1000, oldest dropped | HOTSHOTS_DNS_QUEUE_FULL |
| tcp | socket.writableLength while connecting / peer not reading, held across an event-loop turn | maxPendingWriteBytes, default 1 MiB | HOTSHOTS_WRITE_QUEUE_FULL |
| stream | stream.writableLength while the consumer is stalled, held across an event-loop turn | maxPendingWriteBytes, default 1 MiB | HOTSHOTS_WRITE_QUEUE_FULL |
| uds | sends waiting out an EAGAIN/congestion retry backoff | UDS_MAX_PENDING_RETRIES = 1000, oldest dropped | HOTSHOTS_UDS_RETRY_QUEUE_FULL |

## UDP

The default. Connectionless, so "sent" means "handed to the kernel".

Two construction details. An IP-literal host picks the socket type: ::1 gives udp6,
127.0.0.1 gives udp4. Everything else, a hostname included, gets udp4. hot-shots then
pins lookups to family 4. A resolver that answers localhost with ::1 on Node 17+
therefore cannot hand the socket an address it will refuse. Separately, a custom lookup
short-circuits IP literals so APM tools do not see a DNS span per packet.

Without cacheDns, a hostname means a dns.lookup for every packet. With cacheDns
(cacheDnsTtl 60000 ms), a state machine sits in front of the socket:

```mermaid
flowchart TD
    S["send(buf, cb)"] --> IP{"host missing<br/>or an IP literal?"}
    IP -->|yes| DIRECT["sendToSocket directly"]
    IP -->|no| CANC{"cancelled latch set?"}
    CANC -->|yes| C1["setImmediate → cb(HOTSHOTS_DNS_CLOSED)"]
    CANC -->|no| WARM{"resolvedAddress<br/>known?"}
    WARM -->|yes| W1["sendToSocket(stale-or-fresh address)"]
    W1 --> STALE{"older than cacheDnsTtl<br/>AND no refresh in flight<br/>AND not cooling down?"}
    STALE -->|yes| RL["startLookup (background refresh)"]
    STALE -->|no| DONE["done"]
    WARM -->|no| COOL{"no lookup in flight<br/>AND cooling down?"}
    COOL -->|yes| C2["setImmediate → cb(HOTSHOTS_DNS_COOLDOWN)"]
    COOL -->|no| PUSH["push onto pending queue"]
    PUSH --> TRIM{"pending > 1000?"}
    TRIM -->|yes| C3["shift oldest;<br/>setImmediate → cb(HOTSHOTS_DNS_QUEUE_FULL)"]
    C3 --> LK{"lookup in flight?"}
    TRIM -->|no| LK
    LK -->|no| CL["startLookup (cold start)"]
    LK -->|yes| WAIT["wait behind it"]
```

```mermaid
stateDiagram-v2
    [*] --> Cold: transport created
    Cold --> Resolving: first send starts a lookup
    Resolving --> Warm: success, cache address and flush the queue
    Resolving --> Cooldown: failure, flush the queue with the error
    Cooldown --> Resolving: cooldown elapsed, a send arrives
    Warm --> Refreshing: a send past the TTL (sent on the stale address)
    Refreshing --> Warm: success, new address
    Refreshing --> WarmCooldown: failure, keep stale address and report once per streak
    WarmCooldown --> Refreshing: cooldown elapsed, a send arrives
    Warm --> Cancelled: close() / transport close
    Resolving --> Cancelled: close() cancels the queue
    Cooldown --> Cancelled: close()
    WarmCooldown --> Cancelled: close()
    Cancelled --> [*]
```

Behaviors:

- **Failure cooldown ramps.** DNS_COOLDOWN_BASE_MS (1 s), doubling per consecutive
  failure, capped at DNS_COOLDOWN_MAX_MS (5 s). Only an incoming send retries the
  lookup, so the cooldown is also the time a client keeps refusing after the
  resolver recovers; the ceiling is seconds for that reason rather than a TTL.
  A refusal keeps the resolver's own code and carries HOTSHOTS_DNS_COOLDOWN on
  hotShotsCode. Success resets it. Without a cooldown a fast-failing
  resolver degrades back into one lookup per send. It ramps rather than sitting at a flat
  TTL for the cold start. A process that starts before its resolver is ready then loses
  about a second of metrics rather than 60 s.
- **hot-shots pins lookups to the socket's address family**, or getaddrinfo can hand a
  udp4 socket a ::1 that fails every send with EINVAL.
- **A stale address keeps working while a refresh runs.** A background refresh has no send
  callback to carry an error. hot-shots emits the failure on the socket instead, once per
  contiguous failure streak, and logs it only if no user 'error' listener exists.
- **The cancelled latch is permanent.** After close(), later sends fail rather than
  re-queueing into a queue nothing will flush again. That includes a warm client with a
  cached address: sendMessage checks isDnsSendBlocked() and refuses every hostname send
  with HOTSHOTS_DNS_CLOSED. IP-literal hosts and non-cacheDns clients are not latched.
- **A background refresh cannot be cancelled.** getaddrinfo is neither unref-able nor
  abortable, so a refresh started just before close() delays process exit.

UDP-only transport hooks, all feature-checked by callers: getDnsPendingCount(),
isDnsSendBlocked(), cancelPendingSends(error).

## TCP

A single persistent, keep-alive, unref'd net connection. Messages are newline-terminated
and written as ascii.

With no `host`, the connection targets `127.0.0.1` rather than letting Node fall back to
`localhost`. That skips a DNS lookup on the loopback path, matching what dgram already
does for UDP. It also avoids resolving to `::1` first and missing an agent bound to IPv4
only. Reach an IPv6 agent by passing `host: '::1'`. When `host` is an explicit hostname,
the connect tries every resolved address family rather than only the first. Node 20+ does
that by default. hot-shots sets `autoSelectFamily` explicitly, so the behavior still holds
when the default is disabled, such as under `--no-network-family-autoselection`.

```mermaid
flowchart TD
    S["send(buf, cb, onFailNow)"] --> D{"socket.destroyed?"}
    D -->|yes| E1["onFailNow(ERR_SOCKET_DESTROYED),<br/>then failLater → cb(err)"]
    D -->|no| W{"over cap for a full turn?"}
    W -->|yes| E2["failLater → HOTSHOTS_WRITE_QUEUE_FULL"]
    W -->|no| WR["socket.write(msg + '\\n', 'ascii', cb)"]
    WR --> OK["cb(null)"]
    WR --> ERR["cb(err): ECONNRESET, EPIPE, ..."]
```

The backpressure guard exists because Node queues writes without bound while a socket is
connecting or its peer has stopped reading. A healthy peer never approaches it.

### Graceful restart

TCP and UDS get a socket-replacement path no other transport has, on by default via
tcpGracefulErrorHandling / udsGracefulErrorHandling.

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
    Client->>Client: socket older than<br/>gracefulRestartRateLimit (1000ms)?
    Client->>New: createTransport
    Client->>Old: close(), if this client created it
    Client->>New: re-attach errorHandler +<br/>protocol error handler
    App->>Client: increment(...)
    Client->>New: write
```

At most one replacement per second. If the new transport cannot be created, the old socket
is left in place with its errorHandler listener, and the error is reported. Setting
tcpGracefulErrorHandling or udsGracefulErrorHandling to false turns off both paths below.

tcpErrors() includes ERR_SOCKET_DESTROYED, the tcp transport's own code for a send on a
destroyed socket. A connection error inside the rate limit leaves the socket destroyed
without replacing it, and the first send past the limit then replaces it. Client._close
marks the socket it closes with closeRequested, and protocolErrorHandler never replaces a
marked socket. Neither a connection error while close() waits nor a send after it opens a
socket that outlives the close.

Two paths reach protocolErrorHandler, and they differ on child clients:

| Path | Runs for children? |
|---|---|
| The socket's own 'error' listener, installed by maybeAddProtocolErrorHandler | Only on a socket the child created itself, because its parent had none, or a replacement of that socket. A child never installs one on its parent's shared socket |
| A failed send in sendMessage: at once through replaceSocketNow when the transport knows the failure before send() returns, otherwise from the deferred send callback for a client with a callback or an errorHandler | Yes, but a child still on its parent's socket does not replace it for itself. protocolErrorHandler walks up to the client that owns the socket, which replaces it and closes the old one, so the parent and every sibling move together. A replacement per child would open a connection per child, and children made per request are rarely closed |

The tcp transport knows before send() returns when a send finds its socket destroyed, and
the uds transport knows when unix-dgram fails a send without a retry. Either passes the
failure to replaceSocketNow, for every client with or without an errorHandler. Waiting for
the deferred callback would fail every send issued in the meantime, such as the rest of a
synchronous burst, where replacing now sends them on the new socket. The send that failed
still fails. Once replaceSocketNow has run, the deferred callback does not try again. With
no errorHandler the failure is still emitted on the socket that made the send, even once it
has been replaced, so listeners on that socket still see it. It is marked by
markReplacementTried, so that socket's own listener ignores it.

A replacement that fails reports to errorHandler twice, once for the transport that could
not be created and once for the replacement, and leaves the old socket and its creation
time in place. Two guards keep a handler that sends a metric on every report from
multiplying the work:

- Within one attempt: protocolErrorHandler marks the owner with _replacingSocket while it
  replaces. A send the handler makes from a report on that stack leaves the replacement to
  the attempt already under way, rather than recursing until the stack runs out.
- Across attempts: the failed attempt's time is kept as _replacementFailedAt, and the rate
  limit counts from it as well as from the socket's creation. Without that, each deferred
  failure's handler call would send, try again, and get two more reports, so every failed
  send would become three on the next turn of the event loop. Inside the limit, a failing
  send only fails, and the first send past it tries the replacement again.

A child still on its parent's socket reads the parent's current socket through the socket
getter, rather than a copy taken at creation. When the parent replaces its socket and
closes the old one, the child moves to the new one with it.

Separately, a missing this.socket is recreated inline by sendMessage, again for tcp and
uds only.

## UDS

Unix domain datagrams, through the optional unix-dgram dependency. The default path is
/var/run/datadog/dsd.socket. A construction failure leaves this.socket === null and
reports through errorHandler or console.error.

**Buffering is on by default.** maxBufferSize defaults to 8192 (Datadog's
recommendation) and is hard-capped there. A per-metric callback is therefore a *queued*
signal, not a delivery signal. And **sends retry with backoff**, because EAGAIN
and unix-dgram's congestion sentinel mean a full receiver buffer, which is recoverable.
unix-dgram's native send turns EAGAIN, EWOULDBLOCK and ENOBUFS into that sentinel
(err.code === 1, message 'congestion'), so in practice the congestion check is what
triggers a retry. unix-dgram calls the send callback synchronously, inside send(), so a
final failure goes through failLater rather than calling back on the send's own stack
frame. A first attempt that fails without a retry is also passed to onFailNow, so the
client can replace the socket at once. That waits until socket.send() has returned, since
replacing the socket closes it, and unix-dgram must not be closed from inside its own send
callback:

```mermaid
flowchart TD
    S["sendWithRetry(buf, cb, attempt)"] --> W["socket.send(buf, cb)"]
    W -->|"no error"| OK["cb(null)"]
    W -->|"EAGAIN / congestion"| R{"attempt < retries (3)?"}
    R -->|yes| B["setTimeout(min(100 * 2^attempt, 1000))<br/>→ retry"]
    B --> W
    R -->|no| F["failLater → cb(err)"]
    W -->|"other error"| F
    W -.->|"throws synchronously"| FL["failLater → cb(err)"]
```

udsRetryOptions defaults: retries 3, retryDelayMs 100, maxRetryDelayMs 1000,
backoffFactor 2. The backoff is real wall-clock time during which the send stays counted
in messagesInFlight. A retry still waiting out its backoff when close() runs is abandoned
with HOTSHOTS_UDS_RETRY_CANCELLED rather than fired at a closing socket.

Those pending retries are capped at UDS_MAX_PENDING_RETRIES. Each one holds its buffer
and a timer for up to retries * maxRetryDelayMs, so a receiver stalled on EAGAIN would
otherwise retain every flush that arrived during the stall. retries caps attempts per
send, not the number of sends retrying at once. Past the cap the oldest pending retry is
dropped with HOTSHOTS_UDS_RETRY_QUEUE_FULL.

Retrying and replacing are separate mechanisms with separate triggers. The retry above
fires on EAGAIN and the congestion sentinel. Socket replacement fires on
constants.udsErrors(), which is platform-specific and includes *negative numeric* errnos,
since unix-dgram sets err.code to a raw errno.

close() synthesizes the 'close' event unix-dgram never emits, and unref() throws. A UDS
client does hold the process open.

## Stream and mock

**Stream** is a caller-supplied writable: newline-terminated like TCP, same destroyed-check
and pending-write guard. The differences are all about ownership. The stream belongs to the
application, which gives it three properties no other transport has:

- The default 'error' listener is removable, and is re-attached if destroy() throws. Once
  close() has removed it, the transport's emit drops an 'error' that no listener is left to
  receive, so sendMessage's re-emit of a send failure after close() does not throw.
- Client._close completes an already-destroyed stream itself. It does not re-emit
  'close' into the application's own listeners.
- unref() throws.

**Mock** builds no socket at all, just a plain object with its own listener map. _send
routes into mockBuffer before reaching sendMessage, so the mock transport's send is not the
path metrics take. It exists so socket lifecycle, listeners, and close() behave the way a
real transport would.

## Transport comparison

| | udp | tcp | uds | stream | mock |
|---|---|---|---|---|---|
| Connection | none | persistent | connected datagram | caller's stream | none |
| Newline-terminated | no | yes | no | yes | n/a |
| Default maxBufferSize | 0 | 0 | 8192 (hard cap) | 0 | 0 |
| DNS | per-packet, or cached with cacheDns | at each connect (including a replacement), none for an IP literal or no host | n/a | n/a | n/a |
| Backpressure guard | cacheDns lookup queue (1000) | maxPendingWriteBytes unflushed for a turn | pending retry queue (1000) | maxPendingWriteBytes unflushed for a turn | none |
| Retries | none | none | EAGAIN / congestion, tuned by udsRetryOptions | none | none |
| Socket auto-replacement | no | yes | yes | no | no |
| Recreated by sendMessage if missing | no | yes | yes | no | no |
| unref() | works | works | throws | throws | no-op |
| Emits 'close' on close | yes | yes (unless already destroyed) | synthesized | yes (unless already destroyed) | synthesized |
| Delivery guarantee | none | TCP-level only | none | stream-dependent | n/a |

## Closing

close() reconciles a buffered payload, in-flight sends, a possibly stuck transport, and a
DNS queue, and it must always call the caller's callback.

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
        Client->>Client: onFlushSettled(HOTSHOTS_FLUSH_TIMEOUT)
    end

    Note over Client: CLOSE_CONTINUE_CODES are reported but do not abort<br/>the close. Any other flush error aborts it
    Client->>Client: wait for messagesInFlight → 0<br/>(closingFlushInterval * 11, ~550ms)
    Client->>Transport: cancelPendingSends
    Client->>Client: force messagesInFlight = 0 if still non-zero<br/>("could not clear out messages in flight")
    Client->>Transport: _close → socket.close()
    Transport-->>Client: 'close' (or isSocketClosed() → complete ourselves)
    Client-->>App: cb()
```

- The **5 s flush guard** covers the two ways a transport can never call back: a cold-start
  DNS lookup, and a write behind a connect that never completes. It is much larger than the
  drain budget on purpose, since a first DNS lookup or TCP connect taking a few hundred ms
  is ordinary. flush(callback) shares the same bound (boundFlushCallback) over its whole
  wait, including the drain of in-flight sends, and calls back with HOTSHOTS_FLUSH_TIMEOUT.
  It cancels nothing, since the client stays open. A flush that fails after the guard
  stopped waiting on it is still reported to errorHandler or the console, since the
  guard is that send's only callback. The exception is a failure that close() caused by
  closing the socket, such as a write behind a tcp connect that never completed. The
  guard checks the socket's closeRequested and only debug-logs it, since that flush was
  already reported as dropped with HOTSHOTS_FLUSH_TIMEOUT.
- A flush error outside CLOSE_CONTINUE_CODES aborts the close. _close() never runs and
  the socket stays open, so a caller must not assume a closed socket on error. A failed
  DNS lookup is not such an error. It carries hotShotsCode HOTSHOTS_DNS_LOOKUP_FAILED,
  which is in CLOSE_CONTINUE_CODES, so a resolver outage during the final flush still
  closes the socket. That holds for a caller-supplied udpSocketOptions.lookup too,
  whose failures hot-shots tags on the way through.
- **DNS cancellation runs at finish()**, so sends whose lookup resolves within the budget
  are preserved and their callbacks cannot drive messagesInFlight negative afterwards. The
  flush guard is the one exception: it cancels early, because the flush is already stuck.
- **isSocketClosed()** (tcp, stream) is checked first, since destroy() only emits 'close'
  once and _close would wait forever on an already-destroyed socket. A stream without a
  closed flag reports closed as soon as it is destroyed, even while its destroy is still
  running, and canTellSocketClosed() says so. _close then calls back without waiting but
  leaves its 'error' and 'close' listeners attached, so an error from that destroy is
  still routed and a later 'close' removes them.
- **isClosingSilently()** (stream) is checked after socket.close(). A stream built with
  emitClose: false finishes its destroy without any 'close' event, so _close polls for
  the destroy to finish, for up to FLUSH_TIMEOUT. Past that the close callback gets an
  error. The close-time 'error' listener stays attached until the destroy finishes, so a
  destroy that fails late is still routed.
- **_close is always reached via setImmediate.** unix-dgram crashes if close() runs inside
  a send completion callback on the same tick.
- The drain waits on **this client plus every client the aggregator routed a send
  through**, which can be a child. Nothing else about a child is visible here. Each client
  counts its own messagesInFlight, and a child's unaggregated in-flight sends do not hold
  up the parent's close.

## Error code reference

| Code | Transport | Meaning | Telemetry bucket |
|---|---|---|---|
| HOTSHOTS_DNS_QUEUE_FULL | udp (cacheDns) | 1000 sends already queued behind a lookup; oldest dropped | queue |
| HOTSHOTS_DNS_COOLDOWN (on hotShotsCode; code stays the resolver's) | udp (cacheDns) | a recent lookup failed and the next attempt is not due yet | queue |
| HOTSHOTS_DNS_LOOKUP_FAILED (on hotShotsCode; code stays the resolver's) | udp | the lookup itself failed, cold cacheDns or per-packet. Also marks a send refused because a caller set this.dnsError, which is not counted | writer |
| HOTSHOTS_DNS_CANCELLED | udp (cacheDns) | queued mid-lookup, cancelled by close() | queue |
| HOTSHOTS_DNS_CLOSED | udp (cacheDns) | send arrived after close() latched the queue shut | queue |
| HOTSHOTS_UDS_RETRY_CANCELLED | uds | a retry was waiting out its backoff when close() ran | queue |
| HOTSHOTS_UDS_RETRY_QUEUE_FULL | uds | 1000 sends already waiting out a retry backoff; oldest dropped | queue |
| HOTSHOTS_WRITE_QUEUE_FULL | tcp, stream | over maxPendingWriteBytes unflushed across an event-loop turn without draining | queue |
| HOTSHOTS_SOCKET_NOT_CREATED | any (recreated on tcp/uds only) | no socket to write to, because creating or recreating it failed | writer |
| HOTSHOTS_FLUSH_TIMEOUT | any | close() stopped waiting on the final flush, or flush(callback) on its flush | n/a |
| ERR_SOCKET_DESTROYED | tcp | write attempted on a destroyed socket | writer |
| ERR_STREAM_DESTROYED | stream | write attempted on a destroyed stream | writer |
| EAGAIN / congestion | uds | receiver buffer full; retried before surfacing | writer |

The seven queue-bucket codes are REFUSED_CODES: the client turned the send away, or, for the
abandoned uds retry, stopped retrying it. Everything else falls into the writer bucket,
including a DNS lookup that failed before any packet was written. CLOSE_CONTINUE_CODES
adds the flush timeout and HOTSHOTS_DNS_LOOKUP_FAILED, giving the set of errors that must
not abort close(). HOTSHOTS_SOCKET_NOT_CREATED is in neither list, so a final flush that
finds no socket still aborts close() as it did before the code existed.

Every send failure reaches the callback or errorHandler with the message prefix
`Error sending hot-shots message:`, including the refusals raised before the transport is
reached (no socket, a cached this.dnsError, a closed cacheDns queue). The underlying
error is not passed through itself; its code and hotShotsCode are copied onto the wrapper.
