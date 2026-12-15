'use strict';

/**
 * Live tests for pool hooks and limits (roadmap E8):
 *   - async `onConnect(db)` init hook (pg 8.20)
 *   - `queueTimeoutMillis` checkout wait limit (Postgres.js `queue_timeout`)
 *   - `allowExitOnIdle` idle socket unref (`pg` `allowExitOnIdle`)
 */

const assert = require('assert');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

const Firebird = require('../lib');
const Config = require('./config');

const dbPath = path.join(
    process.env.FIREBIRD_DATA || Config.testDir,
    'test-pool-hooks-' + Date.now() + '-' + crypto.randomBytes(4).toString('hex') + '.fdb'
);
const options = Config.extends(Config.default, { database: dbPath });

const GET_CTX = "SELECT RDB$GET_CONTEXT('USER_SESSION', 'E8_HOOK') AS V FROM RDB$DATABASE";

function fromCallback(executor) {
    return new Promise((resolve, reject) => {
        executor((err, result) => (err ? reject(err) : resolve(result)));
    });
}

describe('pool hooks and limits (E8 live)', function () {
    let pool;

    beforeAll(async function () {
        const db = await fromCallback((cb) => Firebird.attachOrCreate(options, cb));
        await fromCallback((cb) => db.detach(cb));
    });

    afterEach(async function () {
        if (pool) await pool.destroyAsync();
        pool = null;
    });

    afterAll(async function () {
        await fromCallback((cb) => Firebird.drop(options, cb));
    });

    it('onConnect initializes each physical connection once before checkout', async function () {
        let hookCalls = 0;
        pool = Firebird.pool(2, {
            ...options,
            onConnect: async (db) => {
                hookCalls++;
                await db.queryAsync(
                    "SELECT RDB$SET_CONTEXT('USER_SESSION', 'E8_HOOK', ?) AS R FROM RDB$DATABASE",
                    ['conn-' + hookCalls]
                );
            },
        });

        const first = await pool.getAsync();
        assert.strictEqual(hookCalls, 1);
        assert.strictEqual((await first.queryAsync(GET_CTX))[0].v, 'conn-1');
        await first.detachAsync();

        // Reusing the idle connection keeps the initialized session without calling onConnect again
        const second = await pool.getAsync();
        assert.strictEqual(hookCalls, 1);
        assert.strictEqual((await second.queryAsync(GET_CTX))[0].v, 'conn-1');
        await second.detachAsync();
    });

    it('a rejecting onConnect fails checkout and closes the server attachment', async function () {
        const admin = await Firebird.attachAsync(options);
        try {
            const before = (await admin.queryAsync('SELECT COUNT(*) AS N FROM MON$ATTACHMENTS'))[0].n;

            let shouldFail = true;
            pool = Firebird.pool(1, {
                ...options,
                onConnect: async (db) => {
                    if (shouldFail) {
                        await db.queryAsync('SELECT * FROM E8_NO_SUCH_TABLE');
                    }
                    await db.queryAsync(
                        "SELECT RDB$SET_CONTEXT('USER_SESSION', 'E8_HOOK', 'ready') AS R FROM RDB$DATABASE"
                    );
                },
            });

            await assert.rejects(pool.getAsync(), /E8_NO_SUCH_TABLE/);
            assert.strictEqual(pool.totalCount, 0);
            assert.strictEqual(pool.activeCount, 0);

            // Give op_detach a brief moment to settle on the server
            await new Promise((r) => setTimeout(r, 80));
            const afterFail = (await admin.queryAsync('SELECT COUNT(*) AS N FROM MON$ATTACHMENTS'))[0].n;
            assert.strictEqual(Number(afterFail), Number(before), 'failed attachment must not leak on server');

            // Subsequent checkout succeeds once onConnect resolves
            shouldFail = false;
            const db = await pool.getAsync();
            assert.strictEqual((await db.queryAsync(GET_CTX))[0].v, 'ready');
            await db.detachAsync();
        } finally {
            await admin.detachAsync();
        }
    });

    it('queueTimeoutMillis fails a waiting checkout with FIREBIRD_QUEUE_TIMEOUT', async function () {
        pool = Firebird.pool(1, { ...options, queueTimeoutMillis: 80 });
        const held = await pool.getAsync();

        await assert.rejects(
            pool.getAsync(),
            (err) => err && err.code === 'FIREBIRD_QUEUE_TIMEOUT'
        );
        assert.strictEqual(pool.waitingCount, 0);

        await held.detachAsync();
        const reused = await pool.getAsync();
        assert.strictEqual(reused, held);
        await reused.detachAsync();
    });

    it('allowExitOnIdle lets a live pooled script exit without pool.destroy()', async function () {
        const libIndex = path.resolve(__dirname, '../lib/index.js');
        const script = `
            const Firebird = require(${JSON.stringify(libIndex)});
            const pool = Firebird.pool(2, ${JSON.stringify({ ...options, allowExitOnIdle: true })});
            pool.withConnection((db) => db.queryAsync('SELECT 1 AS N FROM RDB$DATABASE'))
                .then((rows) => {
                    if (Number(rows[0].n ?? rows[0].N) !== 1) process.exit(2);
                })
                .catch((err) => {
                    console.error(err);
                    process.exit(1);
                });
        `;

        const code = await new Promise((resolve, reject) => {
            const child = spawn(process.execPath, ['-e', script], { stdio: 'pipe' });
            let stderr = '';
            child.stderr.on('data', (d) => { stderr += d; });
            const timer = setTimeout(() => {
                child.kill('SIGKILL');
                reject(new Error('Child process did not exit while pool was idle. stderr=' + stderr));
            }, 4000);
            child.on('exit', (exitCode) => {
                clearTimeout(timer);
                if (exitCode !== 0) {
                    reject(new Error('Child exited with code ' + exitCode + ': ' + stderr));
                } else {
                    resolve(exitCode);
                }
            });
        });

        assert.strictEqual(code, 0);
    });
});
