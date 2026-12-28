'use strict';

/* eslint-disable no-sync */
const assert = require('assert');
const path = require('path');
const fs = require('fs');
const { execFileSync } = require('child_process');
const os = require('os');

const projectRoot = path.join(__dirname, '..');

describe('#typescript', function () {
  // Each test shells out to tsc, which on Windows CI runners can take ~4s per
  // compilation (vs ~1-2s on macOS/Linux). The default 5s mocha timeout leaves
  // no headroom under load, so give the whole suite a much larger budget.
  this.timeout(30000); // eslint-disable-line no-invalid-this

  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hot-shots-ts-'));

    // Create node_modules with hot-shots pointing to project root
    const nmDir = path.join(tmpDir, 'node_modules');
    fs.mkdirSync(nmDir);
    fs.symlinkSync(projectRoot, path.join(nmDir, 'hot-shots'), 'junction');

    // Symlink @types/node so tsc can resolve built-in modules
    const typesDir = path.join(nmDir, '@types');
    const srcTypesDir = path.join(projectRoot, 'node_modules', '@types');
    if (fs.existsSync(srcTypesDir)) {
      fs.symlinkSync(srcTypesDir, typesDir, 'junction');
    }
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  /**
   * Run the TypeScript compiler against a temp directory.
   * @param {object} tsconfig
   * @param {string} code
   */
  function compileTs(tsconfig, code) {
    fs.writeFileSync(
      path.join(tmpDir, 'tsconfig.json'),
      JSON.stringify(tsconfig, null, 2)
    );
    fs.writeFileSync(path.join(tmpDir, 'test.ts'), code);

    const tscPath = path.join(projectRoot, 'node_modules', 'typescript', 'bin', 'tsc');
    try {
      execFileSync(process.execPath, [tscPath, '--noEmit'], { cwd: tmpDir, encoding: 'utf8', stdio: 'pipe' });
    }
    catch (err) {
      const output = (err.stdout || '') + (err.stderr || '');
      assert.fail(`TypeScript compilation failed:\n${output}`);
    }
  }

  it('should compile named import with moduleResolution NodeNext (ESM)', () => {
    fs.writeFileSync(path.join(tmpDir, 'package.json'), JSON.stringify({ type: 'module' }));
    compileTs(
      {
        compilerOptions: {
          target: 'esnext',
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          strict: true,
          noEmit: true,
        },
      },
      [
        'import { StatsD } from \'hot-shots\';',
        'const client = new StatsD({ mock: true });',
        'client.increment(\'test\');',
        'client.close();',
      ].join('\n')
    );
  });

  it('should compile default import with moduleResolution NodeNext (ESM)', () => {
    fs.writeFileSync(path.join(tmpDir, 'package.json'), JSON.stringify({ type: 'module' }));
    compileTs(
      {
        compilerOptions: {
          target: 'esnext',
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          strict: true,
          noEmit: true,
        },
      },
      [
        'import HotShots from \'hot-shots\';',
        'const client = new HotShots({ mock: true });',
        'client.increment(\'test\');',
        'client.close();',
      ].join('\n')
    );
  });

  it('should compile both import styles with moduleResolution NodeNext (ESM)', () => {
    fs.writeFileSync(path.join(tmpDir, 'package.json'), JSON.stringify({ type: 'module' }));
    compileTs(
      {
        compilerOptions: {
          target: 'esnext',
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          strict: true,
          noEmit: true,
        },
      },
      [
        'import HotShots, { StatsD } from \'hot-shots\';',
        'const client = new HotShots({ mock: true });',
        'const client2 = new StatsD({ mock: true });',
        'client.increment(\'test\');',
        'client2.increment(\'test\');',
        'client.close();',
        'client2.close();',
      ].join('\n')
    );
  });

  it('should compile with moduleResolution node (CJS)', () => {
    compileTs(
      {
        compilerOptions: {
          target: 'es2020',
          module: 'commonjs',
          moduleResolution: 'node',
          strict: true,
          esModuleInterop: true,
          noEmit: true,
        },
      },
      [
        'import HotShots from \'hot-shots\';',
        'import { StatsD } from \'hot-shots\';',
        'const client = new HotShots({ mock: true });',
        'const client2 = new StatsD({ mock: true });',
        'client.increment(\'test\');',
        'client2.increment(\'test\');',
        'client.close();',
        'client2.close();',
      ].join('\n')
    );
  });

  it('should compile with moduleResolution NodeNext (CJS)', () => {
    compileTs(
      {
        compilerOptions: {
          target: 'es2020',
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          strict: true,
          noEmit: true,
        },
      },
      [
        'import HotShots from \'hot-shots\';',
        'import { StatsD } from \'hot-shots\';',
        'const client = new HotShots({ mock: true });',
        'const client2 = new StatsD({ mock: true });',
        'client.increment(\'test\');',
        'client2.increment(\'test\');',
        'client.close();',
        'client2.close();',
      ].join('\n')
    );
  });

  it('should compile with strict tsconfig matching issue #316', () => {
    fs.writeFileSync(path.join(tmpDir, 'package.json'), JSON.stringify({ type: 'module' }));
    compileTs(
      {
        compilerOptions: {
          target: 'esnext',
          lib: ['DOM', 'ESNext'],
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          strict: true,
          allowSyntheticDefaultImports: true,
          forceConsistentCasingInFileNames: true,
          noImplicitOverride: true,
          noImplicitReturns: true,
          noFallthroughCasesInSwitch: true,
          isolatedModules: true,
          noEmit: true,
        },
      },
      [
        'import HotShots, { StatsD } from \'hot-shots\';',
        'const client = new HotShots({ mock: true });',
        'const client2 = new StatsD({ mock: true });',
        'client.increment(\'test\');',
        'client2.increment(\'test\');',
        'client.close();',
        'client2.close();',
      ].join('\n')
    );
  });

  // types.d.mts re-exports an explicit list, so a type added to types.d.ts is
  // reachable through the `require` condition while the `import` one still
  // rejects it. SendError shipped that way once. Both conditions are covered
  // below so the two entry points cannot drift apart again.
  it('should compile a SendError import with moduleResolution NodeNext (ESM)', () => {
    fs.writeFileSync(path.join(tmpDir, 'package.json'), JSON.stringify({ type: 'module' }));
    compileTs(
      {
        compilerOptions: {
          target: 'esnext',
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          strict: true,
          noEmit: true,
        },
      },
      [
        'import { SendError, StatsD } from \'hot-shots\';',
        'const handler = (err: SendError): void => {',
        '  if (err.hotShotsCode === \'HOTSHOTS_SOCKET_NOT_CREATED\' || err.code === \'ENOTFOUND\') {',
        '    console.error(err.message);',
        '  }',
        '};',
        'const client = new StatsD({ mock: true, errorHandler: handler });',
        'client.increment(\'test\', 1, (error?: SendError) => { void error; });',
        'client.close();',
      ].join('\n')
    );
  });

  it('should compile a SendError import with moduleResolution NodeNext (CJS)', () => {
    compileTs(
      {
        compilerOptions: {
          target: 'es2020',
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          strict: true,
          noEmit: true,
        },
      },
      [
        'import { SendError, StatsD } from \'hot-shots\';',
        'const handler = (err: SendError): void => {',
        '  if (err.hotShotsCode === \'HOTSHOTS_SOCKET_NOT_CREATED\' || err.code === \'ENOTFOUND\') {',
        '    console.error(err.message);',
        '  }',
        '};',
        'const client = new StatsD({ mock: true, errorHandler: handler });',
        'client.increment(\'test\', 1, (error?: SendError) => { void error; });',
        'client.close();',
      ].join('\n')
    );
  });

  // unix-dgram reports numeric codes: 1 for congestion, and negative errnos.
  it('should compile a SendError handler matching a numeric uds error code', () => {
    compileTs(
      {
        compilerOptions: {
          target: 'es2020',
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          strict: true,
          noEmit: true,
        },
      },
      [
        'import { SendError, StatsD } from \'hot-shots\';',
        'const handler = (err: SendError): void => {',
        '  if (err.code === 1) {',
        '    console.error(\'uds receiver congested\');',
        '  }',
        '};',
        'const client = new StatsD({ mock: true, errorHandler: handler });',
        'client.close();',
      ].join('\n')
    );
  });

  // Widening errorHandler and StatsCb from Error to SendError must stay
  // backwards compatible: a handler a caller already declared with plain Error
  // is still assignable, since parameters are contravariant.
  it('should still accept an errorHandler and callback declared with plain Error', () => {
    fs.writeFileSync(path.join(tmpDir, 'package.json'), JSON.stringify({ type: 'module' }));
    compileTs(
      {
        compilerOptions: {
          target: 'esnext',
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          strict: true,
          noEmit: true,
        },
      },
      [
        'import { StatsD } from \'hot-shots\';',
        'const legacyHandler = (err: Error): void => { console.error(err.message); };',
        'const client = new StatsD({ mock: true, errorHandler: legacyHandler });',
        'client.increment(\'test\', 1, (error?: Error) => { void error; });',
        'client.close();',
      ].join('\n')
    );
  });

  // ErrnoException is the usual way to read `code` with no SendError type, and
  // declares it as a string.
  it('should still accept an errorHandler and callback declared with NodeJS.ErrnoException', () => {
    compileTs(
      {
        compilerOptions: {
          target: 'es2020',
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          strict: true,
          noEmit: true,
          types: ['node'],
        },
      },
      [
        'import { StatsD } from \'hot-shots\';',
        'const legacyHandler = (err: NodeJS.ErrnoException): void => { console.error(err.code); };',
        'const client = new StatsD({ mock: true, errorHandler: legacyHandler });',
        'client.errorHandler = legacyHandler;',
        'client.childClient({ errorHandler: legacyHandler });',
        'client.increment(\'test\', 1, (error?: NodeJS.ErrnoException) => { void error; });',
        'client.close();',
      ].join('\n')
    );
  });

  it('should require narrowing the code of a SendError before using it as a string', () => {
    compileTs(
      {
        compilerOptions: {
          target: 'es2020',
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          strict: true,
          noEmit: true,
        },
      },
      [
        'import { StatsD } from \'hot-shots\';',
        // The parameters are left untyped, so this also checks they are inferred.
        'const client = new StatsD({ mock: true, errorHandler: err => {',
        '  // @ts-expect-error code can be undefined',
        '  err.code.toUpperCase();',
        '  if (err.code) {',
        '    // @ts-expect-error code can be a number',
        '    err.code.toUpperCase();',
        '  }',
        '  if (typeof err.code === \'string\') {',
        '    err.code.toUpperCase();',
        '  }',
        '} });',
        'client.increment(\'test\', 1, error => {',
        '  // @ts-expect-error code can be a number',
        '  if (error && error.code) { error.code.toUpperCase(); }',
        '});',
        'client.close();',
      ].join('\n')
    );
  });

  it('should compile assigning a SendError errorHandler after construction (ESM)', () => {
    fs.writeFileSync(path.join(tmpDir, 'package.json'), JSON.stringify({ type: 'module' }));
    compileTs(
      {
        compilerOptions: {
          target: 'esnext',
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          strict: true,
          noEmit: true,
        },
      },
      [
        'import { StatsD, SendError } from \'hot-shots\';',
        'const client = new StatsD({ mock: true });',
        'client.errorHandler = (err: SendError): void => { console.error(err.hotShotsCode); };',
        'client.errorHandler = undefined;',
        'client.close();',
      ].join('\n')
    );
  });

  it('should compile assigning and clearing errorHandler after construction', () => {
    compileTs(
      {
        compilerOptions: {
          target: 'es2020',
          module: 'commonjs',
          moduleResolution: 'node',
          strict: true,
          // Rejects assigning undefined to an optional property unless its type
          // includes undefined, and clearing the handler is supported.
          exactOptionalPropertyTypes: true,
          esModuleInterop: true,
          noEmit: true,
        },
      },
      [
        'import { StatsD } from \'hot-shots\';',
        'const client = new StatsD({ mock: true });',
        'client.errorHandler = (err: Error) => { console.error(err.message); };',
        'const child = client.childClient({});',
        'child.errorHandler = undefined;',
        'child.errorHandler = null;',
        'const nullChild = client.childClient({ errorHandler: null });',
        'nullChild.close();',
        'const nullClient = new StatsD({ mock: true, errorHandler: null });',
        'nullClient.close();',

        'client.errorHandler = undefined;',
        'client.close();',
      ].join('\n')
    );
  });
});
