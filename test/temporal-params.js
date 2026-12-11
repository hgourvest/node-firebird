'use strict';

/**
 * Live tests for Temporal parameters (roadmap E6, wire backend). Node 26
 * ships Temporal as a global; on older Node these tests are skipped.
 * test/api-backends.js covers the native and WASM backends.
 */

const assert = require('assert');
const path = require('path');
const crypto = require('crypto');

const Firebird = require('../lib');
const Const = require('../lib/wire/const');
const Config = require('./config');

const T = globalThis.Temporal;
const dbPath = path.join(
    process.env.FIREBIRD_DATA || Config.testDir,
    'test-temporal-' + Date.now() + '-' + crypto.randomBytes(4).toString('hex') + '.fdb'
);
const options = Config.extends(Config.default, { database: dbPath, dateStrings: true });
const ONE_ROW = ' FROM RDB$DATABASE';

describe.skipIf(!T)('Temporal parameters', function () {
    let db;
    let tz = false; // WITH TIME ZONE types (Firebird 4+)
    let batch = false;

    beforeAll(async function () {
        db = await Firebird.attachOrCreateAsync(options);
        tz = db.connection.accept.protocolVersion >= Const.PROTOCOL_VERSION16;
        batch = tz;
        await db.queryAsync(tz
            ? 'CREATE TABLE TP (ID INT, D DATE, T TIME, TS TIMESTAMP, TSTZ TIMESTAMP WITH TIME ZONE)'
            : 'CREATE TABLE TP (ID INT, D DATE, T TIME, TS TIMESTAMP)');
    });

    afterAll(async function () {
        if (db) await db.dropAsync();
    });

    afterEach(async function () {
        if (tz) await db.queryAsync('SET TIME ZONE LOCAL');
    });

    async function one(sql, params) {
        const rows = await db.queryAsync('SELECT ' + sql + ONE_ROW, params);
        return rows[0];
    }

    it('PlainDate, PlainTime and PlainDateTime are sent exactly, to 100 µs', async function () {
        const row = await one('CAST(? AS DATE) AS D, CAST(? AS TIME) AS T, CAST(? AS TIMESTAMP) AS TS', [
            T.PlainDate.from('0001-01-01'),
            T.PlainTime.from('23:59:59.99999'),
            T.PlainDateTime.from('2024-02-29T13:14:15.678912'),
        ]);
        assert.deepStrictEqual(row, { d: '0001-01-01', t: '23:59:59.9999', ts: '2024-02-29 13:14:15.6789' });
    });

    it('a PlainDate is midnight as a TIMESTAMP; a PlainDateTime keeps only its date as a DATE', async function () {
        const row = await one('CAST(? AS TIMESTAMP) AS TS, CAST(? AS DATE) AS D', [
            T.PlainDate.from('2024-06-30'),
            T.PlainDateTime.from('2024-06-30T23:59:59'),
        ]);
        assert.deepStrictEqual(row, { ts: '2024-06-30 00:00:00.0000', d: '2024-06-30' });
    });

    it('a ZonedDateTime is its wall clock and an Instant the local wall clock, as a Date is', async function () {
        const instant = T.Instant.from('2024-03-10T10:34:56.789Z');
        const row = await one('CAST(? AS TIMESTAMP) AS Z, CAST(? AS TIMESTAMP) AS I, CAST(? AS TIMESTAMP) AS DT', [
            T.ZonedDateTime.from('2024-03-10T12:34:56.7891[Europe/Bucharest]'),
            instant,
            new Date(instant.epochMilliseconds),
        ]);
        assert.strictEqual(row.z, '2024-03-10 12:34:56.7891');
        assert.strictEqual(row.i, row.dt);
    });

    it('a ZonedDateTime keeps its own time zone', async function (ctx) {
        if (!tz) return ctx.skip();
        await db.queryAsync("SET TIME ZONE 'America/Sao_Paulo'");
        const row = await one('CAST(CAST(? AS TIMESTAMP WITH TIME ZONE) AS VARCHAR(60)) AS V, CAST(CAST(? AS TIMESTAMP WITH TIME ZONE) AS VARCHAR(60)) AS O', [
            T.ZonedDateTime.from('2024-03-10T12:34:56.7891[Europe/Bucharest]'),
            T.ZonedDateTime.from('2024-03-10T12:34:56+05:30[+05:30]'),
        ]);
        assert.strictEqual(row.v, '2024-03-10 12:34:56.7891 Europe/Bucharest');
        assert.strictEqual(row.o, '2024-03-10 12:34:56.0000 +05:30');
    });

    it('an Instant is sent in UTC, to 100 µs', async function (ctx) {
        if (!tz) return ctx.skip();
        await db.queryAsync("SET TIME ZONE 'America/Sao_Paulo'");
        const instant = T.Instant.from('1969-12-31T23:59:59.99995Z');
        const row = await one('CAST(CAST(? AS TIMESTAMP WITH TIME ZONE) AS VARCHAR(60)) AS TS, CAST(CAST(? AS TIME WITH TIME ZONE) AS VARCHAR(60)) AS T', [instant, instant]);
        assert.strictEqual(row.ts, '1969-12-31 23:59:59.9999 UTC');
        assert.strictEqual(row.t, '23:59:59.9999 UTC');
    });

    it('a plain value for a WITH TIME ZONE type is read in the session time zone', async function (ctx) {
        if (!tz) return ctx.skip();
        await db.queryAsync("SET TIME ZONE 'America/Sao_Paulo'");
        const row = await one('CAST(CAST(? AS TIMESTAMP WITH TIME ZONE) AS VARCHAR(60)) AS TS, CAST(CAST(? AS TIME WITH TIME ZONE) AS VARCHAR(60)) AS T', [
            T.PlainDateTime.from('2024-02-29T13:14:15'),
            T.PlainTime.from('08:00'),
        ]);
        assert.strictEqual(row.ts, '2024-02-29 13:14:15.0000 America/Sao_Paulo');
        assert.strictEqual(row.t, '08:00:00.0000 America/Sao_Paulo');
    });

    it('a value missing a part the type needs is refused, and the connection stays usable', async function () {
        await assert.rejects(one('CAST(? AS DATE) AS D', [T.PlainTime.from('10:00')]),
            (err) => err instanceof TypeError && /PlainTime cannot be sent as a DATE parameter/.test(err.message));
        await assert.rejects(one('CAST(? AS TIME) AS T', [T.PlainDate.from('2024-01-01')]), TypeError);
        assert.strictEqual((await one('1 AS N')).n, 1);
    });

    it('any other type receives the value\'s text', async function () {
        const row = await one('CAST(? AS VARCHAR(60)) AS V', [T.ZonedDateTime.from('2024-03-10T12:34:56[Europe/Bucharest]')]);
        assert.strictEqual(row.v, '2024-03-10T12:34:56+02:00[Europe/Bucharest]');
    });

    it('jsonAsObject leaves Temporal values alone', async function () {
        const json = await Firebird.attachAsync({ ...options, jsonAsObject: true });
        try {
            const rows = await json.queryAsync('SELECT CAST(? AS DATE) AS D' + ONE_ROW, [T.PlainDate.from('2024-01-02')]);
            assert.strictEqual(rows[0].d, '2024-01-02');
        } finally {
            await json.detachAsync();
        }
    });

    it('db.escape writes a Firebird literal', function () {
        assert.strictEqual(db.escape(T.PlainDate.from('2024-01-02')), "'2024-01-02'");
        assert.strictEqual(db.escape(T.PlainTime.from('03:04:05.5')), "'03:04:05.5000'");
        assert.strictEqual(db.escape(T.PlainDateTime.from('2024-01-02T03:04:05')), "'2024-01-02 03:04:05.0000'");
        assert.strictEqual(db.escape(T.Instant.from('2024-01-02T03:04:05Z')), "'2024-01-02 03:04:05.0000 UTC'");
        assert.strictEqual(db.escape(T.ZonedDateTime.from('2024-01-02T03:04:05[Europe/Paris]')), "'2024-01-02 03:04:05.0000 Europe/Paris'");
    });

    it('INSERT stores the values', async function () {
        await db.queryAsync('DELETE FROM TP');
        await db.queryAsync('INSERT INTO TP (ID, D, T, TS) VALUES (?, ?, ?, ?)',
            [1, T.PlainDate.from('2024-01-02'), T.PlainTime.from('03:04:05.0006'), T.PlainDateTime.from('2024-01-02T03:04:05.0006')]);
        const rows = await db.queryAsync('SELECT D, T, TS FROM TP WHERE ID = 1');
        assert.deepStrictEqual(rows[0], { d: '2024-01-02', t: '03:04:05.0006', ts: '2024-01-02 03:04:05.0006' });
    });

    it('executeBatch encodes Temporal values', async function (ctx) {
        if (!batch) return ctx.skip();
        await db.queryAsync('DELETE FROM TP');
        await db.executeBatchAsync('INSERT INTO TP (ID, D, T, TS, TSTZ) VALUES (?, ?, ?, ?, ?)', [
            [1, T.PlainDate.from('2024-01-02'), T.PlainTime.from('03:04:05.0006'), T.PlainDateTime.from('2024-01-02T03:04:05.0006'),
                T.Instant.from('2024-01-02T03:04:05.0006Z')],
            [2, T.PlainDateTime.from('2024-05-06T07:08:09'), T.PlainDateTime.from('2024-05-06T07:08:09'), T.PlainDate.from('2024-05-06'),
                T.ZonedDateTime.from('2024-05-06T09:08:09[Europe/Bucharest]')],
        ]);
        const rows = await db.queryAsync("SELECT ID, D, T, TS, CAST(TSTZ AT TIME ZONE 'UTC' AS VARCHAR(60)) AS TSTZ FROM TP ORDER BY ID");
        assert.deepStrictEqual(rows, [
            { id: 1, d: '2024-01-02', t: '03:04:05.0006', ts: '2024-01-02 03:04:05.0006', tstz: '2024-01-02 03:04:05.0006 UTC' },
            { id: 2, d: '2024-05-06', t: '07:08:09.0000', ts: '2024-05-06 00:00:00.0000', tstz: '2024-05-06 06:08:09.0000 UTC' },
        ]);
    });

    it('executeBatch refuses a plain value for a WITH TIME ZONE column', async function (ctx) {
        if (!batch) return ctx.skip();
        await assert.rejects(db.executeBatchAsync('INSERT INTO TP (ID, TSTZ) VALUES (?, ?)', [[3, T.PlainDateTime.from('2024-01-02T03:04:05')]]),
            /use a ZonedDateTime or an Instant/);
    });
});
