# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

hot-shots is a Node.js client library for StatsD, DogStatsD (Datadog), and Telegraf (InfluxDB) metrics collection. It provides a comprehensive API for sending various types of metrics (counters, gauges, histograms, etc.) over UDP, TCP, UDS (Unix Domain Sockets), or raw streams.

## Key Architecture

### Core Components
- **lib/statsd.js**: Main Client class and constructor logic
- **lib/transport.js**: Protocol implementations (UDP, TCP, UDS, stream)
- **lib/dnsCache.js**: The `cacheDns` lookup cache in front of a UDP socket: its queue, refresh and failure cooldown
- **lib/sendFailures.js**: Where a failed send is reported, how its drop is counted, and the once-per-run logging of queue-full refusals
- **lib/deferredFailures.js**: Calling back send failures on a later tick (`failLater`), and containing a send callback that throws
- **lib/statsFunctions.js**: Core metric methods (timing, increment, gauge, etc.)
- **lib/helpers.js**: Tag formatting, sanitization, and utility functions
- **lib/clientSocket.js**: Creating a client's socket, and replacing a TCP/UDS socket after a connection error
- **lib/errorListener.js**: Attaching, detaching and locating a client's socket `error` listener
- **lib/constants.js**: Protocol constants and error codes
- **lib/telemetry.js**: Client-side telemetry for DogStatsD (tracks metrics/bytes sent/dropped)
- **lib/aggregator.js**: Opt-in client-side aggregation of counts/gauges/sets for DogStatsD
- **lib/originDetection.js**: DogStatsD origin detection (container ID lookup from cgroups)
- **index.js**: Main CJS entry point (exports lib/statsd.js)
- **index.mjs**: ESM entry point (re-exports from index.js)
- **types.d.ts**: TypeScript type definitions
- **types.d.mts**: ESM type entry point (named re-exports from types.d.ts)

### Protocol Support
The library supports multiple transport protocols:
- **UDP**: Default protocol using dgram sockets
- **TCP**: Persistent connection with graceful error handling
- **UDS**: Unix Domain Sockets (requires unix-dgram optional dependency)
- **Stream**: Raw stream protocol for custom transports

If you are in any DNS, retry, or other protocol code, read through NETWORKING.md

### Client Architecture
- Main Client class handles initialization and configuration
- Transport layer abstracts protocol differences
- Stats functions are mixed into Client prototype
- Child clients inherit parent configuration with overrides

## Development Commands

### Testing
```bash
npm test                    # Run all tests with linting
npm run lint               # Run ESLint on lib, test, perfTest and root .mjs files
npm run coverage          # Run tests with coverage report
```

### Linting
The project uses ESLint 8.x with pretest hooks. All code must pass linting before tests run.

Key linting rules to follow:
- Use single quotes for strings (not double quotes or backticks for simple strings)
- Always use curly braces for if/else blocks, even single-line ones
- Ternary operators: put `?` and `:` at the end of lines, not the beginning
- No trailing spaces or mixed indentation
- JSDoc comments are required on all functions (`require-jsdoc` rule)
- Import statements must be sorted (`sort-imports` rule)
- Operator linebreak must be "after" style (operators at end of line, not beginning)

### Running Single Tests
```bash
npx mocha test/specific-test.js --timeout 5000
```

## Key Development Patterns

### Error Handling
- Uses errorHandler callback pattern for transport errors
- Graceful error handling for TCP/UDS with restart rate limiting
- Different error handling strategies per protocol

### Metric Buffering
- Optional buffering with maxBufferSize and bufferFlushInterval
- Automatic flushing on buffer size or time intervals
- Buffer management in transport layer

### Tag System
- Supports both object and array tag formats
- Tag sanitization prevents protocol-breaking characters
- Global tags merged with per-metric tags
- Special handling for Telegraf vs StatsD/DogStatsD tag formats

### Child Clients
- Inherit parent configuration
- Can override prefix, suffix, globalTags
- Nested child clients supported

### Timer Context (Dynamic Tags)
`timer`, `asyncTimer`, and `asyncDistTimer` pass a `ctx` object as the last argument to
wrapped functions, enabling dynamic tags to be added during execution:

```javascript
const wrappedFn = statsd.timer(function (arg1, ctx) {
  ctx.addTags({ result: 'success' });  // tags added at metric send time
  // ... fn body
}, 'my.metric');
```

The `ctx` object has `addTags(tags)` to attach tags that are merged with any
static tags when the timing metric is sent.

## Protocol-Specific Features

### DataDog (DogStatsD)
- Events and service checks
- Distribution metrics
- Automatic DD_* environment variable tag injection
- Unix Domain Socket support
- Client-side telemetry (opt-in via `includeDatadogTelemetry`)

### DogStatsD-Only Features Pattern
Features specific to DogStatsD (not Telegraf) should:
1. Check `this.telegraf` and throw/return error if true
2. Be disabled in mock mode where appropriate
3. Child clients should inherit parent behavior (e.g., share telemetry instance)

### Telegraf
- Different tag separator format
- Histogram support
- Modified tag sanitization rules

## Testing Approach

The project uses Mocha with 5-second timeouts. Tests are organized by feature:
- Protocol-specific tests (UDP, TCP, UDS)
- Metric type tests (counters, gauges, histograms)
- Error handling and edge cases
- Child client functionality
- Buffering and performance tests
- Telemetry tests

### Where New Tests Go

Search for existing coverage before writing a test, and put the test in the file
that owns its subject. Do not create a new cross-cutting file (a
"regressions" or "guards" file collecting unrelated cases) - every test file
here is named for what it tests, and a new test almost always belongs in one
that already exists. Useful starting points: `udpDns.js` for everything about
name resolution - lookup counts, the cacheDns cache, its pending queue and its
close path, `transportBackpressure.js` for the write caps and bounded close,
`close.js` for close semantics, `errorHandling.js` for errorHandler routing and
containment, `telemetry.js` for counter buckets, `enqueueCallback.js` for
callback timing.

### Test Isolation

Tests must not depend on ambient state:
- Clear the `DD_*` environment variables that change transport or host
  selection. `DD_AGENT_HOST` is read at `lib/statsd.js` regardless of whether a
  port was passed, so it silently redirects any client built without an explicit
  host. `test/init.js` shows the convention of deleting them in `afterEach`.
- Do not rely on how the machine resolves `localhost`. To test address-family
  behavior, stub `dns.lookup` so an unpinned lookup answers `::1` and a
  `family: 4` lookup answers `127.0.0.1`. The stub must handle every call form:
  `lookup(host, cb)`, dgram's numeric family form `lookup(host, 4, cb)`, and the
  options-object form `lookup(host, { family }, cb)`.
- Close the client and any server before asserting, then assert inside the close
  callback. An assertion that throws first leaves the socket open and can hang
  the run. See the TCP tests in `test/transport.js` for the pattern.
- When a test needs an optional platform feature, such as binding to `::1`, skip
  only on the specific errors that mean it is unavailable (`EADDRNOTAVAIL`,
  `EAFNOSUPPORT`) and fail on anything else. A blanket `on('error', () => done())`
  turns every real failure into a pass.

### Comparing Behavior Against a Released Version

To check whether a change alters existing behavior, check the released tag out
into a git worktree, symlink `node_modules` into it, and run the same
self-contained test file in both trees. Tests written for this must not use
branch-only helpers, or they cannot run against the older tree.

### Test Helpers
Tests use helpers from `test/helpers/helpers.js`:
- `createServer(serverType, callback)` - Creates a test server for the given protocol
- `createHotShotsClient(opts, clientType)` - Creates a client ('client', 'child client', etc.)
- `closeAll(server, statsd, allowErrors, done)` - Properly closes server and client in afterEach
- `testTypes()` - Returns all protocol/client combinations for parameterized tests

### Sinon Fake Timers
Use Sinon fake timers to speed up tests that would otherwise wait for real delays (DNS cache TTL, timeouts, etc.):

```javascript
const sinon = require('sinon');
let clock;

afterEach(done => {
  if (clock) {
    clock.restore();
    clock = null;
  }
  // ... other cleanup
});

it('should test something with timing', done => {
  server = createServer(udpServerType, opts => {
    // Install fake timers AFTER server is created (server uses real timers)
    clock = sinon.useFakeTimers();

    // ... setup client and test logic

    clock.tick(1000);  // Advance time instantly instead of setTimeout
    // ... assertions
    done();
  });
});
```

Key points:
- Install fake timers inside the `createServer` callback, after the server is ready
- Restore the clock in `afterEach` to avoid affecting other tests
- Use `clock.tick(ms)` to advance time instead of `setTimeout`

See `test/udpDns.js` and `test/udpSocketOptions.js` for examples.

## Dependencies

- **Production**: No runtime dependencies (unix-dgram is optional)
- **Development**: eslint, mocha, nyc, sinon for testing and linting
- **Optional**: unix-dgram for Unix Domain Socket support

## Important Notes

- Node.js >= 20.0.0 required (see `engines` in package.json)
- TypeScript definitions in types.d.ts must be updated for API changes. types.d.mts re-exports a named list of types from types.d.ts, so add any newly exported type name there too
- Constructor parameter expansion is deprecated - use options object
- Mock mode available for testing (prevents actual metric sending)
- Add debug logging that can be enabled with "NODE_DEBUG=hot-shots"
- Real errors must be visible without `NODE_DEBUG=hot-shots`. Do not log only via `debug()` in a catch block that handles a real failure. Match the existing convention used by `sendMessage`, `close`, and `protocolErrorHandler` in `lib/statsd.js`: prefer `errorHandler` if set, otherwise fall back to `console.error`. `debug()` is fine for additional verbose context, but never the only signal for a real error. Pattern:
  ```js
  } catch (err) {
    if (this.errorHandler) {
      try { this.errorHandler(err); }
      catch (handlerErr) { console.error(`hot-shots: errorHandler threw inside <context>: ${handlerErr && handlerErr.message}`); }
    } else {
      console.error(`hot-shots: <context> threw: ${err && err.message}`);
    }
  }
  ```
- Updates that are new for a release should be noted in CHANGES.md using the format: `* [@username](https://github.com/username) Description`. For breaking changes, prefix with `BREAKING:` (e.g., `* [@username](https://github.com/username) BREAKING: Description`). Do not use bold section headers. Always link `@username` mentions to their GitHub profiles and `#NNN` issue/PR references to `https://github.com/bdeitte/hot-shots/issues/NNN`.
- CHANGES.md should be concise and does not need to go into every detail. It describes the net change from main that users of the release will see, not the history of the branch. When a later commit on a branch fixes or reworks something an earlier commit on the same branch introduced, do not add an entry about that fix; instead update or remove the earlier entry so it describes the final result.
- API changes should be noted in README.md
- If you are making a very large set of changes, use the manual performance tests in the perfTest directory to understand the before and after effects of the changes and report these out

## Follow for all code changes

After making whatever changes are needed, you must do the following:
1. Double-check that you've added the right tests needed and run again if needed
2. Look at README.md and make an update only if needed
3. Look at types.d.ts and types.d.mts and make an update only if needed
4. Add the updates to CHANGES.md
5. If the change touches lib/transport.js, lib/dnsCache.js, lib/sendFailures.js, lib/deferredFailures.js, lib/clientSocket.js, the error codes in lib/constants.js, the telemetry drop buckets, or the send, flush or close paths in lib/statsd.js and lib/helpers.js, update NETWORKING.md so it still matches the code. Keep it concise, and remove text that no longer applies rather than adding to it
