const Firebird = require('../lib');
const Config = require('./config');
const crypto = require('crypto');

const assert = require('assert');

// CHAR/VARCHAR CHARACTER SET OCTETS hold bytes, not text. node-firebird used
// to describe them (and Buffer parameters) as text in the connection charset;
// Firebird 6 validates that transliteration and rejected binary values such
// as gen_uuid() results with "Malformed string".
describe('CHARACTER SET OCTETS', function () {

    const config = Config.extends(Config.default, {
        database: Config.default.database.replace(/\.fdb$/, '-octets.fdb'),
    });

    let db;
    // not valid UTF-8 (0xff, lone continuation bytes)
    const bytes = Buffer.from('ff80c0de00017f9effeeddccbbaa9988', 'hex');

    beforeAll(async function () {
        db = await Firebird.attachOrCreateAsync(config);
        await db.queryAsync('CREATE TABLE octets_t (id CHAR(16) CHARACTER SET OCTETS NOT NULL PRIMARY KEY, v VARCHAR(20) CHARACTER SET OCTETS, label VARCHAR(10))');
    });

    afterAll(async function () {
        if (db) await db.dropAsync();
    });

    it('stores and reads back binary Buffers (CHAR and VARCHAR)', async function () {
        await db.queryAsync('INSERT INTO octets_t (id, v, label) VALUES (?, ?, ?)', [bytes, bytes.subarray(0, 5), 'a']);
        const rows = await db.queryAsync('SELECT id, v, label FROM octets_t WHERE id = ?', [bytes]);
        assert.strictEqual(rows.length, 1);
        assert.deepStrictEqual(rows[0].id, bytes);
        assert.deepStrictEqual(rows[0].v, bytes.subarray(0, 5));
        assert.strictEqual(rows[0].label, 'a');
    });

    it('reads server-generated UUIDs (RETURNING, select, executeAsync)', async function () {
        const ret = await db.queryAsync("INSERT INTO octets_t (id, label) VALUES (gen_uuid(), 'b') RETURNING id");
        const id = (Array.isArray(ret) ? ret[0] : ret).id;
        assert.ok(Buffer.isBuffer(id) && id.length === 16);

        const [[text]] = await db.executeAsync('SELECT uuid_to_char(id) FROM octets_t WHERE id = ?', [id]);
        assert.strictEqual(text.replace(/-/g, '').toLowerCase(), id.toString('hex'));

        const casted = await db.queryAsync('SELECT CAST(? AS CHAR(16) CHARACTER SET OCTETS) AS c FROM rdb$database', [id]);
        assert.deepStrictEqual(casted[0].c, id);
    });

    it('keeps text parameters and columns as text', async function () {
        const rows = await db.queryAsync("SELECT label, CAST(? AS VARCHAR(10)) AS s FROM octets_t WHERE label = ?", ['țară', 'a']);
        assert.deepStrictEqual(rows, [{ label: 'a', s: 'țară' }]);
    });

    it('works in batches and streams', async function () {
        const ids = Array.from({ length: 3 }, () => crypto.randomBytes(16));
        const tx = await db.transactionAsync();
        try {
            await tx.executeBatchAsync('INSERT INTO octets_t (id, label) VALUES (?, ?)', ids.map((id, i) => [id, 'batch' + i]));
        } catch (err) {
            // Firebird 3 has no batch API (protocol 16)
            if (!/protocol 16/.test(err.message)) throw err;
            for (const [i, id] of ids.entries()) await tx.queryAsync('INSERT INTO octets_t (id, label) VALUES (?, ?)', [id, 'batch' + i]);
        }
        await tx.commitAsync();

        const streamed = [];
        for await (const row of db.queryStream("SELECT id FROM octets_t WHERE label STARTING WITH 'batch' ORDER BY label")) streamed.push(row.id);
        assert.deepStrictEqual(streamed, ids);
    });
});
