'use strict';

/**
 * Live tests for Temporal results (the `temporal` option, roadmap E6, wire
 * backend). Skipped where there is no Temporal global (Node < 26).
 * test/api-backends.js covers the native and WASM backends.
 */

const assert = require('assert');
const path = require('path');
const crypto = require('crypto');

const Firebird = require('../lib');
const Const = require('../lib/wire/const');
const { zoneIdName } = require('../lib/time-zones');
const Config = require('./config');

const T = globalThis.Temporal;
const dbPath = path.join(
    process.env.FIREBIRD_DATA || Config.testDir,
    'test-temporal-results-' + Date.now() + '-' + crypto.randomBytes(4).toString('hex') + '.fdb'
);
const options = Config.extends(Config.default, { database: dbPath, temporal: true });
const ONE_ROW = ' FROM RDB$DATABASE';

describe.skipIf(!T)('Temporal results', function () {
    let db;
    let tz = false; // WITH TIME ZONE types (Firebird 4+)

    beforeAll(async function () {
        db = await Firebird.attachOrCreateAsync(options);
        tz = db.connection.accept.protocolVersion >= Const.PROTOCOL_VERSION16;
    });

    afterAll(async function () {
        if (db) await db.dropAsync();
    });

    afterEach(async function () {
        if (tz) await db.queryAsync('SET BIND OF TIME ZONE TO NATIVE');
    });

    async function one(sql, queryOptions) {
        const rows = await db.queryAsync('SELECT ' + sql + ONE_ROW, [], queryOptions);
        return rows[0];
    }

    it('returns DATE, TIME and TIMESTAMP as Plain types, exact to 100 µs', async function () {
        const r = await one("DATE '0001-01-01' AS d1, DATE '9999-12-31' AS d2, TIME '23:59:59.9999' AS t, " +
            "TIMESTAMP '2024-03-31 03:30:00.0001' AS ts");
        assert.ok(r.d1 instanceof T.PlainDate);
        assert.strictEqual(r.d1.toString(), '0001-01-01');
        assert.strictEqual(r.d2.toString(), '9999-12-31');
        assert.ok(r.t instanceof T.PlainTime);
        assert.strictEqual(r.t.toString(), '23:59:59.9999');
        assert.ok(r.ts instanceof T.PlainDateTime);
        // a wall time that a local daylight-saving gap would shift as a Date
        assert.strictEqual(r.ts.toString(), '2024-03-31T03:30:00.0001');
    });

    it('returns NULL as null', async function () {
        const r = await one('CAST(NULL AS DATE) AS d, CAST(NULL AS TIME) AS t, CAST(NULL AS TIMESTAMP) AS ts');
        assert.deepStrictEqual({ ...r }, { d: null, t: null, ts: null });
    });

    it('is overridable per query, and dateStrings wins for the types it lists', async function () {
        const off = await one("DATE '2024-02-29' AS d", { temporal: false });
        assert.ok(off.d instanceof Date);
        const mixed = await one("DATE '2024-02-29' AS d, TIMESTAMP '2024-02-29 10:00:00' AS ts", { dateStrings: ['DATE'] });
        assert.strictEqual(mixed.d, '2024-02-29');
        assert.ok(mixed.ts instanceof T.PlainDateTime);

        const plain = await Firebird.attachAsync(Config.extends(options, { temporal: false }));
        try {
            const rows = await plain.queryAsync("SELECT DATE '2024-02-29' AS d" + ONE_ROW, [], { temporal: true });
            assert.ok(rows[0].d instanceof T.PlainDate);
        } finally {
            await plain.detachAsync();
        }
    });

    it('applies to streamed rows', async function () {
        const seen = [];
        await new Promise((resolve, reject) => {
            db.sequentially("SELECT DATE '2024-01-02' AS d" + ONE_ROW, [], (row) => seen.push(row.d),
                (err) => (err ? reject(err) : resolve()));
        });
        assert.ok(seen[0] instanceof T.PlainDate);
    });

    it('returns TIMESTAMP WITH TIME ZONE as a ZonedDateTime in its own zone', async function (ctx) {
        if (!tz) return ctx.skip();
        const r = await one("TIMESTAMP '2024-07-01 12:00:00.1234 Europe/Bucharest' AS summer, " +
            "TIMESTAMP '2024-01-15 12:00:00 Europe/Bucharest' AS winter, " +
            "TIMESTAMP '2024-07-01 12:00:00 -09:30' AS off, TIMESTAMP '2024-07-01 12:00:00 UTC' AS utc");
        assert.ok(r.summer instanceof T.ZonedDateTime);
        assert.strictEqual(r.summer.toString(), '2024-07-01T12:00:00.1234+03:00[Europe/Bucharest]');
        assert.strictEqual(r.winter.toString(), '2024-01-15T12:00:00+02:00[Europe/Bucharest]');
        assert.strictEqual(r.off.toString(), '2024-07-01T12:00:00-09:30[-09:30]');
        assert.strictEqual(r.utc.toString(), '2024-07-01T12:00:00+00:00[UTC]');
    });

    it('returns TIME WITH TIME ZONE as Firebird writes it', async function (ctx) {
        if (!tz) return ctx.skip();
        const values = ["TIME '12:00:00.1234 Europe/Bucharest'", "TIME '23:30:00 -03:00'", "TIME '00:15:00 Asia/Kolkata'"];
        const r = await one(values.map((v, i) => v + ' AS v' + i + ', CAST(' + v + ' AS VARCHAR(60)) AS s' + i).join(', '));
        for (let i = 0; i < values.length; i++) {
            assert.strictEqual(r['v' + i], r['s' + i]);
        }
    });

    it('reads the extended WITH TIME ZONE types', async function (ctx) {
        if (!tz) return ctx.skip();
        await db.queryAsync('SET BIND OF TIME ZONE TO EXTENDED');
        const r = await one("TIMESTAMP '2024-07-01 12:00:00 America/New_York' AS ts, TIME '08:00:00 +05:45' AS t");
        assert.strictEqual(r.ts.toString(), '2024-07-01T12:00:00-04:00[America/New_York]');
        assert.strictEqual(r.t, '08:00:00.0000 +05:45');
    });

    it('names every zone the server knows', async function (ctx) {
        if (!tz) return ctx.skip();
        const zones = await db.queryAsync('SELECT RDB$TIME_ZONE_ID AS id, TRIM(RDB$TIME_ZONE_NAME) AS name FROM RDB$TIME_ZONES');
        assert.ok(zones.length > 600);
        for (const z of zones) {
            assert.strictEqual(zoneIdName(z.id), z.name);
        }
        assert.strictEqual(zoneIdName(1439), '+00:00');
        assert.strictEqual(zoneIdName(1439 - 570), '-09:30');
    });

    it('fails clearly without Temporal', async function () {
        const saved = globalThis.Temporal;
        delete globalThis.Temporal;
        try {
            await assert.rejects(one("DATE '2024-02-29' AS d"), /temporal option needs Temporal/);
            await assert.rejects(Firebird.attachAsync(options), /temporal option needs Temporal/);
        } finally {
            globalThis.Temporal = saved;
        }
        const r = await one("DATE '2024-02-29' AS d");
        assert.ok(r.d instanceof T.PlainDate);
    });
});
