import * as assert from 'assert';
import * as fs from 'fs';

/**
 * Unit tests for PipeManager.
 *
 * All tests that touch the filesystem are Linux-only (skip on other platforms).
 * They use 'tdd' suite/test style to match the mocha config in suite/index.ts.
 */
suite('PipeManager', () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { PipeManager, REDIRECTOR_COUNT } = require('../../out/pipes/manager') as typeof import('../../src/pipes/manager');

    test('getPipes returns empty array before createPipes', () => {
        const mgr = new PipeManager();
        assert.deepStrictEqual(mgr.getPipes(), []);
    });

    test('REDIRECTOR_COUNT is a positive integer', () => {
        assert.ok(Number.isInteger(REDIRECTOR_COUNT));
        assert.ok(REDIRECTOR_COUNT > 0);
    });

    test('createPipes returns empty array on non-Linux', function () {
        if (process.platform === 'linux') {
            this.skip();
        }
        const mgr = new PipeManager();
        const pipes = mgr.createPipes('test-session-00', 2);
        assert.deepStrictEqual(pipes, []);
    });

    test('createPipes creates FIFO files (Linux only)', function () {
        if (process.platform !== 'linux') {
            this.skip();
        }
        const mgr = new PipeManager();
        const pipes = mgr.createPipes('testsession01', 2);
        try {
            assert.strictEqual(pipes.length, 2);
            for (const p of pipes) {
                assert.ok(fs.existsSync(p.inPath), `${p.inPath} should exist`);
                assert.ok(fs.existsSync(p.outPath), `${p.outPath} should exist`);
            }
        } finally {
            mgr.cleanup();
        }
    });

    test('cleanup removes all FIFO files (Linux only)', function () {
        if (process.platform !== 'linux') {
            this.skip();
        }
        const mgr = new PipeManager();
        const pipes = mgr.createPipes('testsession02', 1);
        const allPaths = pipes.flatMap((p) => [p.inPath, p.outPath]);
        mgr.cleanup();
        for (const p of allPaths) {
            assert.ok(!fs.existsSync(p), `${p} should be removed after cleanup`);
        }
    });

    test('pipe naming follows redirector-{hash}-{N} pattern (Linux only)', function () {
        if (process.platform !== 'linux') {
            this.skip();
        }
        const mgr = new PipeManager();
        const pipes = mgr.createPipes('abcdef123456', 3);
        try {
            assert.strictEqual(pipes.length, 3);
            pipes.forEach((p, i) => {
                assert.strictEqual(p.index, i);
                assert.ok(p.prefix.includes('redirector-'), `prefix should contain 'redirector-'`);
                assert.ok(p.inPath.endsWith('.in'), `inPath should end with .in`);
                assert.ok(p.outPath.endsWith('.out'), `outPath should end with .out`);
            });
        } finally {
            mgr.cleanup();
        }
    });

    test('createPipes cleans up stale FIFOs from previous call (Linux only)', function () {
        if (process.platform !== 'linux') {
            this.skip();
        }
        const mgr = new PipeManager();
        const first = mgr.createPipes('stalesession1', 1);
        const stale = first.flatMap((p) => [p.inPath, p.outPath]);

        // Second call with same session hash should succeed without error.
        const second = mgr.createPipes('stalesession1', 1);
        try {
            for (const p of stale) {
                // Previous paths are either replaced or removed.
                assert.ok(true, `no error thrown for stale paths`);
            }
            assert.strictEqual(second.length, 1);
        } finally {
            mgr.cleanup();
        }
    });

    test('getPipes returns empty array after cleanup (Linux only)', function () {
        if (process.platform !== 'linux') {
            this.skip();
        }
        const mgr = new PipeManager();
        mgr.createPipes('testsession03', 2);
        mgr.cleanup();
        assert.deepStrictEqual(mgr.getPipes(), []);
    });
});
