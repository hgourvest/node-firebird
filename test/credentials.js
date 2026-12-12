'use strict';

/**
 * Live tests for credentials as functions (roadmap E7, wire backend):
 * `user` and `password` may be sync or async functions, called for each new
 * connection. test/api-backends.js covers the native and WASM backends.
 */

const assert = require('assert');
const path = require('path');
const crypto = require('crypto');

const Firebird = require('../lib');
const Config = require('./config');

const dbPath = path.join(
    process.env.FIREBIRD_DATA || Config.testDir,
    'test-credentials-' + Date.now() + '-' + crypto.randomBytes(4).toString('hex') + '.fdb'
);
const base = Config.extends(Config.default, { database: dbPath });

function counted(value) {
    const fn = () => {
        fn.calls++;
        return value;
    };
    fn.calls = 0;
    return fn;
}

async function currentUser(db) {
    const rows = await db.queryAsync('SELECT TRIM(CURRENT_USER) AS u FROM RDB$DATABASE');
    return rows[0].u || rows[0].U;
}

describe('credentials as functions', function () {
    beforeAll(async function () {
        const db = await Firebird.attachOrCreateAsync(base);
        await db.detachAsync();
    });

    afterAll(async function () {
        const db = await Firebird.attachAsync(base);
        await db.dropAsync();
    });

    it('accepts sync functions', async function () {
        const user = counted(base.user);
        const password = counted(base.password);
        const options = { ...base, user, password };
        const db = await Firebird.attachAsync(options);
        try {
            assert.strictEqual(await currentUser(db), base.user.toUpperCase());
            assert.strictEqual(user.calls, 1);
            assert.strictEqual(password.calls, 1);
            // the caller's options keep their functions
            assert.strictEqual(options.password, password);
        } finally {
            await db.detachAsync();
        }
    });

    it('accepts async functions, alone or with a string', async function () {
        const password = async () => {
            await new Promise((resolve) => setTimeout(resolve, 5));
            return base.password;
        };
        const db = await Firebird.attachAsync({ ...base, password });
        await db.detachAsync();
        const db2 = await Firebird.attachAsync({ ...base, user: async () => base.user });
        await db2.detachAsync();
    });

    it('is called once for attachOrCreate', async function () {
        const password = counted(base.password);
        const db = await Firebird.attachOrCreateAsync({ ...base, password });
        await db.detachAsync();
        assert.strictEqual(password.calls, 1);
    });

    it('is called for every connection a pool opens', async function () {
        const password = counted(base.password);
        const pool = Firebird.pool(3, { ...base, password });
        try {
            const dbs = await Promise.all([pool.getAsync(), pool.getAsync(), pool.getAsync()]);
            assert.strictEqual(password.calls, 3);
            for (const db of dbs) await db.detachAsync();
            // a reused idle connection is not a new one
            const again = await pool.getAsync();
            await again.detachAsync();
            assert.strictEqual(password.calls, 3);
        } finally {
            await new Promise((resolve) => pool.destroy(resolve));
        }
    });

    it('fails the attach with the function\'s error', async function () {
        const boom = new Error('vault unreachable');
        await assert.rejects(Firebird.attachAsync({ ...base, password: async () => { throw boom; } }), (err) => err === boom);
        await assert.rejects(Firebird.attachAsync({ ...base, password: () => { throw boom; } }), (err) => err === boom);
        await new Promise((resolve) => {
            Firebird.attach({ ...base, password: async () => { throw boom; } }, (err) => {
                assert.strictEqual(err, boom);
                resolve();
            });
        });
    });

    it('rejects a result that is not a string', async function () {
        await assert.rejects(Firebird.attachAsync({ ...base, password: () => undefined }),
            (err) => err instanceof TypeError && /password function must return a string/.test(err.message));
        await assert.rejects(Firebird.attachAsync({ ...base, user: async () => 42 }),
            (err) => err instanceof TypeError && /user function must return a string/.test(err.message));
    });

    it('fails a pool checkout when the function fails', async function () {
        let fail = true;
        const pool = Firebird.pool(1, { ...base, password: () => (fail ? Promise.reject(new Error('rotating')) : base.password) });
        try {
            await assert.rejects(pool.getAsync(), /rotating/);
            fail = false;
            const db = await pool.getAsync();
            assert.strictEqual(await currentUser(db), base.user.toUpperCase());
            await db.detachAsync();
        } finally {
            await new Promise((resolve) => pool.destroy(resolve));
        }
    });

    it('is called again by an automatic reconnect', async function () {
        const password = counted(base.password);
        const db = await Firebird.attachAsync({ ...base, password, retryConnectionInterval: 50 });
        try {
            assert.strictEqual(password.calls, 1);
            const reconnected = new Promise((resolve) => db.once('reconnect', resolve));
            db.on('error', () => {}); // the dropped socket reports an error
            db.connection._socket.destroy();
            await reconnected;
            assert.strictEqual(password.calls, 2);
            assert.strictEqual(await currentUser(db), base.user.toUpperCase());
        } finally {
            await db.detachAsync();
        }
    });
});
