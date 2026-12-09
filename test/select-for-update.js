const Firebird = require('../lib');
const Config = require('./config');

const assert = require('assert');

// SELECT ... FOR UPDATE [WITH LOCK] is described by the server as
// isc_info_sql_stmt_select_for_upd (12), not isc_info_sql_stmt_select (1);
// its rows were never fetched, so the query silently returned nothing.
describe('SELECT ... FOR UPDATE', function () {

    const config = Config.extends(Config.default, {
        database: Config.default.database.replace(/\.fdb$/, '-for-update.fdb'),
    });

    let db;

    beforeAll(async function () {
        db = await Firebird.attachOrCreateAsync(config);
        await db.queryAsync('CREATE TABLE for_upd (id INT NOT NULL PRIMARY KEY, name VARCHAR(20))');
        await db.queryAsync("INSERT INTO for_upd VALUES (1, 'one')");
        await db.queryAsync("INSERT INTO for_upd VALUES (2, 'two')");
    });

    afterAll(async function () {
        if (db) await db.dropAsync();
    });

    it('returns the selected rows (FOR UPDATE)', async function () {
        const rows = await db.queryAsync('SELECT id, name FROM for_upd ORDER BY id FOR UPDATE');
        assert.deepStrictEqual(rows, [{ id: 1, name: 'one' }, { id: 2, name: 'two' }]);
    });

    it('returns the selected rows inside a transaction (FOR UPDATE WITH LOCK)', async function () {
        const tx = await db.transactionAsync(Firebird.ISOLATION_READ_COMMITTED);
        try {
            const rows = await tx.queryAsync('SELECT id, name FROM for_upd WHERE id = ? FOR UPDATE WITH LOCK', [2]);
            assert.deepStrictEqual(rows, [{ id: 2, name: 'two' }]);

            const arrays = await tx.executeAsync('SELECT id FROM for_upd ORDER BY id FOR UPDATE WITH LOCK');
            assert.deepStrictEqual(arrays, [[1], [2]]);

            const meta = await tx.queryAsync('SELECT id FROM for_upd FOR UPDATE WITH LOCK', [], { withMeta: true });
            assert.strictEqual(meta.affectedRows, 2);
            assert.strictEqual(meta.rows.length, 2);
        } finally {
            await tx.commitAsync();
        }
    });

    it('takes the row lock', async function () {
        const tx1 = await db.transactionAsync({ isolation: Firebird.ISOLATION_READ_COMMITTED, wait: false });
        const tx2 = await db.transactionAsync({ isolation: Firebird.ISOLATION_READ_COMMITTED, wait: false });
        try {
            const locked = await tx1.queryAsync('SELECT id FROM for_upd WHERE id = 1 FOR UPDATE WITH LOCK');
            assert.deepStrictEqual(locked, [{ id: 1 }]);
            await assert.rejects(tx2.queryAsync("UPDATE for_upd SET name = 'x' WHERE id = 1"), /lock conflict|conflicts with concurrent update|deadlock/i);
        } finally {
            await tx2.rollbackAsync().catch(function () {});
            await tx1.rollbackAsync();
        }
    });
});
