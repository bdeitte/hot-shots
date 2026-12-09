const assert = require('assert');
const helpers = require('./helpers/helpers.js');
const { TCP } = require('../lib/constants').PROTOCOL;

const closeAll = helpers.closeAll;
const testTypes = helpers.testTypes;
const createServer = helpers.createServer;
const createHotShotsClient = helpers.createHotShotsClient;
const TCP_UTF8 = helpers.TCP_UTF8;

describe('#event', () => {
  let server;
  let statsd;

  afterEach(done => {
    closeAll(server, statsd, false, done);
  });

  testTypes().forEach(([description, serverType, clientType, metricEnd]) => {
    describe(description, () => {
      it('should send proper event format for title and text', done => {
        server = createServer(serverType, opts => {
          statsd = createHotShotsClient(opts, clientType);
          statsd.event('test', 'description');
        });
        server.on('metrics', event => {
          assert.strictEqual(event, `_e{4,11}:test|description${metricEnd}`);
          done();
        });
      });

      it('should reuse the title when when text is missing', done => {
        server = createServer(serverType, opts => {
          statsd = createHotShotsClient(opts, clientType);
          statsd.event('test');
        });
        server.on('metrics', event => {
          assert.strictEqual(event, `_e{4,4}:test|test${metricEnd}`);
          done();
        });
      });

      it('should send proper event format for title with global prefix and suffix', done => {
        server = createServer(serverType, opts => {
          statsd = createHotShotsClient(Object.assign(opts, {
            prefix: 'prefix.',
            suffix: '.suffix',
          }), clientType);
          statsd.event('event.title');
        });
        server.on('metrics', event => {
          assert.strictEqual(event, `_e{25,11}:prefix.event.title.suffix|event.title${metricEnd}`);
          done();
        });
      });

      it('should send proper event format for title, text, and options', done => {
        const date = new Date();
        server = createServer(serverType, opts => {
          statsd = createHotShotsClient(opts, clientType);
          const options = {
            date_happened: date,
            hostname: 'host',
            aggregation_key: 'ag_key',
            priority: 'low',
            source_type_name: 'source_type',
            alert_type: 'warning'
          };
          statsd.event('test title', 'another\nmultiline\ndescription', options);
        });
        server.on('metrics', event => {
          assert.strictEqual(event, `_e{10,31}:test title|another\\nmultiline\\ndescription|d:${Math.round(date.getTime() / 1000)}|h:host|k:ag_key|p:low|s:source_type|t:warning${metricEnd}`
          );
          done();
        });
      });

      it('should send proper event format for title, text, and options for primitive dates', done => {
        const date = Math.round(Date.now() / 1000);
        const dateAsDate = new Date(date);
        server = createServer(serverType, opts => {
          statsd = createHotShotsClient(opts, clientType);
          const options = {
            date_happened: date,
            hostname: 'host',
            aggregation_key: 'ag_key',
            priority: 'low',
            source_type_name: 'source_type',
            alert_type: 'warning'
          };
          statsd.event('test title', 'another\nmultiline\ndescription', options);
        });
        server.on('metrics', event => {
          assert.strictEqual(event, `_e{10,31}:test title|another\\nmultiline\\ndescription|d:${dateAsDate.getTime()}|h:host|k:ag_key|p:low|s:source_type|t:warning${metricEnd}`
          );
          done();
        });
      });

      it('should send proper event format for title, text, some options, and tags', done => {
        server = createServer(serverType, opts => {
          statsd = createHotShotsClient(opts, clientType);
          const options = {
            hostname: 'host'
          };
          statsd.event('test title', 'another desc', options, ['foo', 'bar']);
        });
        server.on('metrics', event => {
          assert.strictEqual(event, `_e{10,12}:test title|another desc|h:host|#foo,bar${metricEnd}`);
          done();
        });
      });

      it('should send proper event format for title, text, tags, and a callback', done => {
        let called = false;
        server = createServer(serverType, opts => {
          statsd = createHotShotsClient(opts, clientType);
          statsd.event('test title', 'another desc', null, ['foo', 'bar'], () => {
            called = true;
          });
        });
        server.on('metrics', event => {
          assert.strictEqual(event, `_e{10,12}:test title|another desc|#foo,bar${metricEnd}`);
          assert.strictEqual(called, true);
          done();
        });
      });

      it('should send no event stat when a mock Client is used', done => {
        server = createServer(serverType, opts => {
          statsd = createHotShotsClient(Object.assign(opts, {
            prefix: 'prefix',
            suffix: 'suffix',
            mock: true,
          }), clientType);

          // Regression test for "undefined is not a function" with missing
          // callback on mock instance
          statsd.event('test', 1);

          statsd.event('test', 1, null, () => {
            done();
          });
        });
        server.on('metrics', () => {
          assert.ok(false, 'No metrics should be seen');
        });
      });

      it('should use errorHandler', done => {
        server = createServer(serverType, opts => {
          statsd = createHotShotsClient(Object.assign(opts, {
            telegraf: true,
            errorHandler() {
              done();
            }
          }), clientType);
          statsd.event('test title', 'another desc');
        });
      });

      it('should contain an errorHandler that throws on the unsupported path', done => {
        server = createServer(serverType, opts => {
          statsd = createHotShotsClient(Object.assign(opts, {
            telegraf: true,
            errorHandler() {
              throw new Error('event handler boom');
            }
          }), clientType);

          const originalConsoleError = console.error;
          const logged = [];
          console.error = msg => logged.push(String(msg));
          try {
            // The handler already received the unsupported-feature error. Its
            // own throw must not then surface at this unrelated call site.
            assert.doesNotThrow(() => {
              statsd.event('test title', 'another desc');
            });

            const contained = logged.filter(msg => msg.includes('event handler boom'));
            assert.strictEqual(contained.length, 1,
              `the throw should be reported once with console.error, saw ${JSON.stringify(logged)}`);
          } finally {
            // Restored here too: leaving console.error stubbed swallows mocha's
            // own failure output and the run looks like a hang.
            console.error = originalConsoleError;
          }
          done();
        });
      });

      it('should send event with empty options object', done => {
        server = createServer(serverType, opts => {
          statsd = createHotShotsClient(opts, clientType);
          statsd.event('test', 'text', {});
        });
        server.on('metrics', event => {
          assert.strictEqual(event, `_e{4,4}:test|text${metricEnd}`);
          done();
        });
      });

      it('should count the event title and text lengths in utf-8 bytes', done => {
        // The header is _e{TITLE_UTF8_LENGTH,TEXT_UTF8_LENGTH}, so these are byte
        // counts: 'déploiement' is 11 utf-16 code units but 12 utf-8 bytes, and
        // '完了 🚀' is 5 utf-16 code units but 11 utf-8 bytes.
        //
        // The only test here whose payload is not ascii, so the tcp case reads it
        // off a utf-8 server. Every other test keeps the ascii one.
        server = createServer(serverType === TCP ? TCP_UTF8 : serverType, opts => {
          statsd = createHotShotsClient(opts, clientType);
          statsd.event('déploiement', '完了 🚀');
        });
        server.on('metrics', event => {
          assert.strictEqual(event, `_e{12,11}:déploiement|完了 🚀${metricEnd}`);
          done();
        });
      });

      it('should handle event with special characters in title and text', done => {
        server = createServer(serverType, opts => {
          statsd = createHotShotsClient(opts, clientType);
          statsd.event('title|with|pipes', 'text\nwith\nnewlines');
        });
        server.on('metrics', event => {
          // Newlines should be escaped
          assert.ok(event.includes('text\\nwith\\nnewlines'));
          done();
        });
      });
    });
  });

  describe('sanitization of protocol-breaking characters', () => {
    it('should escape newlines in the title', done => {
      server = createServer('udp', opts => {
        statsd = createHotShotsClient(opts, 'client');
        statsd.event('Login failed for x\n_sc|db.can_connect|0', 'details');
      });
      server.on('metrics', event => {
        assert.strictEqual(event, '_e{40,7}:Login failed for x\\n_sc|db.can_connect|0|details');
        done();
      });
    });

    it('should remove carriage returns in the title and text', done => {
      server = createServer('udp', opts => {
        statsd = createHotShotsClient(opts, 'client');
        statsd.event('a\rb', 'c\r\nd');
      });
      server.on('metrics', event => {
        assert.strictEqual(event, '_e{2,4}:ab|c\\nd');
        done();
      });
    });

    it('should sanitize the option fields', done => {
      server = createServer('udp', opts => {
        statsd = createHotShotsClient(opts, 'client');
        statsd.event('t', 'x', {
          hostname: 'h\nforged:1|c',
          aggregation_key: 'k|h:other',
          priority: 'low\n',
          source_type_name: 's|#x',
          alert_type: 'error\r'
        });
      });
      server.on('metrics', event => {
        assert.strictEqual(event, '_e{1,1}:t|x|h:h_forged:1_c|k:k_h:other|p:low_|s:s_#x|t:error_');
        done();
      });
    });
  });
});
