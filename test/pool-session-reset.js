'use strict';

/**
 * Live tests for session reset on release (roadmap E4, mysql2's
 * COM_RESET_CONNECTION): db.resetSession() runs ALTER SESSION RESET on
 * Firebird 4+, and the pool's resetOnRelease option runs it on every
 * connection returned to the pool before anyone can borrow it again.
 */

const assert = require('assert');
const path = require('path');
const crypto = require('crypto');

const Firebird = require('../lib');
const Const = require('../lib/wire/const');
const Config = require('./config');

const dbPath = path.join(
    process.env.FIREBIRD_DATA || Config.testDir,
    'test-reset-' + Date.now() + '-' + crypto.randomBytes(4).toString('hex') + '.fdb'
);
const options = Config.extends(Config.default, { database: dbPath });

const SET_VAR = "SELECT RDB$SET_CONTEXT('USER_SESSION', 'E4', 'dirty') AS R FROM RDB$DATABASE";
const GET_VAR = "SELECT RDB$GET_CONTEXT('USER_SESSION', 'E4') AS V FROM RDB$DATABASE";

function fromCallback(executor) {
    return new Promise((resolve, reject) => {
        executor((err, result) => err ? reject(err) : resolve(result));
    });
}

/** Release db to the pool and wait until the pool has settled it. */
function releaseAndSettle(pool, db, event) {
    return new Promise((resolve) => {
        pool.once(event || 'release', () => resolve());
        db.detach();
    });
}

describe('session reset (ALTER SESSION RESET)', function () {
    let supported = false;

    beforeAll(async function () {
        const db = await fromCallback(cb => Firebird.attachOrCreate(options, cb));
        supported = db.connection.accept.protocolVersion >= Const.PROTOCOL_VERSION16;
        if (supported) {
            await db.queryAsync('CREATE GLOBAL TEMPORARY TABLE E4_GTT (ID INT) ON COMMIT PRESERVE ROWS');
        }
        await fromCallback(cb => db.detach(cb));
    });

    afterAll(async function () {
        await fromCallback(cb => Firebird.drop(options, cb));
    });

    it('db.resetSession() clears context variables and GTT rows', async function (ctx) {
        const db = await fromCallback(cb => Firebird.attach(options, cb));
        try {
            if (!supported) {
                // Firebird 3: no round trip, reports that nothing was reset
                assert.strictEqual(await db.resetSessionAsync(), false);
                return ctx.skip();
            }
            await db.queryAsync(SET_VAR);
            await db.queryAsync('INSERT INTO E4_GTT (ID) VALUES (1)');

            assert.strictEqual(await db.resetSessionAsync(), true);

            assert.strictEqual((await db.queryAsync(GET_VAR))[0].v, null);
            assert.strictEqual((await db.queryAsync('SELECT COUNT(*) AS N FROM E4_GTT'))[0].n, 0);
        } finally {
            await fromCallback(cb => db.detach(cb));
        }
    });

    it('db.resetSession() fails while a transaction is open', async function (ctx) {
        if (!supported) return ctx.skip();
        const db = await fromCallback(cb => Firebird.attach(options, cb));
        try {
            const tx = await db.transactionAsync();
            await assert.rejects(db.resetSessionAsync(), /open transactions/i);
            await tx.rollbackAsync();
            assert.strictEqual(await db.resetSessionAsync(), true);
        } finally {
            await fromCallback(cb => db.detach(cb));
        }
    });

    it('without resetOnRelease, the next borrower sees the previous session', async function (ctx) {
        if (!supported) return ctx.skip();
        const pool = Firebird.pool(1, options);
        try {
            const first = await pool.getAsync();
            await first.queryAsync(SET_VAR);
            await releaseAndSettle(pool, first);

            const second = await pool.getAsync();
            assert.strictEqual(second, first);
            assert.strictEqual((await second.queryAsync(GET_VAR))[0].v, 'dirty');
            await releaseAndSettle(pool, second);
        } finally {
            await pool.destroyAsync();
        }
    });

    it('resetOnRelease hands the next borrower a clean session', async function (ctx) {
        if (!supported) return ctx.skip();
        const pool = Firebird.pool(1, { ...options, resetOnRelease: true });
        try {
            const first = await pool.getAsync();
            await first.queryAsync(SET_VAR);
            await first.queryAsync('INSERT INTO E4_GTT (ID) VALUES (1)');

            // a borrower queued behind the reset gets the connection only
            // once the reset has been answered
            const waiting = pool.getAsync();
            first.detach();
            const second = await waiting;

            assert.strictEqual(second, first, 'the same physical connection is reused');
            assert.strictEqual((await second.queryAsync(GET_VAR))[0].v, null);
            assert.strictEqual((await second.queryAsync('SELECT COUNT(*) AS N FROM E4_GTT'))[0].n, 0);
            await releaseAndSettle(pool, second);
            assert.strictEqual(pool.idleCount, 1);
            assert.strictEqual(pool.activeCount, 0);
        } finally {
            await pool.destroyAsync();
        }
    });

    it('resetOnRelease closes a connection released with an open transaction', async function (ctx) {
        if (!supported) return ctx.skip();
        const pool = Firebird.pool(1, { ...options, resetOnRelease: true });
        const errors = [];
        pool.on('error', (err) => errors.push(err));
        try {
            const first = await pool.getAsync();
            await first.queryAsync(SET_VAR);
            await first.transactionAsync(); // left open by the borrower
            await releaseAndSettle(pool, first, 'remove');

            assert.strictEqual(errors.length, 1);
            assert.match(errors[0].message, /open transactions/i);
            assert.strictEqual(pool.totalCount, 0);
            assert.strictEqual(pool.activeCount, 0);

            const second = await pool.getAsync();
            assert.notStrictEqual(second, first, 'a fresh connection replaces it');
            assert.strictEqual((await second.queryAsync(GET_VAR))[0].v, null);
            await releaseAndSettle(pool, second);
        } finally {
            await pool.destroyAsync();
        }
    });

    it('a connection whose reset is in flight when the pool is destroyed is closed', async function (ctx) {
        if (!supported) return ctx.skip();
        const pool = Firebird.pool(1, { ...options, resetOnRelease: true });
        const first = await pool.getAsync();
        const removed = new Promise((resolve) => pool.once('remove', resolve));
        first.detach();
        await pool.destroyAsync();
        await removed;
        assert.strictEqual(pool.totalCount, 0);
        assert.strictEqual(pool.idleCount, 0);
    });
});
