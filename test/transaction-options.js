'use strict';

/*
 * Transaction options added for Firebird 4-6: READ COMMITTED READ
 * CONSISTENCY, snapshotNumber, autoReleaseTempBlobId and table reservation
 * (reserving). First the TPB the wire backend sends, then live runs gated on
 * the server version.
 */

const assert = require('assert');
const path = require('path');
const crypto = require('crypto');

const Firebird = require('../lib');
const Connection = require('../lib/wire/connection.js');
const { BlrWriter, XdrWriter } = require('../lib/wire/serialize.js');
const Const = require('../lib/wire/const.js');
const { wireOnlyTransactionOptions } = require('../lib/utils.js');
const Config = require('./config');

/** Run Connection#startTransaction on a stand-in and return the TPB or the error. */
function tpb(options) {
    let sent = null;
    let error = null;
    const fake = {
        _blr: new BlrWriter(32),
        _msg: new XdrWriter(32),
        _pending: [],
        _isClosed: false,
        dbhandle: 1,
        options: {},
        db: { emit() {} },
        _queueEvent() { sent = Buffer.from(this._blr.buffer.subarray(0, this._blr.pos)); },
    };
    Connection.prototype.startTransaction.call(fake, options, (err) => { error = err; });
    return { tpb: sent && [...sent], error, pending: fake._pending.length };
}

const T = Const;
const str = s => [...Buffer.from(s, 'utf8')];

describe('Transaction options (TPB encoding)', () => {
    it('ISOLATION_READ_COMMITTED_READ_CONSISTENCY sends read_committed + read_consistency', () => {
        assert.deepStrictEqual(Firebird.ISOLATION_READ_COMMITTED_READ_CONSISTENCY, [15, 22]);
        const { tpb: bytes } = tpb({ isolation: Firebird.ISOLATION_READ_COMMITTED_READ_CONSISTENCY });
        assert.deepStrictEqual(bytes.slice(0, 3), [T.isc_tpb_version3, T.isc_tpb_read_committed, T.isc_tpb_read_consistency]);
    });

    it('snapshotNumber sends an 8-byte little-endian number and implies SNAPSHOT', () => {
        const { tpb: bytes } = tpb({ snapshotNumber: 0x0102030405n });
        assert.deepStrictEqual(bytes.slice(0, 2), [T.isc_tpb_version3, T.isc_tpb_concurrency]);
        const at = bytes.indexOf(T.isc_tpb_at_snapshot_number, 2);
        assert.deepStrictEqual(bytes.slice(at, at + 10), [23, 8, 5, 4, 3, 2, 1, 0, 0, 0]);
        // numbers and numeric strings work too
        assert.deepStrictEqual(tpb({ snapshotNumber: 7 }).tpb.slice(-10), [23, 8, 7, 0, 0, 0, 0, 0, 0, 0]);
        assert.deepStrictEqual(tpb({ snapshotNumber: '7' }).tpb.slice(-10), [23, 8, 7, 0, 0, 0, 0, 0, 0, 0]);
    });

    it('snapshotNumber keeps an explicit isolation (the server rejects a wrong one)', () => {
        const { tpb: bytes } = tpb({ snapshotNumber: 1, isolation: Firebird.ISOLATION_SERIALIZABLE });
        assert.strictEqual(bytes[1], T.isc_tpb_consistency);
    });

    it('a bad snapshotNumber fails the callback and sends nothing', () => {
        for (const bad of [0, -1, 'x', 2n ** 64n]) {
            const r = tpb({ snapshotNumber: bad });
            assert.ok(r.error instanceof Error, String(bad));
            assert.strictEqual(r.tpb, null);
            assert.strictEqual(r.pending, 0, 'the pending marker is undone');
        }
    });

    it('autoReleaseTempBlobId sends its flag', () => {
        assert.ok(tpb({ autoReleaseTempBlobId: true }).tpb.includes(T.isc_tpb_auto_release_temp_blobid));
        assert.ok(!tpb({}).tpb.includes(T.isc_tpb_auto_release_temp_blobid));
    });

    it('reserving sends lock_read/lock_write, the optional schema, then the lock type', () => {
        const { tpb: bytes } = tpb({
            reserving: [
                { table: 'T1' },
                { table: 'T2', schema: 'S', mode: 'write', lock: 'protected' },
                { table: 'T3', mode: 'write', lock: 'exclusive' },
            ],
        });
        const expected = [
            T.isc_tpb_lock_read, 2, ...str('T1'), T.isc_tpb_shared,
            T.isc_tpb_lock_write, 2, ...str('T2'), T.isc_tpb_lock_table_schema, 1, ...str('S'), T.isc_tpb_protected,
            T.isc_tpb_lock_write, 2, ...str('T3'), T.isc_tpb_exclusive,
        ];
        assert.deepStrictEqual(bytes.slice(-expected.length), expected);
    });

    it('a malformed reservation fails the callback', () => {
        for (const bad of [{}, { table: '' }, { table: 'T', mode: 'x' }, { table: 'T', lock: 'x' }, { table: 'T'.repeat(300) }]) {
            const r = tpb({ reserving: [bad] });
            assert.ok(r.error instanceof Error, JSON.stringify(bad).slice(0, 40));
            assert.strictEqual(r.tpb, null);
        }
    });

    it('lists the options the native and WASM backends cannot send', () => {
        assert.deepStrictEqual(wireOnlyTransactionOptions(undefined), []);
        assert.deepStrictEqual(wireOnlyTransactionOptions(Firebird.ISOLATION_READ_COMMITTED), []);
        assert.deepStrictEqual(wireOnlyTransactionOptions({ readOnly: true, reserving: [] }), []);
        assert.deepStrictEqual(
            wireOnlyTransactionOptions({ snapshotNumber: 1, autoReleaseTempBlobId: true, reserving: [{ table: 'T' }] }),
            ['snapshotNumber', 'autoReleaseTempBlobId', 'reserving']);
    });
});

// --- live ---------------------------------------------------------------

const options = Config.extends(Config.default, {
    database: path.join(
        process.env.FIREBIRD_DATA || Config.testDir,
        'test-txopts-' + Date.now() + '-' + crypto.randomBytes(4).toString('hex') + '.fdb'
    ),
    lowercase_keys: false,
});

describe('Transaction options (live)', () => {
    let db;
    let major = 0;

    beforeAll(async () => {
        db = await Firebird.attachOrCreateAsync(options);
        const [{ V }] = await db.queryAsync("SELECT RDB$GET_CONTEXT('SYSTEM', 'ENGINE_VERSION') AS V FROM RDB$DATABASE");
        major = parseInt(V, 10);
        await db.queryAsync('CREATE TABLE TXO (ID INTEGER)');
        await db.queryAsync('INSERT INTO TXO VALUES (1)');
    });

    afterAll(async () => {
        if (db) await db.detachAsync();
    });

    it('READ COMMITTED READ CONSISTENCY (Firebird 4+)', async (ctx) => {
        if (major < 4) return ctx.skip();
        const tx = await db.transactionAsync({ isolation: Firebird.ISOLATION_READ_COMMITTED_READ_CONSISTENCY });
        try {
            const [{ L }] = await tx.queryAsync("SELECT RDB$GET_CONTEXT('SYSTEM', 'ISOLATION_LEVEL') AS L FROM RDB$DATABASE");
            assert.strictEqual(L.trim(), 'READ COMMITTED');
        } finally {
            await tx.commitAsync();
        }
    });

    it('snapshotNumber shares another transaction\'s snapshot (Firebird 4+)', async (ctx) => {
        if (major < 4) return ctx.skip();
        const source = await db.transactionAsync(Firebird.ISOLATION_REPEATABLE_READ);
        try {
            const [{ SN }] = await source.queryAsync(
                "SELECT RDB$GET_CONTEXT('SYSTEM', 'SNAPSHOT_NUMBER') AS SN FROM RDB$DATABASE");
            await db.queryAsync('INSERT INTO TXO VALUES (2)'); // committed after the snapshot
            const shared = await db.transactionAsync({ snapshotNumber: SN });
            try {
                const [{ N }] = await shared.queryAsync('SELECT COUNT(*) AS N FROM TXO');
                assert.strictEqual(N, 1);
            } finally {
                await shared.commitAsync();
            }
        } finally {
            await source.commitAsync();
            await db.queryAsync('DELETE FROM TXO WHERE ID = 2');
        }
    });

    it('autoReleaseTempBlobId (Firebird 5+)', async (ctx) => {
        if (major < 5) return ctx.skip();
        const tx = await db.transactionAsync({ autoReleaseTempBlobId: true });
        await tx.commitAsync();
    });

    it('reserving locks a table for writing against other transactions', async () => {
        const reservation = { table: 'TXO', mode: 'write', lock: 'protected' };
        if (major >= 6) reservation.schema = 'PUBLIC';
        const tx = await db.transactionAsync({ isolation: Firebird.ISOLATION_REPEATABLE_READ, reserving: [reservation] });
        const other = await Firebird.attachAsync(options);
        try {
            const otx = await other.transactionAsync({ isolation: Firebird.ISOLATION_REPEATABLE_READ, wait: false });
            await assert.rejects(otx.queryAsync('INSERT INTO TXO VALUES (3)'), /lock/i);
            await otx.rollbackAsync();
        } finally {
            await tx.commitAsync();
            await other.detachAsync();
        }
    });

    it('reserving an unknown table fails the transaction start', async () => {
        await assert.rejects(db.transactionAsync({ reserving: [{ table: 'NO_SUCH_TABLE' }] }), /NO_SUCH_TABLE/);
    });
});
