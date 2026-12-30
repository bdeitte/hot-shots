const assert = require('assert');
const fs = require('fs');
const helpers = require('../lib/helpers');

describe('#helpersExtended', () => {
  describe('#formatDate', () => {
    it('should format Date object to seconds timestamp', () => {
      const date = new Date('2023-01-01T00:00:00.000Z');
      const result = helpers.formatDate(date);
      assert.strictEqual(result, 1672531200);
    });

    it('should format Date object with milliseconds to rounded seconds', () => {
      const date = new Date('2023-01-01T00:00:00.750Z');
      const result = helpers.formatDate(date);
      assert.strictEqual(result, 1672531201); // Should round up
    });

    it('should format number timestamp to integer', () => {
      const timestamp = 1672531200.5;
      const result = helpers.formatDate(timestamp);
      assert.strictEqual(result, 1672531201); // Should round up
    });

    it('should format Number object to integer', () => {
      const timestamp = Number(1672531200.7);
      const result = helpers.formatDate(timestamp);
      assert.strictEqual(result, 1672531201); // Should round up
    });

    it('should return undefined for invalid input', () => {
      const result = helpers.formatDate('invalid');
      assert.strictEqual(result, undefined);
    });

    it('should return undefined for null input', () => {
      const result = helpers.formatDate(null);
      assert.strictEqual(result, undefined);
    });

    it('should return undefined for undefined input', () => {
      const result = helpers.formatDate(undefined);
      assert.strictEqual(result, undefined);
    });
  });

  describe('#intToIP', () => {
    it('should convert integer to IP address', () => {
      // 192.168.1.1 = 0xC0A80101 = 3232235777
      const result = helpers.intToIP(3232235777);
      assert.strictEqual(result, '192.168.1.1');
    });

    it('should convert 0 to 0.0.0.0', () => {
      const result = helpers.intToIP(0);
      assert.strictEqual(result, '0.0.0.0');
    });

    it('should convert localhost IP', () => {
      // 127.0.0.1 = 0x7F000001 = 2130706433
      const result = helpers.intToIP(2130706433);
      assert.strictEqual(result, '127.0.0.1');
    });

    it('should convert max IP address', () => {
      // 255.255.255.255 = 0xFFFFFFFF = 4294967295
      const result = helpers.intToIP(4294967295);
      assert.strictEqual(result, '255.255.255.255');
    });

    it('should handle endianness correctly', () => {
      // Test specific byte ordering
      const result = helpers.intToIP(0x01020304);
      assert.strictEqual(result, '1.2.3.4');
    });
  });

  describe('#getDefaultRoute', () => {
    let originalReadFileSync;
    let originalConsoleError;
    let consoleErrorCalls;

    beforeEach(() => {
      originalReadFileSync = fs.readFileSync; // eslint-disable-line no-sync
      originalConsoleError = console.error;
      consoleErrorCalls = [];
      console.error = (...args) => {
        consoleErrorCalls.push(args);
      };
    });

    afterEach(() => {
      fs.readFileSync = originalReadFileSync; // eslint-disable-line no-sync
      console.error = originalConsoleError;
    });

    it('should return default route IP when /proc/net/route exists', () => {
      // Mock /proc/net/route content with default route (tab-separated)
      const mockRouteContent = 'Iface\tDestination\tGateway\tFlags\tRefCnt\tUse\tMetric\tMask\tMTU\tWindow\tIRTT\neth0\t00000000\t0100A8C0\t0003\t0\t0\t0\t00000000\t0\t0\t0\neth0\t0000A8C0\t00000000\t0001\t0\t0\t0\t0000FFFF\t0\t0\t0';

      fs.readFileSync = (path, encoding) => { // eslint-disable-line no-sync
        if (path === '/proc/net/route' && encoding === 'utf8') {
          return mockRouteContent;
        }
        return originalReadFileSync(path, encoding);
      };

      const result = helpers.getDefaultRoute();
      assert.strictEqual(result, '192.168.0.1'); // 0100A8C0 in little endian
    });

    it('should return null when no default route found', () => {
      // Mock /proc/net/route content without default route (tab-separated)
      const mockRouteContent = 'Iface\tDestination\tGateway\tFlags\tRefCnt\tUse\tMetric\tMask\tMTU\tWindow\tIRTT\neth0\t0000A8C0\t00000000\t0001\t0\t0\t0\t0000FFFF\t0\t0\t0';

      fs.readFileSync = (path, encoding) => { // eslint-disable-line no-sync
        if (path === '/proc/net/route' && encoding === 'utf8') {
          return mockRouteContent;
        }
        return originalReadFileSync(path, encoding);
      };

      const result = helpers.getDefaultRoute();
      assert.strictEqual(result, null);
    });

    it('should return null and log error when file cannot be read', () => {
      fs.readFileSync = (path, encoding) => { // eslint-disable-line no-sync
        if (path === '/proc/net/route') {
          throw new Error('Permission denied');
        }
        return originalReadFileSync(path, encoding);
      };

      const result = helpers.getDefaultRoute();
      assert.strictEqual(result, null);
      assert.strictEqual(consoleErrorCalls.length, 1);
      assert.strictEqual(consoleErrorCalls[0][0], 'Could not get default route from /proc/net/route');
    });

    it('should handle empty file', () => {
      fs.readFileSync = (path, encoding) => { // eslint-disable-line no-sync
        if (path === '/proc/net/route' && encoding === 'utf8') {
          return '';
        }
        return originalReadFileSync(path, encoding);
      };

      const result = helpers.getDefaultRoute();
      assert.strictEqual(result, null);
    });

    it('should handle malformed route file', () => {
      fs.readFileSync = (path, encoding) => { // eslint-disable-line no-sync
        if (path === '/proc/net/route' && encoding === 'utf8') {
          return 'malformed content';
        }
        return originalReadFileSync(path, encoding);
      };

      const result = helpers.getDefaultRoute();
      assert.strictEqual(result, null);
    });
  });

  describe('#sanitizeTags', () => {
    it('should sanitize tags for StatsD (default)', () => {
      const result = helpers.sanitizeTags('tag:with|special@chars,here');
      assert.strictEqual(result, 'tag_with_special_chars_here');
    });

    it('should sanitize tags for Telegraf', () => {
      const result = helpers.sanitizeTags('tag:with|special,chars', true);
      assert.strictEqual(result, 'tag_with_special_chars');
    });

    it('should handle non-string values', () => {
      const result = helpers.sanitizeTags(123);
      assert.strictEqual(result, '123');
    });

    it('should handle null values', () => {
      const result = helpers.sanitizeTags(null);
      assert.strictEqual(result, 'null');
    });

    it('should handle undefined values', () => {
      const result = helpers.sanitizeTags(undefined);
      assert.strictEqual(result, 'undefined');
    });

    it('should replace trailing backslash for Telegraf', () => {
      const result = helpers.sanitizeTags('bar\\', true);
      assert.strictEqual(result, 'bar_');
    });

    it('should not replace trailing backslash for StatsD (default)', () => {
      const result = helpers.sanitizeTags('bar\\');
      assert.strictEqual(result, 'bar\\');
    });

    it('should not replace backslashes in the middle for Telegraf', () => {
      const result = helpers.sanitizeTags('ba\\r', true);
      assert.strictEqual(result, 'ba\\r');
    });

    it('should handle multiple trailing backslashes for Telegraf', () => {
      const result = helpers.sanitizeTags('bar\\\\', true);
      assert.strictEqual(result, 'bar\\_');
    });

    it('should handle trailing backslash with other special chars for Telegraf', () => {
      const result = helpers.sanitizeTags('tag:with|chars\\', true);
      assert.strictEqual(result, 'tag_with_chars_');
    });

    it('should sanitize newlines for StatsD (default)', () => {
      const result = helpers.sanitizeTags('tag\nvalue');
      assert.strictEqual(result, 'tag_value');
    });

    it('should sanitize newlines for Telegraf', () => {
      const result = helpers.sanitizeTags('tag\nvalue', true);
      assert.strictEqual(result, 'tag_value');
    });

    it('should sanitize carriage returns for StatsD (default)', () => {
      const result = helpers.sanitizeTags('tag\rvalue');
      assert.strictEqual(result, 'tag_value');
    });

    it('should sanitize carriage returns for Telegraf', () => {
      const result = helpers.sanitizeTags('tag\rvalue', true);
      assert.strictEqual(result, 'tag_value');
    });

    it('should sanitize hash character for StatsD (default)', () => {
      const result = helpers.sanitizeTags('tag#value');
      assert.strictEqual(result, 'tag_value');
    });

    it('should not sanitize hash character for Telegraf', () => {
      const result = helpers.sanitizeTags('tag#value', true);
      assert.strictEqual(result, 'tag#value');
    });

    it('should sanitize multiple protocol-breaking characters', () => {
      const result = helpers.sanitizeTags('tag1,tag2,\ntag3#value');
      assert.strictEqual(result, 'tag1_tag2__tag3_value');
    });
  });

  describe('#sanitizeTagValue', () => {
    it('should not sanitize colons in tag values (they are valid)', () => {
      const result = helpers.sanitizeTagValue('https://example.com:8080');
      assert.strictEqual(result, 'https://example.com:8080');
    });

    it('should sanitize pipes in tag values', () => {
      const result = helpers.sanitizeTagValue('value|with|pipes');
      assert.strictEqual(result, 'value_with_pipes');
    });

    it('should sanitize newlines in tag values', () => {
      const result = helpers.sanitizeTagValue('value\nwith\nnewlines');
      assert.strictEqual(result, 'value_with_newlines');
    });

    it('should sanitize carriage returns in tag values', () => {
      const result = helpers.sanitizeTagValue('value\rwith\rcarriagereturns');
      assert.strictEqual(result, 'value_with_carriagereturns');
    });

    it('should sanitize commas in tag values', () => {
      const result = helpers.sanitizeTagValue('value,with,commas');
      assert.strictEqual(result, 'value_with_commas');
    });

    it('should sanitize hash in tag values for StatsD (default)', () => {
      const result = helpers.sanitizeTagValue('value#with#hash');
      assert.strictEqual(result, 'value_with_hash');
    });

    it('should not sanitize hash in tag values for Telegraf', () => {
      const result = helpers.sanitizeTagValue('value#with#hash', true);
      assert.strictEqual(result, 'value#with#hash');
    });

    it('should sanitize at sign in tag values for StatsD (default)', () => {
      const result = helpers.sanitizeTagValue('value@with@at');
      assert.strictEqual(result, 'value_with_at');
    });

    it('should not sanitize at sign in tag values for Telegraf', () => {
      const result = helpers.sanitizeTagValue('value@with@at', true);
      assert.strictEqual(result, 'value@with@at');
    });
  });

  describe('#sanitizeMetricName', () => {
    it('should sanitize colons in metric names', () => {
      const result = helpers.sanitizeMetricName('check:value');
      assert.strictEqual(result, 'check_value');
    });

    it('should sanitize pipes in metric names', () => {
      const result = helpers.sanitizeMetricName('check|value');
      assert.strictEqual(result, 'check_value');
    });

    it('should sanitize newlines in metric names', () => {
      const result = helpers.sanitizeMetricName('check\nvalue');
      assert.strictEqual(result, 'check_value');
    });

    it('should sanitize carriage returns in metric names', () => {
      const result = helpers.sanitizeMetricName('check\rvalue');
      assert.strictEqual(result, 'check_value');
    });

    it('should sanitize multiple protocol-breaking characters', () => {
      const result = helpers.sanitizeMetricName('check:11|g#this:out');
      assert.strictEqual(result, 'check_11_g#this_out');
    });

    it('should handle non-string values', () => {
      const result = helpers.sanitizeMetricName(123);
      assert.strictEqual(result, '123');
    });

    it('should handle null values', () => {
      const result = helpers.sanitizeMetricName(null);
      assert.strictEqual(result, 'null');
    });

    it('should handle undefined values', () => {
      const result = helpers.sanitizeMetricName(undefined);
      assert.strictEqual(result, 'undefined');
    });

    it('should preserve valid metric name characters', () => {
      const result = helpers.sanitizeMetricName('my.metric_name-123');
      assert.strictEqual(result, 'my.metric_name-123');
    });
  });

  describe('#overrideTags - exact results verification', () => {
    describe('Array child tags', () => {
      it('should return exact array when child overrides single parent tag', () => {
        const parent = ['env:prod', 'version:1.0'];
        const child = ['env:dev'];
        const result = helpers.overrideTags(parent, child);

        assert.deepStrictEqual(result, ['version:1.0', 'env:dev']);
      });

      it('should handle multiple values for same key in child array', () => {
        const parent = ['env:prod', 'service:api'];
        const child = ['env:dev', 'env:staging'];
        const result = helpers.overrideTags(parent, child);

        assert.deepStrictEqual(result, ['service:api', 'env:dev', 'env:staging']);
      });

      it('should preserve all parent tags when child has no matching keys', () => {
        const parent = ['env:prod', 'service:api'];
        const child = ['region:us-west', 'team:backend'];
        const result = helpers.overrideTags(parent, child);

        assert.deepStrictEqual(result, ['env:prod', 'service:api', 'region:us-west', 'team:backend']);
      });

      it('should handle tags without colons correctly', () => {
        const parent = ['env:prod', 'standalone'];
        const child = ['env:dev', 'another'];
        const result = helpers.overrideTags(parent, child);

        assert.deepStrictEqual(result, ['standalone', 'env:dev', 'another']);
      });

      it('should handle empty value after colon', () => {
        const parent = ['key:value', 'other:data'];
        const child = ['key:', 'another:'];
        const result = helpers.overrideTags(parent, child);

        assert.deepStrictEqual(result, ['other:data', 'key:', 'another:']);
      });

      it('should handle multiple colons in value', () => {
        const parent = ['url:http://old.com'];
        const child = ['url:https://new.com:8080'];
        const result = helpers.overrideTags(parent, child);

        assert.deepStrictEqual(result, ['url:https://new.com:8080']);
      });

      it('should handle complex override scenario with exact results', () => {
        const parent = ['app:web', 'env:prod', 'team:backend', 'feature:enabled'];
        const child = ['env:staging', 'team:frontend', 'region:eu-west'];
        const result = helpers.overrideTags(parent, child);

        assert.deepStrictEqual(result, ['app:web', 'feature:enabled', 'env:staging', 'team:frontend', 'region:eu-west']);
      });

      it('should handle non-string values in child array', () => {
        const parent = ['env:prod', 'version:1.0'];
        const child = [123, null, undefined, 'env:dev'];
        const result = helpers.overrideTags(parent, child);

        // Non-string values are converted to strings during sanitization
        assert.deepStrictEqual(result, ['version:1.0', 'env:dev', '123', 'null', 'undefined']);
      });

      it('should skip holes in sparse child arrays', () => {
        const parent = ['env:prod'];
        const child = ['a:1', 'removed:tag', 'b:2'];
        delete child[1];
        const result = helpers.overrideTags(parent, child);

        assert.deepStrictEqual(result, ['env:prod', 'a:1', 'b:2']);
      });

      it('should handle tags with colon as first character', () => {
        const parent = ['normal:tag'];
        const child = [':invalid', 'valid:tag'];
        const result = helpers.overrideTags(parent, child);

        // ':invalid' is sanitized to '_invalid' because leading colons are invalid in tags
        assert.deepStrictEqual(result, ['normal:tag', 'valid:tag', '_invalid']);
      });

      it('returns a different array instance when child is empty (no aliasing)', () => {
        const parent = ['env:prod', 'region:us-east'];
        const result = helpers.overrideTags(parent, []);

        assert.deepStrictEqual(result, parent);
        assert.notStrictEqual(result, parent,
          'empty-child fast path must not return the parent reference');
      });
    });

    describe('Object child tags', () => {
      it('should return exact array when child object overrides parent', () => {
        const parent = ['env:prod', 'version:1.0'];
        const child = { env: 'dev' };
        const result = helpers.overrideTags(parent, child);

        assert.deepStrictEqual(result, ['version:1.0', 'env:dev']);
      });

      it('should handle multiple keys in child object', () => {
        const parent = ['env:prod', 'service:api', 'region:us-east'];
        const child = { env: 'staging', region: 'eu-west' };
        const result = helpers.overrideTags(parent, child);

        assert.deepStrictEqual(result, ['service:api', 'env:staging', 'region:eu-west']);
      });

      it('should add new keys from child object', () => {
        const parent = ['env:prod'];
        const child = { team: 'frontend', region: 'us-west' };
        const result = helpers.overrideTags(parent, child);

        assert.deepStrictEqual(result, ['env:prod', 'team:frontend', 'region:us-west']);
      });

      it('should sanitize object keys and values', () => {
        const parent = ['env:prod'];
        const child = { 'key|with|pipes': 'value@with@ats' };
        const result = helpers.overrideTags(parent, child);

        assert.deepStrictEqual(result, ['env:prod', 'key_with_pipes:value_with_ats']);
      });

      it('should handle object with numeric and special values', () => {
        const parent = ['env:prod'];
        const child = { count: 123, enabled: true, disabled: false, empty: null };
        const result = helpers.overrideTags(parent, child);

        assert.deepStrictEqual(result, ['env:prod', 'count:123', 'enabled:true', 'disabled:false', 'empty:null']);
      });

      it('should handle empty object', () => {
        const parent = ['env:prod', 'version:1.0'];
        const child = {};
        const result = helpers.overrideTags(parent, child);

        assert.deepStrictEqual(result, ['env:prod', 'version:1.0']);
      });

      it('should handle complex object override scenario', () => {
        const parent = ['app:web', 'env:prod', 'team:backend', 'feature:enabled'];
        const child = { env: 'staging', team: 'frontend', region: 'eu-west' };
        const result = helpers.overrideTags(parent, child);

        assert.deepStrictEqual(result, ['app:web', 'feature:enabled', 'env:staging', 'team:frontend', 'region:eu-west']);
      });

      it('should handle telegraf mode sanitization', () => {
        const parent = ['env:prod'];
        const child = { 'key,with,commas': 'value,with,commas' };
        const result = helpers.overrideTags(parent, child, true);

        assert.deepStrictEqual(result, ['env:prod', 'key_with_commas:value_with_commas']);
      });

      it('returns a different array instance when child is an empty object (no aliasing)', () => {
        const parent = ['env:prod', 'region:us-east'];
        const result = helpers.overrideTags(parent, {});

        assert.deepStrictEqual(result, parent);
        assert.notStrictEqual(result, parent,
          'empty-object child fast path must not return the parent reference');
      });
    });

    [false, true].forEach(telegraf => {
      describe(telegraf ? 'Telegraf tag grouping' : 'StatsD tag grouping', () => {
        it('preserves grouped order for interleaved duplicates, bare tags and colon-containing values', () => {
          const parent = Object.freeze(['url:old', 'env:prod', 'service:api', 'url:older']);
          const child = Object.freeze([
            'url:https://example.com:8443/a', 'bare', 'env:dev',
            'url:', 'env:staging', 'url:https://example.com:443/b', ':leading'
          ]);

          const result = helpers.overrideTags(parent, child, telegraf);

          assert.deepStrictEqual(result, [
            'service:api',
            'url:https://example.com:8443/a', 'url:', 'url:https://example.com:443/b',
            'env:dev', 'env:staging', 'bare', '_leading'
          ]);
        });

        it('groups object keys that collide after sanitization without losing values', () => {
          const parent = Object.freeze(['key_:old', 'service:api']);
          const child = Object.freeze({
            'key|': 'https://example.com:8443/a|b',
            env: 'dev',
            'key,': '',
            'key_': 'second:value'
          });

          const result = helpers.overrideTags(parent, child, telegraf);

          assert.deepStrictEqual(result, [
            'service:api', 'key_:https://example.com:8443/a_b', 'key_:', 'key_:second:value', 'env:dev'
          ]);
        });
      });
    });

    describe('Mixed scenarios and edge cases', () => {
      it('should handle empty parent with array child', () => {
        const parent = [];
        const child = ['env:dev', 'region:us-west'];
        const result = helpers.overrideTags(parent, child);

        assert.deepStrictEqual(result, ['env:dev', 'region:us-west']);
      });

      it('should handle empty parent with object child', () => {
        const parent = [];
        const child = { env: 'dev', region: 'us-west' };
        const result = helpers.overrideTags(parent, child);

        assert.deepStrictEqual(result, ['env:dev', 'region:us-west']);
      });

      it('should handle parent with non-string values and array child', () => {
        const parent = ['env:prod', 123, null, undefined];
        const child = ['env:dev'];
        const result = helpers.overrideTags(parent, child);

        assert.deepStrictEqual(result, [123, null, undefined, 'env:dev']);
      });

      it('should handle parent with non-string values and object child', () => {
        const parent = ['env:prod', 123, null, undefined];
        const child = { env: 'dev' };
        const result = helpers.overrideTags(parent, child);

        assert.deepStrictEqual(result, [123, null, undefined, 'env:dev']);
      });

      it('should preserve order correctly with multiple overrides', () => {
        const parent = ['a:1', 'b:2', 'c:3', 'd:4'];
        const child = ['b:5', 'd:6', 'e:7'];
        const result = helpers.overrideTags(parent, child);

        assert.deepStrictEqual(result, ['a:1', 'c:3', 'b:5', 'd:6', 'e:7']);
      });

      it('should handle complete override of all parent tags', () => {
        const parent = ['env:prod', 'team:backend'];
        const child = ['env:dev', 'team:frontend'];
        const result = helpers.overrideTags(parent, child);

        assert.deepStrictEqual(result, ['env:dev', 'team:frontend']);
      });

      it('should handle array values in object child', () => {
        const parent = ['env:prod'];
        const child = { env: ['dev', 'staging'] };
        const result = helpers.overrideTags(parent, child);

        assert.deepStrictEqual(result, ['env:dev_staging']);
      });
    });
  });

  describe('#overrideTags edge cases', () => {
    it('should return parent tags when child is null', () => {
      const parent = ['parent:tag'];
      const result = helpers.overrideTags(parent, null);
      assert.strictEqual(result, parent);
    });

    it('should return parent tags when child is undefined', () => {
      const parent = ['parent:tag'];
      const result = helpers.overrideTags(parent, undefined);
      assert.strictEqual(result, parent);
    });

    it('should handle tags without colons', () => {
      const parent = ['env:prod', 'standalone'];
      const child = ['env:dev', 'another'];
      const result = helpers.overrideTags(parent, child);

      assert(result.includes('standalone'));
      assert(result.includes('another'));
      assert(result.includes('env:dev'));
      // env:prod should be removed because child overrides the 'env' key
      assert(!result.includes('env:prod'));
    });

    it('should handle object tags with multiple values for same key', () => {
      const parent = ['env:prod', 'version:1.0'];
      const child = { env: 'staging' };
      const result = helpers.overrideTags(parent, child);

      // Object tags get formatted as key:value
      assert(result.includes('env:staging'));
      assert(result.includes('version:1.0'));
      assert(!result.includes('env:prod'));
    });

    it('should handle empty parent array', () => {
      const parent = [];
      const child = ['child:tag'];
      const result = helpers.overrideTags(parent, child);

      assert.strictEqual(result.length, 1);
      assert(result.includes('child:tag'));
    });

    it('should handle tags with colon as first character', () => {
      const parent = ['normal:tag'];
      const child = [':invalid', 'valid:tag'];
      const result = helpers.overrideTags(parent, child);

      // ':invalid' is sanitized to '_invalid' because leading colons are invalid
      assert(result.includes('_invalid'));
      assert(result.includes('valid:tag'));
      // normal:tag should remain because child doesn't override 'normal' key
      assert(result.includes('normal:tag'));
    });

    it('should handle duplicate keys in child array tags', () => {
      const parent = ['env:prod', 'service:api'];
      const child = ['env:dev', 'env:staging', 'region:us-west'];
      const result = helpers.overrideTags(parent, child);

      // Both env values from child should be present
      assert(result.includes('env:dev'));
      assert(result.includes('env:staging'));
      assert(result.includes('region:us-west'));
      assert(result.includes('service:api'));
      assert(!result.includes('env:prod'));
    });

    it('should handle empty child array', () => {
      const parent = ['env:prod', 'version:1.0'];
      const child = [];
      const result = helpers.overrideTags(parent, child);

      assert.strictEqual(result.length, 2);
      assert(result.includes('env:prod'));
      assert(result.includes('version:1.0'));
    });

    it('should handle empty child object', () => {
      const parent = ['env:prod', 'version:1.0'];
      const child = {};
      const result = helpers.overrideTags(parent, child);

      assert.strictEqual(result.length, 2);
      assert(result.includes('env:prod'));
      assert(result.includes('version:1.0'));
    });

    it('should sanitize object keys and values', () => {
      const parent = ['env:prod'];
      const child = { 'key|with|pipes': 'value@with@ats', 'env': 'dev' };
      const result = helpers.overrideTags(parent, child);

      // Keys and values should be sanitized
      assert(result.includes('key_with_pipes:value_with_ats'));
      assert(result.includes('env:dev'));
      assert(!result.includes('env:prod'));
    });

    it('should handle tags with multiple colons', () => {
      const parent = ['url:http://example.com'];
      const child = ['url:https://newsite.com:8080', 'path:/api/v2'];
      const result = helpers.overrideTags(parent, child);

      // Only first colon is used as separator
      assert(result.includes('url:https://newsite.com:8080'));
      assert(result.includes('path:/api/v2'));
      assert(!result.includes('url:http://example.com'));
    });

    it('should handle tags with empty values', () => {
      const parent = ['key:value'];
      const child = ['key:', 'another:'];
      const result = helpers.overrideTags(parent, child);

      assert(result.includes('key:'));
      assert(result.includes('another:'));
      assert(!result.includes('key:value'));
    });

    it('should handle telegraf mode for sanitization', () => {
      const parent = ['env:prod'];
      const child = { 'key,with,commas': 'value,with,commas' };
      const telegraf = true;
      const result = helpers.overrideTags(parent, child, telegraf);

      // Telegraf mode should sanitize differently
      assert(result.includes('key_with_commas:value_with_commas'));
      assert(result.includes('env:prod'));
    });

    it('should preserve parent tags that are not overridden', () => {
      const parent = ['env:prod', 'service:api', 'version:1.0', 'region:us-east'];
      const child = ['env:dev', 'region:us-west'];
      const result = helpers.overrideTags(parent, child);

      assert(result.includes('env:dev'));
      assert(result.includes('region:us-west'));
      assert(result.includes('service:api'));
      assert(result.includes('version:1.0'));
      assert(!result.includes('env:prod'));
      assert(!result.includes('region:us-east'));
    });

    it('should handle mixed array and object child scenarios', () => {
      const parent = ['env:prod', 'standalone'];
      const child = { 'env': ['dev', 'staging'] }; // Object with array value
      const result = helpers.overrideTags(parent, child);

      // Should handle array values in object
      assert(result.includes('env:dev,staging') || result.includes('env:dev_staging'));
      assert(result.includes('standalone'));
      assert(!result.includes('env:prod'));
    });

    it('should handle parent with non-string values', () => {
      const parent = ['env:prod', 123, null, undefined];
      const child = ['env:dev'];
      const result = helpers.overrideTags(parent, child);

      // Non-string parent values should be preserved
      assert(result.includes('env:dev'));
      assert(result.includes(123));
      assert(result.includes(null));
      assert(result.includes(undefined));
      assert(!result.includes('env:prod'));
    });

    it('should handle complex nested override scenario', () => {
      const parent = ['app:web', 'env:prod', 'team:backend', 'feature:enabled'];
      const child = { 'env': 'staging', 'team': 'frontend', 'region': 'eu-west' };
      const result = helpers.overrideTags(parent, child);

      assert(result.includes('app:web'));
      assert(result.includes('env:staging'));
      assert(result.includes('team:frontend'));
      assert(result.includes('feature:enabled'));
      assert(result.includes('region:eu-west'));
      assert(!result.includes('env:prod'));
      assert(!result.includes('team:backend'));
    });
  });

  describe('#parseDogstatsdUrl', () => {
    it('should parse udp url with port', () => {
      assert.deepStrictEqual(helpers.parseDogstatsdUrl('udp://host:9125'), {
        protocol: 'udp', host: 'host', port: 9125,
      });
    });

    it('should default the port to 8125 for a udp url without a port', () => {
      assert.deepStrictEqual(helpers.parseDogstatsdUrl('udp://host'), {
        protocol: 'udp', host: 'host', port: 8125,
      });
    });

    it('should parse bracketed IPv6 udp url with port', () => {
      assert.deepStrictEqual(helpers.parseDogstatsdUrl('udp://[::1]:9125'), {
        protocol: 'udp', host: '::1', port: 9125,
      });
    });

    it('should parse bare IPv6 udp url as host with default port', () => {
      assert.deepStrictEqual(helpers.parseDogstatsdUrl('udp://::1'), {
        protocol: 'udp', host: '::1', port: 8125,
      });
    });

    it('should parse unixgram url path', () => {
      assert.deepStrictEqual(helpers.parseDogstatsdUrl('unixgram:///var/run/dsd.socket'), {
        protocol: 'uds', path: '/var/run/dsd.socket',
      });
    });

    it('should parse unix url path', () => {
      assert.deepStrictEqual(helpers.parseDogstatsdUrl('unix:///var/run/dsd.socket'), {
        protocol: 'uds', path: '/var/run/dsd.socket',
      });
    });

    it('should return null for empty host', () => {
      assert.strictEqual(helpers.parseDogstatsdUrl('udp://'), null);
    });

    it('should return null for bad port', () => {
      assert.strictEqual(helpers.parseDogstatsdUrl('udp://host:99999'), null);
    });

    it('should return null for malformed port', () => {
      assert.strictEqual(helpers.parseDogstatsdUrl('udp://host:123abc'), null);
    });

    it('should return null for unknown scheme', () => {
      assert.strictEqual(helpers.parseDogstatsdUrl('http://host:9125'), null);
    });

    it('should return null for unixstream scheme', () => {
      assert.strictEqual(helpers.parseDogstatsdUrl('unixstream:///var/run/dsd.socket'), null);
    });

    it('should return null for empty unix path', () => {
      assert.strictEqual(helpers.parseDogstatsdUrl('unix://'), null);
    });

    it('should return null for port 0', () => {
      assert.strictEqual(helpers.parseDogstatsdUrl('udp://host:0'), null);
    });

    it('should parse bracketed IPv6 udp url without port using the default port', () => {
      assert.deepStrictEqual(helpers.parseDogstatsdUrl('udp://[::1]'), {
        protocol: 'udp', host: '::1', port: 8125,
      });
    });
  });

  describe('#getDogstatsdEnvTransport', () => {
    let originalConsoleError;
    const savedEnv = {};
    const ENV_VARS = ['DD_DOGSTATSD_URL', 'DD_DOGSTATSD_SOCKET'];

    beforeEach(() => {
      originalConsoleError = console.error;
      console.error = () => { /* suppress expected parse warnings */ };
      ENV_VARS.forEach(name => {
        savedEnv[name] = process.env[name];
        delete process.env[name];
      });
    });

    afterEach(() => {
      console.error = originalConsoleError;
      ENV_VARS.forEach(name => {
        if (savedEnv[name] === undefined) {
          delete process.env[name];
        } else {
          process.env[name] = savedEnv[name];
        }
      });
    });

    it('should return null when neither env var is set', () => {
      assert.strictEqual(helpers.getDogstatsdEnvTransport(), null);
    });

    it('should parse a valid DD_DOGSTATSD_URL', () => {
      process.env.DD_DOGSTATSD_URL = 'udp://host:9125';
      assert.deepStrictEqual(helpers.getDogstatsdEnvTransport(), {
        protocol: 'udp', host: 'host', port: 9125,
      });
    });

    it('should use DD_DOGSTATSD_SOCKET when no url is set', () => {
      process.env.DD_DOGSTATSD_SOCKET = '/var/run/datadog/dsd.socket';
      assert.deepStrictEqual(helpers.getDogstatsdEnvTransport(), {
        protocol: 'uds', path: '/var/run/datadog/dsd.socket',
      });
    });

    it('should trim surrounding whitespace from DD_DOGSTATSD_SOCKET', () => {
      process.env.DD_DOGSTATSD_SOCKET = '  /var/run/datadog/dsd.socket  ';
      assert.deepStrictEqual(helpers.getDogstatsdEnvTransport(), {
        protocol: 'uds', path: '/var/run/datadog/dsd.socket',
      });
    });

    it('should return null for a whitespace-only DD_DOGSTATSD_SOCKET', () => {
      process.env.DD_DOGSTATSD_SOCKET = '   ';
      assert.strictEqual(helpers.getDogstatsdEnvTransport(), null);
    });

    it('should fall back to DD_DOGSTATSD_SOCKET when DD_DOGSTATSD_URL is invalid', () => {
      process.env.DD_DOGSTATSD_URL = 'unixstream:///var/run/datadog/dsd.socket';
      process.env.DD_DOGSTATSD_SOCKET = '/var/run/datadog/dsd.socket';
      assert.deepStrictEqual(helpers.getDogstatsdEnvTransport(), {
        protocol: 'uds', path: '/var/run/datadog/dsd.socket',
      });
    });

    it('should return null when DD_DOGSTATSD_URL is invalid and no socket is set', () => {
      process.env.DD_DOGSTATSD_URL = 'unixstream:///var/run/datadog/dsd.socket';
      assert.strictEqual(helpers.getDogstatsdEnvTransport(), null);
    });
  });
});
