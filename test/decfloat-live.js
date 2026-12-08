'use strict';

/**
 * Live Firebird 4.0+ integration tests for DECFLOAT(16) and DECFLOAT(34)
 * selection, parameterized execution, RETURNING, and batch inserts (#450).
 */

const assert = require('assert');
const Firebird = require('../lib');
const Config = require('./config');
const Const = require('../lib/wire/const');

const config = Config.extends(Config.default, {
    database: Config.default.database.replace(/\.fdb$/, '-decfloat.fdb'),
    lowercase_keys: false,
});

let decfloatSupported = true;

const itDecFloat = (name, fn) => it(name, function (ctx) {
    if (!decfloatSupported) return ctx.skip();
    return fn.call(this, ctx);
});

describe('DECFLOAT(16) and DECFLOAT(34) live queries (Firebird 4+, #450)', function () {
    let db;

    beforeAll(async function () {
        db = await Firebird.attachOrCreateAsync(config);
        decfloatSupported = db.connection.accept.protocolVersion >= Const.PROTOCOL_VERSION16;
        if (decfloatSupported) {
            await db.executeAsync(
                'RECREATE TABLE t_df (id INT NOT NULL PRIMARY KEY, df16 DECFLOAT(16), df34 DECFLOAT(34))'
            );
        }
    });

    afterAll(async function () {
        if (!db) return;
        if (decfloatSupported) {
            await db.dropAsync();
        } else {
            await db.detachAsync();
            await Firebird.dropAsync(config);
        }
    });

    beforeEach(async function () {
        if (!decfloatSupported) return;
        await db.executeAsync('DELETE FROM t_df');
    });

    itDecFloat('selects DECFLOAT(16) and DECFLOAT(34) columns without SQL error -804', async function () {
        await db.queryAsync('INSERT INTO t_df (id, df16, df34) VALUES (1, 1.5, 2.25)');
        await db.queryAsync('INSERT INTO t_df (id, df16, df34) VALUES (2, -123.45, 9999999999999999999999999999999999)');
        await db.queryAsync('INSERT INTO t_df (id, df16, df34) VALUES (3, NULL, NULL)');

        const rows = await db.queryAsync('SELECT id, df16, df34 FROM t_df ORDER BY id');
        assert.deepStrictEqual(rows, [
            { ID: 1, DF16: '1.5', DF34: '2.25' },
            { ID: 2, DF16: '-123.45', DF34: '9999999999999999999999999999999999' },
            { ID: 3, DF16: null, DF34: null },
        ]);
    });

    itDecFloat('round-trips parameterized inserts, RETURNING, extremes, and special IEEE values', async function () {
        const inserted = await db.queryAsync(
            'INSERT INTO t_df (id, df16, df34) VALUES (?, ?, ?) RETURNING df16, df34',
            [1, 0.1, '12345678901234567890.12345678901234']
        );
        assert.deepStrictEqual(inserted, {
            DF16: '0.1',
            DF34: '12345678901234567890.12345678901234',
        });

        await db.queryAsync('INSERT INTO t_df (id, df16, df34) VALUES (?, ?, ?)', [2, '8901234567890123', '8901234567890123456789012345678901']);
        await db.queryAsync('INSERT INTO t_df (id, df16, df34) VALUES (?, ?, ?)', [3, '1.5E+100', '2.25E+1000']);
        await db.queryAsync('INSERT INTO t_df (id, df16, df34) VALUES (?, ?, ?)', [4, Infinity, -Infinity]);
        await db.queryAsync('INSERT INTO t_df (id, df16, df34) VALUES (?, ?, ?)', [5, NaN, 'NaN']);
        await db.queryAsync('INSERT INTO t_df (id, df16, df34) VALUES (?, ?, ?)', [6, 0, null]);

        const rows = await db.queryAsync('SELECT id, df16, df34 FROM t_df ORDER BY id');
        assert.strictEqual(rows.length, 6);
        assert.deepStrictEqual(rows[0], { ID: 1, DF16: '0.1', DF34: '12345678901234567890.12345678901234' });
        assert.deepStrictEqual(rows[1], { ID: 2, DF16: '8901234567890123', DF34: '8901234567890123456789012345678901' });
        assert.deepStrictEqual(rows[2], { ID: 3, DF16: '1.5E+100', DF34: '2.25E+1000' });
        assert.strictEqual(rows[3].DF16, Infinity);
        assert.strictEqual(rows[3].DF34, -Infinity);
        assert.ok(Number.isNaN(rows[4].DF16));
        assert.ok(Number.isNaN(rows[4].DF34));
        assert.deepStrictEqual(rows[5], { ID: 6, DF16: '0', DF34: null });
    });

    itDecFloat('supports executeBatch with DECFLOAT(16) and DECFLOAT(34) columns', async function () {
        const res = await db.executeBatchAsync('INSERT INTO t_df (id, df16, df34) VALUES (?, ?, ?)', [
            [1, '9999999999999999', '9999999999999999999999999999999999'],
            [2, -7.25, '0.000000000000000000000000000000001'],
            [3, null, null],
        ]);
        assert.strictEqual(res.success, true);

        const rows = await db.queryAsync('SELECT id, df16, df34 FROM t_df ORDER BY id');
        assert.deepStrictEqual(rows, [
            { ID: 1, DF16: '9999999999999999', DF34: '9999999999999999999999999999999999' },
            { ID: 2, DF16: '-7.25', DF34: '0.000000000000000000000000000000001' },
            { ID: 3, DF16: null, DF34: null },
        ]);
    });
});
