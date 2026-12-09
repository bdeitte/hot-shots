CHANGELOG
=========

## Unreleased

* [@bdeitte](https://github.com/bdeitte) Eliminate per-packet DNS lookups on UDP. A client with no `host` now makes no `dns.lookup` calls, and a `cacheDns` client no longer looks up its cached address again on every packet, so neither creates the APM spans those lookups generate ([DataDog/dd-trace-js#2984](https://github.com/DataDog/dd-trace-js/issues/2984))
* [@bdeitte](https://github.com/bdeitte) Pin `cacheDns` lookups to the socket's address family, so a `udp4` client whose hostname resolves to `::1` first still reaches an IPv4 agent
* [@bdeitte](https://github.com/bdeitte) Fix `tcpGracefulErrorHandling: false` and `udsGracefulErrorHandling: false` not stopping socket replacement after a failed send. Child clients now follow their parent's setting and restart rate limit
* [@bdeitte](https://github.com/bdeitte) Contain an `errorHandler` that throws on every path that calls it, reporting the throw with `console.error`. Previously a throw from the socket `error` event or the send-failure path escaped as an uncaught exception, and a throw while the constructor or `check()`/`event()` reported an error propagated to the caller
* [@bdeitte](https://github.com/bdeitte) Fix `close()` never calling back on a `tcp` or `stream` client whose socket was already destroyed, such as a stream the application destroyed itself, or on a `stream` built with `emitClose: false`. A destroy on such a stream that never finishes is waited on for 5 seconds, then reported as an error to the close callback, or to `errorHandler` or the console without one
* [@bdeitte](https://github.com/bdeitte) BREAKING: Support assigning or clearing `errorHandler` after construction, with `undefined` or `null`. Socket errors, telemetry flush errors and child clients without a handler of their own follow the change. Previously a late handler never saw socket errors, and telemetry and child clients kept the handler from construction. A child client that was created without its own `errorHandler` no longer keeps a copy of the parent handler, so clearing or replacing the parent handler now changes the child too
* [@bdeitte](https://github.com/bdeitte) Fix a failed `tcp`/`uds` socket replacement leaving the old socket without its `errorHandler`, and a child client that replaces its socket closing the socket its parent still uses. A child's own socket is now replaced again on a later connection error, like a root client's, and a `uds` child reconnects to its parent's `path` instead of the default one
* [@bdeitte](https://github.com/bdeitte) Fix child clients failing every send after their parent replaced its `tcp`/`uds` socket following a connection error. A child still on its parent's socket now sends on the parent's current socket instead of the closed one
* [@bdeitte](https://github.com/bdeitte) Fix a `tcp` client never reconnecting when its connection failed within `tcpGracefulRestartRateLimit` of the socket being created. A later send that finds the socket destroyed now replaces it
* [@bdeitte](https://github.com/bdeitte) Fix a connection error that arrives while `close()` waits opening a new `tcp`/`uds` socket that outlives the close. A socket that `close()` is closing is no longer replaced
* [@bdeitte](https://github.com/bdeitte) Fix a metric sent after `close()` on a `stream` client with no `errorHandler` throwing out of the send and logging twice. A send callback that throws on a send that fails right away, such as one on a destroyed `tcp` socket or stream, is also no longer called a second time
* [@bdeitte](https://github.com/bdeitte) Fix a child client that builds its own socket, because its parent has none, ignoring the parent's `cacheDns`, `cacheDnsTtl`, `udpSocketOptions` and `stream`
* [@bdeitte](https://github.com/bdeitte) Fix send and close errors being logged twice after a `tcp`/`uds` socket replacement on a client with no `errorHandler`
* [@bdeitte](https://github.com/bdeitte) Bound the final buffered flush in `close()` and the wait in `flush(callback)` at 5 seconds. A `tcp` client whose connection never completes previously hung `close()` forever. Past the bound, `flush` calls back with a `HOTSHOTS_FLUSH_TIMEOUT` error, and `close()` reports it and still closes the socket. The wait holds the process open until it ends. A flush that fails after the bound is still reported to `errorHandler` or the console
* [@bdeitte](https://github.com/bdeitte) Fix a `tcp` or `uds` client given its `protocol` in uppercase, such as `'TCP'`, never replacing its socket after a socket `error` event
* [@bdeitte](https://github.com/bdeitte) BREAKING: Default the `tcp` host to `127.0.0.1` instead of `localhost` when none is given ([#185](https://github.com/bdeitte/hot-shots/issues/185)). A `tcp` client with no `host` whose agent listens on `::1` only must now pass `host` explicitly. TCP also tries every resolved address family for an explicit hostname ([#222](https://github.com/bdeitte/hot-shots/issues/222))
* [@bdeitte](https://github.com/bdeitte) Improve `cacheDns`: concurrent sends share one lookup, a stale address keeps sending while a refresh runs, a failed lookup backs off instead of retrying on every send, and the cold-start queue is bounded at 1000
* [@bdeitte](https://github.com/bdeitte) A stalled or failed `cacheDns` lookup and a waiting `uds` retry no longer block `close()`, and every queued send's callback fires exactly once
* [@bdeitte](https://github.com/bdeitte) Bound the memory a stalled receiver can retain. Add `maxPendingWriteBytes` (default 1 MiB) to cap unflushed `tcp` and `stream` bytes, and cap `uds` sends waiting on a retry backoff at 1000. With no callback or `errorHandler`, a run of these refusals is logged to the console once, with a count of the rest when sends recover
* [@bdeitte](https://github.com/bdeitte) Give every refused send a `HOTSHOTS_*` error code and count it as `packets_dropped_queue`, and add `bytes_dropped_queue` to the Datadog telemetry. A `cacheDns` cooldown refusal keeps the resolver's code on `code` and carries `HOTSHOTS_DNS_COOLDOWN` on `hotShotsCode`, and a failed lookup carries `HOTSHOTS_DNS_LOOKUP_FAILED` there. A send with no socket fails with `HOTSHOTS_SOCKET_NOT_CREATED`. Every send failure now carries the `Error sending hot-shots message:` prefix, so a `dnsError` set on the client is wrapped rather than passed through as the same object. See NETWORKING.md for each code and its bucket
* [@bdeitte](https://github.com/bdeitte) Deliver send failures on a later tick, so an `errorHandler` that emits a metric on failure can no longer grow the stack without bound
* [@bdeitte](https://github.com/bdeitte) Contain a send callback that throws, reporting it with `console.error` and continuing. Such a throw previously could end the process
* [@bdeitte](https://github.com/bdeitte) Add NETWORKING.md, documenting the send path and failure modes of each transport, and link it from README.md

## 18.0.2 (2026-11-29)

* [@bdeitte](https://github.com/bdeitte) Sanitize metric values, event titles and options, and service check names, hostnames, statuses and messages, so text passed to them can no longer end the line and inject other metrics, events or service checks. String values for metric types other than `set` also have `:` replaced, so one call can't send several values to the Datadog Agent. Reported by [@Artur12555](https://github.com/Artur12555) in [GHSA-gvcp-22j3-2v7f](https://github.com/bdeitte/hot-shots/security/advisories/GHSA-gvcp-22j3-2v7f)

## 18.0.1 (2026-11-15)

* [@ralsina](https://github.com/ralsina) Track the buffered byte count on the shared buffer holder instead of per client, so the buffer shared between a client and its `childClient()`s can no longer exceed `maxBufferSize`.

## 18.0.0 (2026-10-31)

* [@bdeitte](https://github.com/bdeitte) BREAKING: Drop Node.js 18 support, now requires Node.js >= 20.0.0. Also test Node.js 26 in CI
* [@bdeitte](https://github.com/bdeitte) Fix a `cacheDns` client with no `host` failing every send on Node.js 26, which rejects `dns.lookup` without a hostname. Such a client now sends to the default address without a lookup
* [@bdeitte](https://github.com/bdeitte) Add a Docker perfTest harness that counts the network and DNS calls the test suite makes (see `perfTest/README.md`)
* [@dylanpulver](https://github.com/dylanpulver) Fix DogStatsD event headers to count utf-8 bytes, so events with a non-ascii title or text are no longer unparseable
* [@dylanpulver](https://github.com/dylanpulver) Fix the TCP transport corrupting non-ascii payloads. TCP now sends utf-8 like the other transports; ascii-only payloads are unchanged

## 17.1.1 (2026-9-13)

* [@erulabs](https://github.com/erulabs) Reuse formatted tag strings in `overrideTags` to avoid splitting and reconstructing values, while preserving tag sanitization, overrides, and duplicate-key ordering.

## 17.1.0 (2026-7-25)

* [@bdeitte](https://github.com/bdeitte) Parse whitespace-delimited `DD_TAGS` / `DATADOG_TAGS` values: when the value contains no comma, whitespace is used as the separator, matching `dd-trace-js` and the Datadog Agent. See [#325](https://github.com/bdeitte/hot-shots/issues/325)

## 17.0.1 (2026-7-18)

* [@KeenanLawrenceStitch](https://github.com/KeenanLawrenceStitch) Fix UDS graceful restart never firing for unix-dgram errors: `udsErrors()` now includes the negative numeric errno codes (e.g. `-111` on Linux, `-54` on Darwin) that unix-dgram sets on `err.code`, alongside the existing string codes. See [#322](https://github.com/bdeitte/hot-shots/issues/322)

## 17.0.0 (2026-7-11)

* [@bdeitte](https://github.com/bdeitte) Add opt-in client-side aggregation of counts, gauges and sets via the `aggregation` option, for better parity with official DogStatsD clients but also for use with any StatsD, DogStatsD or Telegraf client. This includes an aggregation `maxContexts` option (default 5000) bounding the number of live aggregation contexts; new contexts beyond the cap are sent directly with a one-time warning.
* [@bdeitte](https://github.com/bdeitte) Add a public `flush()` method to send buffered metrics (and any pending aggregated metrics) immediately, useful for serverless and other short-lived environments
* [@bdeitte](https://github.com/bdeitte) Support DD_TAGS / DATADOG_TAGS env vars for global tags, for better parity with official DogStatsD clients
* [@bdeitte](https://github.com/bdeitte) Support DD_DOGSTATSD_URL and DD_DOGSTATSD_SOCKET env vars for transport configuration, for better parity with official DogStatsD clients
* [@bdeitte](https://github.com/bdeitte) Fix dev-dependency security advisories (@babel/core, js-yaml) via `npm audit fix`

## 16.0.0 (2026-6-8)

* [@bdeitte](https://github.com/bdeitte) BREAKING: Add Datadog mode for better parity with the official DogStatsD clients. A new `datadog` option (explicit `true`/`false`, or auto-detected from `DD_AGENT_HOST`/`DD_ENV`/other `DD_*` signals) enables:
     * Origin detection — the container ID is detected from cgroups (Linux only) and sent as `|c:`. Configurable via `originDetection`, `containerID`, and `DD_ORIGIN_DETECTION_ENABLED`.
     * External Data — read from `DD_EXTERNAL_ENV` and sent as `|e:`.
     * Cardinality — a client-wide default (`cardinality` option or `DD_CARDINALITY`/`DATADOG_CARDINALITY`) plus a per metric/event/check `cardinality` option, sent as `|card:`.
     * Client telemetry (`includeDatadogTelemetry`) can be enabled like before. But it also now defaults to on whenever Datadog mode is active — an explicit `datadog: true` or a `DD_*` env var. The `uds` protocol alone does not auto-enable Datadog mode or telemetry.
   This is a breaking change because clients running in a Datadog environment (e.g. with `DD_AGENT_HOST` set) will auto-detect Datadog mode and begin emitting the new `|c:`/`|e:` wire fields and client telemetry. Opt out with `datadog: false`, `originDetection: false`, and/or `includeDatadogTelemetry: false`. Non-Datadog (StatsD/Telegraf) usage is unaffected.

## 15.0.0 (2026-5-28)

* [@bdeitte](https://github.com/bdeitte) A number of updates to improve callback and error handling:
     * Default error listener on every transport socket so that in the cases we didn't have one, an error doesn't crash the host
     * Wrap interval flushes (buffer + telemetry) and the close-time telemetry flush in try/catch to prevent host crashing
     * Fix child-close error routing so there's no double-delivery for inherited handlers
     * Fix buffered-message callback being sometimes (but not always) misrouted to the prior buffer's flush- new callback now fires synchronously after enqueue for consistency
     * Ensure the errorHandler is used when there's an issue with the flush performed inside `close()`
     * Updated error section in README to explain better how things work, especially the differences between buffered and unbuffered modes
* [@bdeitte](https://github.com/bdeitte) A number of security improvements:
     * Sanitize `\r` in metric names, tag keys, and tag values alongside newlines, since some receivers split lines on `\r` and could otherwise be tricked into accepting injected metrics
     * Add `files` allowlist to package.json so npm publishes only `index.js`, `index.mjs`, `lib/`, and the TypeScript definitions
     * dev-only library updates. Override `uuid` to 14.x to fix [GHSA-w5hq-g745-h8pq](https://github.com/advisories/GHSA-w5hq-g745-h8pq) and add `diff` override to `^8.0.3` to resolve [GHSA-73rr-hh4g-fpgx](https://github.com/advisories/GHSA-73rr-hh4g-fpgx) transitively pulled in via `mocha` and `sinon`.
* [@bdeitte](https://github.com/bdeitte) A few smaller cleanups and fixups:
     * Replace polling in close() with a Promise-based drain that handles async-queued follow-up sends
     * Warn (via console.error) on invalid `port`, `sampleRate`, `bufferFlushInterval` config values and use default config values
     * Misc cleanups: `for-of` over array routes, simpler EAGAIN access, dedup `Buffer.byteLength` in `sendMessage`

## 14.3.1 (2026-4-6)

* [@72636c](https://github.com/72636c) Omit Claude and GitHub dev files from bundle
* [@bdeitte](https://github.com/bdeitte) Fix TypeScript error from ESM support changes and add TypeScript tests ([#316](https://github.com/bdeitte/hot-shots/issues/316))

## 14.3.0 (2026-4-3)

* [@bdeitte](https://github.com/bdeitte) Add ESM support via `exports` field in package.json and `index.mjs` wrapper, enabling `import StatsD from 'hot-shots'` in ES module projects

## 14.2.0 (2026-3-14)

* [@bdeitte](https://github.com/bdeitte) Upgrade mocha from 10.x to 11.x and fix all dev dependency security vulnerabilities (serialize-javascript, ajv)
* [@bdeitte](https://github.com/bdeitte) BREAKING: Drop Node.js 16 support, now requires Node.js >= 18.0.0. Usually this type of change only goes in a major update, but given how very old this is, making this a minor update.

## 14.1.1 (2026-3-1)

* [@bdeitte](https://github.com/bdeitte) Version 14.1.0 published without a README for an unknown reason. Ensuring everything is reset locally and running publish again to attempt to fix.

## 14.1.0 (2026-3-1)

* [@bdeitte](https://github.com/bdeitte) Fill in some missing areas for automated tests
* [@bdeitte](https://github.com/bdeitte) CPU performance improvements: cache byteLength in sendMessage, use hrtime.bigint in timer functions, use Map in overrideTags

## 14.0.0 (2026-2-15)

* [@bdeitte](https://github.com/bdeitte) Fix methods losing parameters when given empty object for sampleRate. Fixes [#43](https://github.com/bdeitte/hot-shots/issues/43)
* [@bdeitte](https://github.com/bdeitte) Fix increment/decrement losing tags when called with tags and callback but no value. Fixes [#139](https://github.com/bdeitte/hot-shots/issues/139)
* [@bdeitte](https://github.com/bdeitte) BREAKING: Add dynamic tag support for timer/asyncTimer/asyncDistTimer via context object. Wrapped functions now receive an additional `ctx` parameter as the last argument. Fixes [#202](https://github.com/bdeitte/hot-shots/issues/202)
* [@bdeitte](https://github.com/bdeitte) Fix TCP graceful reconnection not triggering due to string error comparison. Fixes [#301](https://github.com/bdeitte/hot-shots/issues/301)
* [@bdeitte](https://github.com/bdeitte) Allow ':' in telegraph values and add more tag tests. Fixes [#303](https://github.com/bdeitte/hot-shots/issues/303)

## 13.2.0 (2026-2-1)

* [@boblauer](https://github.com/boblauer) Calculate buffer and message size in a way that accounts for non-ASCII characters

## 13.1.0 (2026-1-24)

* [@bdeitte](https://github.com/bdeitte) Add documentation for OpenTelemetry Collector StatsD receiver compatibility
* [@bdeitte](https://github.com/bdeitte) Sanitize protocol-breaking characters in metric names and tags. Fixes [#238](https://github.com/bdeitte/hot-shots/issues/238). Characters like `|`, `:`, `\n`, `#`, and `,` in metric names or tags are now replaced with `_` to prevent malformed packets.
* [@bdeitte](https://github.com/bdeitte) Document how to handle metrics on shutdown
* [@bdeitte](https://github.com/bdeitte) Prevent "socket ended" errors and handle the client disconnection errors more gracefully. Fixes [#247](https://github.com/bdeitte/hot-shots/issues/247)

## 13.0.0 (2026-1-19)

* [@bdeitte](https://github.com/bdeitte) Breaking: Prefix and suffix now automatically include period separators if needed. If you specify `prefix: 'myapp'`, it will be normalized to `'myapp.'`. Similarly, `suffix: 'prod'` becomes `'.prod'`. This ensures metrics like `myapp.request.time` instead of `myapprequest.time`. If your prefix/suffix already includes the period, no change is needed.
* [@bdeitte](https://github.com/bdeitte) Auto-detect UDP socket type (udp4/udp6) based on host IP address. IPv6 addresses like `::1` will automatically use `udp6` sockets, fixing issues on Node.js 17+ where `localhost` may resolve to IPv6.
* [@bdeitte](https://github.com/bdeitte) Add DogStatsD timestamp support via options object. Metric methods now accept an options object with `sampleRate`, `tags`, and `timestamp` properties. Timestamp can be a Date object or Unix seconds.
* [@bdeitte](https://github.com/bdeitte) Add Sinon.js for fake timers in tests, speeding up DNS cache and UDP socket options tests

## 12.1.0 (2026-1-4)

* [@bdeitte](https://github.com/bdeitte) Add client-side telemetry support with `includeDatadogTelemetry` option (disabled by default and in beta) and telemetryFlushInterval

## 12.0.0 (2025-12-16)

* [@bdeitte](https://github.com/bdeitte) event calls now use prefix and suffix
* [@bdeitte](https://github.com/bdeitte) mock mode no longer creates a socket
* [@bdeitte](https://github.com/bdeitte) using an IP no longer invokes DNS lookup
* [@bdeitte](https://github.com/bdeitte) client close no longer fails when errorHandler is defined but socket is null
* [@bdeitte](https://github.com/bdeitte) tags ending with '\\' no longer breaks telegraph

## 11.4.0 (2025-12-7)

* [@bdeitte](https://github.com/bdeitte) Add debug logging that can be enabled with "NODE_DEBUG=hot-shots"

## 11.3.0 (2025-11-30)

* [@bdeitte](https://github.com/bdeitte) Revert some buffering code to fix tag duplication issue seen with Datadog

## 11.2.0 (2025-8-23)

* [@manishrjain](https://github.com/manishrjain) Add retry mechanism for UDS with udsRetryOptions

## 11.1.1 (2025-8-10)

* [@bdeitte](https://github.com/bdeitte) Revert change to improve memory/performance of overrideTags and add more tests
* [@bdeitte](https://github.com/bdeitte) Upgrade node-unix-dram to support latest Node

## 11.1.0 (2025-6-22)

* [@bdeitte](https://github.com/bdeitte) Add more tests for uncovered areas
* [@bdeitte](https://github.com/bdeitte) When DD_AGENT_HOST is set to empty string, consider it to be undefined
* [@bdeitte](https://github.com/bdeitte) Set max size for maxBufferSize to 8192 when using UDS
* [@bdeitte](https://github.com/bdeitte) Improve memory/performance of overrideTags (reverted in 11.1.1)

## 11.0.0 (2025-6-20)

* [@bdeitte](https://github.com/bdeitte) Stop testing much older Node.js versions and test latest: now testing Node 16 to Node 24
* [@bdeitte](https://github.com/bdeitte) Enable buffering by default (as 8192) for UDS connections
* [@bdeitte](https://github.com/bdeitte) Stop adding extra newline in buffering cases where it's not needed
* [@bdeitte](https://github.com/bdeitte) Flush buffering earlier when possible (reverted in 11.3.0)
* [@bdeitte](https://github.com/bdeitte) Add CLAUDE.md for easlier Claude usage
* [@bdeitte](https://github.com/bdeitte) Ensure client.close() does not throws errors when mock: true is set

## 10.2.1 (2024-10-19)

* [@thiago-negri](https://github.com/thiago-negri) Add 'includeDataDogTags' property to 'ClientOptions' type

## 10.2.0 (2024-10-13)

* [@thiago-negri](https://github.com/thiago-negri) Add option 'includeDataDogTags'
* [@bdeitte](https://github.com/bdeitte) Upgrade dependencies for security warning and a few README updates

## 10.1.1 (2024-9-12)

* [@matteosb](https://github.com/matteosb) Handle synchronous socket.send error in sendUsingDnsCache

## 10.1.0 (2024-9-6)

* [@lachlankidson](https://github.com/lachlankidson) Add gaugeDelta function
* [@bdeitte](https://github.com/bdeitte) Various dev library updates
* [@bdeitte](https://github.com/bdeitte) Add Node 20 testing

## 10.0.0 (2023-2-3)
* [@imyourmanzi](https://github.com/imyourmanzi) In TypeScript, narrow callback parameter types
* [@bdeitte](https://github.com/bdeitte) Remove Node 8 from supported list and add testing of Node 18

## 9.3.0 (2022-10-23)
* [@albert-mirzoyan](https://github.com/albert-mirzoyan) add stream property type to ClientOptions
* [@bdeitte](https://github.com/bdeitte) Upgrade unix-dgram to support Node 18

## 9.2.0 (2022-7-30)
* [@hjr3](https://github.com/hjr3) Add udpSocketOptions to control how UDP socket is created

## 9.1.0 (2022-6-20)
* [@zhyu](https://github.com/zhyu) Append standard Datadog tags from env vars (DD_ENTITY_ID, DD_ENV, DD_SERVICE, and DD_VERSION)
* [@bdeitte](https://github.com/bdeitte) Check if client is undefined before closing to fix error
* [@bdeitte](https://github.com/bdeitte) Start using GitHub Actions for tests and remove now-broken travis file
* [@bdeitte](https://github.com/bdeitte) Update testing dependencies

## 9.0.0 (2021-10-31)
* [@cesarfd](https://github.com/cesarfd) Add TCP reconnections, similar to how it's done for UDS. Enabled by default and configurable through tcpGracefulErrorHandling/tcpGracefulRestartRateLimit.
* [@sambostock](https://github.com/sambostock) Document explicit prefix/suffix separators

## 8.5.2 (2021-9-26)
* [@amc6](https://github.com/amc6) TypeScript: add missing decrement overload type

## 8.5.1 (2021-9-2)
* [@tim-crisp](https://github.com/tim-crisp) TypeScript: add stream to protocol string union type
* [@bdeitte](https://github.com/bdeitte) Bump path-parse (used just in dev builds) from 1.0.6 to 1.0.7

## 8.5.0 (2021-7-16)
* [@maxday](https://github.com/maxday) Add a closingFlushInterval option which allows stopping quicker

## 8.4.0 (2021-7-3)
* [@roim](https://github.com/roim) Use errorHandler when possible on UDS socket replace error

## 8.3.2 (2021-5-29)
* [@cmaddalozzo](https://github.com/cmaddalozzo) Close unix domain socket after unsuccessful attempts to connect

## 8.3.1 (2021-4-1)
* [@dvd-z](https://github.com/dvd-z) Fix date_happened to allow usage of numbers

## 8.3.0 (2020-12-16)
* [@chotiwat](https://github.com/chotiwat) Handle UDS errors occurring when sending metrics

## 8.2.1 (2020-12-1)
* [@stephenmathieson](https://github.com/stephenmathieson) Make close callback optional in TypeScript definition

## 8.2.0 (2020-9-30)
* [@dhermes](https://github.com/dhermes) Making UDS error handling and recovery more robust. Note these look to be ok in a minor release but are signficant upgrades to how UDS works. Thanks as well to [@prognant](https://github.com/prognant) for an overlapping PR.

## 8.1.0 (2020-9-25)
* [@maleblond](https://github.com/maleblond) Support multiple values for the same tag key

## 8.0.0 (2020-9-23)
* [@naseemkullah](https://github.com/naseemkullah) Change default value for 'host' from 'localhost' to
  undefined. This means the default host will now be 127.0.0.1 or ::1,
  which has cases where it will speed up sending metrics. This should be a
  non-breaking change, but bumping to a major version for it given
  it's a very base change to the library.
* [@naseemkullah](https://github.com/naseemkullah) Switch from equals to strictEquals in tests

## 7.8.0 (2020-8-28)
* [@bdeitte](https://github.com/bdeitte) Fix some flaky tests
* [@ralphiech](https://github.com/ralphiech) Add missing error handler when socket is not created
* [@ralphiech](https://github.com/ralphiech) Add missing socket checks
* [@dependabot](https://github.com/dependabot) Bump lodash from 4.17.15 to 4.17.19
* [@DerGut](https://github.com/DerGut) Add "Congestion error" section to README

## 7.7.1 (2020-8-4)
* [@DerGut](https://github.com/DerGut) Fix udsGracefulErrorHandling default value

## 7.7.0 (2020-7-29)
* [@tebriel](https://github.com/tebriel) Add asyncDistTimer function

## 7.6.0 (2020-6-16)
* [@Impeekay](https://github.com/Impeekay) Add date type to timing function

## 7.5.0 (2020-6-5)
* [@benblack86](https://github.com/benblack86) Unreference underlying socket/interval to prevent process hangs

## 7.4.2 (2020-5-5)
* [@kazk](https://github.com/kazk) Fix types for set/unique

## 7.4.1 (2020-4-28)
* [@lbeschastny](https://github.com/lbeschastny) Sanitize ',' tags characters for telegraf

## 7.4.0 (2020-4-3)
* [@MichaelSitter](https://github.com/MichaelSitter) add tagPrefix and tagSeparator options

## 7.3.0 (2020-4-1)
* [@marciopd](https://github.com/marciopd) Use Date.now() instead of new Date()
* [@chotiwat](https://github.com/chotiwat) Add UDS graceful error handling options to typescript
* [@bdeitte](https://github.com/bdeitte) Update packages, most notably getting node-unix-dgram 2.0.4

## 7.2.0 (2020-3-19)
* [@marciopd](https://github.com/marciopd) Add cacheDnsTtl
* [@dependabot](https://github.com/dependabot) Bump acorn from 6.3.0 to 6.4.1

## 7.1.0 (2020-3-4)
* [@wision](https://github.com/wision) Actually fix cachedDns with udp
* [@casey-chow](https://github.com/casey-chow) TypeScript: parameterize function types in timer and asyncTimer

## 7.0.0 (2020-2-13)
* [@tomruggs](https://github.com/tomruggs) Remove support for Node 6- now supporting Node 8.x or higher
* [@tomruggs](https://github.com/tomruggs) Update to the latest mocha version to get rid of a security warning

## 6.8.7 (2020-2-10)
* [@mrknmc](https://github.com/mrknmc) Fix TypeError when increment called without a callback argument

## 6.8.6 (2020-1-28)
* [@ericmustin](https://github.com/ericmustin) callback is not properly passed bytes argument

## 6.8.5 (2019-12-19)
* [@bdeitte](https://github.com/bdeitte) Fix for socket on reading when cacheDns and udp in use

## 6.8.4 (2019-12-18)
* [@bdeitte](https://github.com/bdeitte) Fix cacheDns with udp

## 6.8.3 (2019-12-15)
* [@gleb-rudenko](https://github.com/gleb-rudenko) Fix StatsD constructor typing

## 6.8.2 (2019-11-12)
* [@almandsky](https://github.com/almandsky) Fix useDefaultRoute to work again after abstract transports

## 6.8.1 (2019-10-16)
* [@hayes](https://github.com/hayes) Add unref method to transport interface

## 6.8.0 (2019-10-14)
* [@runk](https://github.com/runk) Add new protocol, stream, and a stream parameter for
  specifying it.

## 6.7.0 (2019-10-9)
* [@runk](https://github.com/runk) Code refactoring to have abstract transports

## 6.6.0 (2019-10-7)
* [@NinjaBanjo](https://github.com/NinjaBanjo) [@msiebuhr](https://github.com/msiebuhr) Add udsGracefulErrorHandling, ensuring uds
  handles socket errors gracefully

## 6.5.1 (2019-9-28)
* [@msiebuhr](https://github.com/msiebuhr) Fix crasher when closing Unix Datagram Sockets without callback

## 6.5.0 (2019-9-22)
* [@bdeitte](https://github.com/bdeitte) Update decrement to handle missing arguments the same way
that increment does
* [@bdeitte](https://github.com/bdeitte) Document that memory may grow unbounded in mock mode
* [@bdeitte](https://github.com/bdeitte) Only load in unix-dgram library when uds protocol in use

## 6.4.1 (2019-9-19)
* [@jfirebaugh](https://github.com/jfirebaugh) Fix cacheDns option when obtaining host from DD_AGENT_HOST

## 6.4.0 (2019-6-28)
* [@tghaas](https://github.com/tghaas) Add Node 12 support to uds protocol support
* [@jhoch](https://github.com/jhoch) README clarifications

## 6.3.0 (2019-5-18)
* [@paguillama](https://github.com/paguillama) Fix user defined tag example on README optional parameters
* [@gabsn](https://github.com/gabsn) Initial support for uds protocol
* [@bdeitte](https://github.com/bdeitte) Updated and fixed up uds protocol support

## 6.2.0 (2019-4-10)
* [@ahmed-mez](https://github.com/ahmed-mez) Add support for env variables DD_AGENT_HOST,
DD_DOGSTATSD_PORT, and DD_ENTITY_ID
* [@JamesMGreene](https://github.com/JamesMGreene) Fix syntax in README example

## 6.1.1 (2019-1-8)
* [@bdeitte](https://github.com/bdeitte) Fix errorHandler to only happen again on errors
* [@Ithildir](https://github.com/Ithildir) Readme fixes

## 6.1.0 (2019-1-5)
* [@bdeitte](https://github.com/bdeitte) Ensure close() call always sends data before closing
* [@bdeitte](https://github.com/bdeitte) Recommend errorHandler over client.socket.on() for handling
errors
* [@mbellerose](https://github.com/mbellerose) Fix the timer function type definition

## 6.0.1 (2018-12-17)
* [@msmnc](https://github.com/msmnc) Fix regression when tag value is a number
* [@bdeitte](https://github.com/bdeitte) Make non-options in constructor more deprecated

## 6.0.0 (2018-12-15)
[@bdeitte](https://github.com/bdeitte) Major upgrade to the codebase to be more modern,
overhaul tests, and many small tweaks.  Most of this is internal to
the project, but there are a few changes to note for everyone:
* Now requires Node 6 or above
* Update close() to handle errors better, not doubling up in error
messages and not leaving uncaught errors

Everything else done here should be internal facing.  Those changes
include:
* Use "lebab" to ES6-ify the project
* Switch from jshint and eslint and make syntax updates based on this
* Remove a lot of duplication in tests and many small fixups in tests
* Start using Mocha 4
* Stop using index.js for testing
* Start using the code coverage report as part of the build
* Remove the ignoring of errors on close of tests, and tear down tests in general better
* Stop using "new Buffer", that is deprecated, and use Buffer.from() instead

## 5.9.2 (2018-11-10)
* [@stieg](https://github.com/stieg) Add mockBuffer to types

## 5.9.1 (2018-9-18)
* [@etaoins](https://github.com/etaoins) Add asyncTimer types
* [@blimmer](https://github.com/blimmer): Add increment doc snippet

## 5.9.0 (2018-7-27)
* [@chrismatheson](https://github.com/chrismatheson): Fix timer to have duration in microseconds (was nanoseconds)
* [@chrismatheson](https://github.com/chrismatheson): Add asyncTimer functionality

## 5.8.0 (2018-7-17)
* [@michalholasek](https://github.com/michalholasek) Clean up code formatting and split up tests
* [@michalholasek](https://github.com/michalholasek) Add tcp protocol support
* [@remie](https://github.com/remie) Add tcp protocol support

## 5.7.0 (2018-7-4)
* [@Willyham](https://github.com/Willyham) Add support for recording buffers in mock mode

## 5.6.3 (2018-6-20)
* [@singerb](https://github.com/singerb) correct close() type definition

## 5.6.2 (2018-6-15)
* [@mjesuele](https://github.com/mjesuele) Fix time in timer

## 5.6.1 (2018-6-4)
* [@MattySheikh](https://github.com/MattySheikh) Typescript: add socket type for StatsD class

## 5.6.0 (2018-6-3)
* [@drewen](https://github.com/drewen) TypeScript: add overload types for stats functions

## 5.5.1 (2018-5-30)
* [@emou](https://github.com/emou) Typescript declaration for the 'timer' method

## 5.5.0 (2018-5-30)
* [@drewen](https://github.com/drewen) Split up single file, add code coverage capabilities

## 5.4.1 (2018-5-12)
* [@jasonsack](https://github.com/jasonsack) Fixups for new useDefaultRoute option
* [@bdeitte](https://github.com/bdeitte) Test against more modern set of Node versions in Travis

## 5.4.0 (2018-4-26)
* [@RobGraham](https://github.com/RobGraham) Added `distribution()` support for DataDog v6

## 5.3.0 (2018-4-3)
* [@tanelso2](https://github.com/tanelso2) Added support for using default route on Linux

## 5.2.0 (2018-2-28)
* [@ericapisani](https://github.com/ericapisani) Add timer decorator function

## 5.1.0 (2018-2-14)
* [@lautis](https://github.com/lautis) Pass key-value tags as objects

## 5.0.1 (2018-2-2)
* [@punya-asapp](https://github.com/punya-asapp) Add childClient to TypeScript types

## 5.0.0 (2017-11-9)
* [@jgwmaxwell](https://github.com/jgwmaxwell) TypeScript typings, resolving the default export issue and missing options from last time.  This is being marked as a major release, in caution given the revert last time, but it is not actually known to cause any backwards-compatible issues.

## 4.8.0 (2017-10-31)
* [@Jiggmin](https://github.com/Jiggmin) concat prefix and suffix in check function
* [@Jiggmin](https://github.com/Jiggmin) commit package-lock.json

## 4.7.1 (2017-10-31)
* [@Jiggmin](https://github.com/Jiggmin) Add backwards compatibility for global_tags

## 4.7.0 (2017-9-21)
* [@bdeitte](https://github.com/bdeitte) Revert TypeScript typings, which ended up not being semver minor

## 4.6.0 (2017-9-19)
* [@jgwmaxwell](https://github.com/jgwmaxwell) TypeScript typings

## 4.5.0 (2017-5-4)
* [@jsocol](https://github.com/jsocol) Support default value with tags in increment

## 4.4.0 (2017-3-23)
* [@RijulB](https://github.com/RijulB) Global sample rate

## 4.3.1 (2016-11-7)
* [@RandomSeeded](https://github.com/RandomSeeded) Fix callbacks not being triggered when using buffers

## 4.3.0 (2016-9-30)
* [@ggoodman](https://github.com/ggoodman) Allow socket errors to be handled with errorHandler

## 4.2.0 (2016-8-3)
* [@mhahn](https://github.com/mhahn) Add support for DataDog service checks

## 4.1.1 (2016-5-22)
* [@ash2k](https://github.com/ash2k) date_happened should be seconds, not milliseconds

## 4.1.0 (2016-5-8)
* [@ash2k](https://github.com/ash2k) Support multiline text in DataDog events

## 4.0.0 (2016-5-7)
* [@ash2k](https://github.com/ash2k) Provided tags, including `childClient()` tags, override global tags with same names.

## 3.1.0 (2016-5-3)
* [@ash2k](https://github.com/ash2k) Support a client-wide error handler used in case no callback is provided and to handle various exceptions.

## 3.0.1 (2016-4-28)
* [@bdeitte](https://github.com/bdeitte) Add 'use strict' to files and make changes needed for this.

## 3.0.0 (2016-4-27)
* [@ash2k](https://github.com/ash2k) Method to create child clients.  (This is not a backwards-incompatible change but is rather large.)
* [@ash2k](https://github.com/ash2k) Shrink npm package a bit more

## 2.4.0 (2016-2-26)
* [@arlolra](https://github.com/arlolra) Shrink npm package
* [@arlolra](https://github.com/arlolra)/[@bdeitte](https://github.com/bdeitte) Move DNS errors when caching them to send() and use callback when possible
* [@bdeitte](https://github.com/bdeitte) Use callback for Telegraf error when possible

## 2.3.1 (2016-2-3)
* [@Pchelolo](https://github.com/Pchelolo) Ensure messages not larger then maxBufferSize

## 2.3.0 (2016-1-17)
* [@bdeitte](https://github.com/bdeitte) Fix increment(name, 0) to send a 0 count instead of 1
* [@bdeitte](https://github.com/bdeitte) Flush the queue when needed on close()

## 2.2.0 (2016-1-10)
* [@bdeitte](https://github.com/bdeitte) Document and expand on close API
* [@bdeitte](https://github.com/bdeitte) Catch more error cases for callbacks

## 2.1.2 (2015-12-9)
* [@bdeitte](https://github.com/bdeitte) Even more doc updates
* [@mmoulton](https://github.com/mmoulton) Fix multiple tags with Telegraf

## 2.1.1 (2015-12-9)
* [@bdeitte](https://github.com/bdeitte) Doc updates

## 2.1.0 (2015-12-9)
* [@mmoulton](https://github.com/mmoulton) Add options.telegraf to enable support for Telegraf's StatsD line protocol format
* [@mmoulton](https://github.com/mmoulton) Ensure message callback is sent in buffered case, even when we just buffer.

## 2.0.0 (2015-10-22)
* [@jjofseattle](https://github.com/jjofseattle) Add options.maxBufferSize and options.bufferFlushInterval
* [@bdeitte](https://github.com/bdeitte) Change options.global_tags to options.globalTags for consistency

## 1.0.2 (2015-09-25)
* [@ainsleyc](https://github.com/ainsleyc) Thrown error when cacheDNS flag fails to resolve DNS name

## 1.0.1 (2015-09-24)
* [@bdeitte](https://github.com/bdeitte) Add the event API used by DogStatsD
* [@sivy](https://github.com/sivy) Start from the base of https://github.com/sivy/node-statsd
