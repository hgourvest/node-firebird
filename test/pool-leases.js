'use strict';

/**
 * Live tests for per-checkout pool leases (roadmap E5, Postgres.js 4.0 "a
 * released connection stays released"): with `leases: true` the pool hands
 * out a lease that stops working once released.
 */

const assert = require('assert');
const path = require('path');
const crypto = require('crypto');

const Firebird = require('../lib');
const Database = require('../lib/wire/database');
const Config = require('./config');

const dbPath = path.join(
    process.env.FIREBIRD_DATA || Config.testDir,
    'test-lease-' + Date.now() + '-' + crypto.randomBytes(4).toString('hex') + '.fdb'
);
const options = Config.extends(Config.default, { database: dbPath });
const ONE = 'SELECT 1 AS N FROM RDB$DATABASE';

function fromCallback(executor) {
    return new Promise((resolve, reject) => {
        executor((err, result) => err ? reject(err) : resolve(result));
    });
}

function isReleased(err) {
    return err && err.code === 'FIREBIRD_CONNECTION_RELEASED';
}

describe('pool leases', function () {
    let pool;

    beforeAll(async function () {
        const db = await fromCallback(cb => Firebird.attachOrCreate(options, cb));
        await fromCallback(cb => db.detach(cb));
    });

    afterEach(async function () {
        if (pool) await pool.destroyAsync();
        pool = null;
    });

    afterAll(async function () {
        await fromCallback(cb => Firebird.drop(options, cb));
    });

    it('without leases, a kept reference runs in the next borrower\'s session', async function () {
        pool = Firebird.pool(1, options);
        const first = await pool.getAsync();
        await first.detachAsync();
        const second = await pool.getAsync();
        assert.strictEqual(second, first, 'the same object is handed out again');
        await second.detachAsync();
    });

    it('a lease works like the Database until it is released', async function () {
        pool = Firebird.pool(1, { ...options, leases: true });
        const lease = await pool.getAsync();
        assert.ok(lease instanceof Database, 'a lease passes instanceof Database');
        assert.strictEqual(lease.released, false);

        assert.strictEqual((await lease.queryAsync(ONE))[0].n, 1);
        const rows = await fromCallback(cb => lease.query(ONE, cb));
        assert.strictEqual(rows[0].n, 1);
        assert.strictEqual((await lease.sql`SELECT CAST(${2} AS INTEGER) AS N FROM RDB$DATABASE`)[0].n, 2);
        await lease.withTransaction(tx => tx.queryAsync(ONE));
        assert.strictEqual(typeof lease.escape('x'), 'string');
        assert.strictEqual(lease.query, lease.query, 'method wrappers are stable');

        await lease.detachAsync();
        assert.strictEqual(lease.released, true);
    });

    it('a released lease rejects promises, fails callbacks and throws otherwise', async function () {
        pool = Firebird.pool(1, { ...options, leases: true });
        const lease = await pool.getAsync();
        const sql = lease.sql;
        lease.detach();

        await assert.rejects(lease.queryAsync(ONE), isReleased);
        await assert.rejects(lease.transactionAsync(), isReleased);
        await assert.rejects(lease.withTransaction(tx => tx.queryAsync(ONE)), isReleased);
        await assert.rejects(Promise.resolve(sql`SELECT 1 FROM RDB$DATABASE`), isReleased);

        const err = await new Promise(resolve => lease.query(ONE, resolve));
        assert.ok(isReleased(err));

        assert.throws(() => lease.query(ONE), isReleased);
    });

    it('a kept lease cannot touch the next borrower\'s checkout', async function () {
        pool = Firebird.pool(1, { ...options, leases: true });
        const first = await pool.getAsync();
        await first.detachAsync();

        const second = await pool.getAsync();
        assert.notStrictEqual(second, first, 'each checkout gets its own lease');
        assert.strictEqual(pool.totalCount, 1, 'over the same physical connection');

        await assert.rejects(first.queryAsync(ONE), isReleased);
        // a second detach of the old lease must not release the new checkout
        await first.detachAsync();
        assert.strictEqual(pool.activeCount, 1);
        assert.strictEqual(pool.idleCount, 0);

        assert.strictEqual((await second.queryAsync(ONE))[0].n, 1);
        await second.detachAsync();
        assert.strictEqual(pool.activeCount, 0);
        assert.strictEqual(pool.idleCount, 1);
    });

    it('withConnection releases the lease it hands to work', async function () {
        pool = Firebird.pool(1, { ...options, leases: true });
        let kept;
        await pool.withConnection(async db => { kept = db; await db.queryAsync(ONE); });
        await assert.rejects(kept.queryAsync(ONE), isReleased);
        assert.strictEqual(pool.idleCount, 1);
    });

    it('chainable methods keep returning the lease', async function () {
        pool = Firebird.pool(1, { ...options, leases: true });
        const lease = await pool.getAsync();
        await new Promise((resolve, reject) => {
            const ret = lease.query(ONE, (err) => err ? reject(err) : resolve());
            if (ret !== undefined && typeof ret === 'object') {
                assert.strictEqual(ret, lease);
            }
        });
        await lease.detachAsync();
    });
});
