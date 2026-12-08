const Firebird = require('../lib');
const Config = require('./config');
const assert = require('assert');

const config = Config.extends(Config.default, {
    database: Config.default.database.replace(/\.fdb$/, '-timezone.fdb'),
});

describe('Timezone Support (Firebird 4.0+)', () => {
    let db;
    let supportsTimezone = false;
    const savedTz = process.env.TZ;

    beforeAll(async () => {
        db = await Firebird.attachOrCreateAsync(config);
        try {
            await db.queryAsync("SELECT CAST('12:00:00 UTC' AS TIME WITH TIME ZONE) FROM RDB$DATABASE");
            supportsTimezone = true;
        } catch {
            supportsTimezone = false;
        }
    });

    afterEach(() => {
        if (savedTz === undefined) delete process.env.TZ;
        else process.env.TZ = savedTz;
    });

    afterAll(async () => {
        if (db) {
            await db.dropAsync();
            db = null;
        }
    });

    it('should select TIME WITH TIME ZONE and TIMESTAMP WITH TIME ZONE', async (ctx) => {
        if (!supportsTimezone) return ctx.skip();

        const query = `
            SELECT
                CAST('12:00:00 UTC' AS TIME WITH TIME ZONE) AS T_TZ,
                CAST('2024-01-01 12:00:00 UTC' AS TIMESTAMP WITH TIME ZONE) AS TS_TZ
            FROM RDB$DATABASE
        `;
        const rows = await db.queryAsync(query);
        const row = rows[0];

        assert.ok(row.t_tz instanceof Date, 'TIME WITH TIME ZONE should be a Date');
        assert.ok(row.ts_tz instanceof Date, 'TIMESTAMP WITH TIME ZONE should be a Date');

        assert.strictEqual(row.t_tz.getUTCHours(), 12);
        assert.strictEqual(row.ts_tz.getUTCFullYear(), 2024);
        assert.strictEqual(row.ts_tz.getUTCHours(), 12);
    });

    it('stores a bound Date in TIMESTAMP WITH TIME ZONE and TIME WITH TIME ZONE as the exact UTC instant across client and session time zones (#451)', async (ctx) => {
        if (!supportsTimezone) return ctx.skip();

        await db.queryAsync('RECREATE TABLE TEST_TZ (ID INT, T_TZ TIME WITH TIME ZONE, TS_TZ TIMESTAMP WITH TIME ZONE)');
        try {
            const instant = new Date('2026-12-05T10:14:15.123Z');

            // Connect with a non-UTC session time zone as well to prove we send
            // real UTC-zoned parameters rather than relying on server session TZ.
            const istanbulSessionDb = await Firebird.attachAsync(
                Config.extends(config, { sessionTimeZone: 'America/New_York' })
            );
            try {
                let id = 1;
                for (const clientTz of ['Europe/Istanbul', 'America/Sao_Paulo', 'UTC']) {
                    process.env.TZ = clientTz;
                    await istanbulSessionDb.queryAsync(
                        'INSERT INTO TEST_TZ (ID, T_TZ, TS_TZ) VALUES (?, ?, ?)',
                        [id++, instant, instant]
                    );
                }

                // String literal parameter with an explicit named region & 4 fractional digits
                process.env.TZ = 'Europe/Istanbul';
                await istanbulSessionDb.queryAsync(
                    'INSERT INTO TEST_TZ (ID, T_TZ, TS_TZ) VALUES (?, ?, ?)',
                    [id++, '13:14:15.1234 Europe/Istanbul', '2026-12-05 13:14:15.1234 Europe/Istanbul']
                );

                // NULL parameter binding
                await istanbulSessionDb.queryAsync(
                    'INSERT INTO TEST_TZ (ID, T_TZ, TS_TZ) VALUES (?, ?, ?)',
                    [id++, null, null]
                );

                // executeBatch with Date values under a non-UTC client TZ
                await istanbulSessionDb.executeBatchAsync(
                    'INSERT INTO TEST_TZ (ID, T_TZ, TS_TZ) VALUES (?, ?, ?)',
                    [
                        [id++, instant, instant],
                        [id++, null, null],
                    ]
                );
            } finally {
                await istanbulSessionDb.detachAsync();
            }

            for (const readTz of ['Europe/Istanbul', 'America/Sao_Paulo', 'UTC']) {
                process.env.TZ = readTz;
                const rows = await db.queryAsync(
                    'SELECT ID, T_TZ, TS_TZ, CAST(TS_TZ AS VARCHAR(60)) AS STORED_TS, ' +
                    'CAST(T_TZ AS VARCHAR(40)) AS STORED_T FROM TEST_TZ ORDER BY ID'
                );
                assert.strictEqual(rows.length, 7);

                for (const row of [rows[0], rows[1], rows[2], rows[5]]) {
                    assert.strictEqual(row.ts_tz.toISOString(), '2026-12-05T10:14:15.123Z');
                    assert.strictEqual(row.stored_ts.trim(), '2026-12-05 10:14:15.1230 UTC');
                    assert.strictEqual(row.stored_t.trim(), '10:14:15.1230 UTC');
                    assert.strictEqual(row.t_tz.getUTCHours(), 10);
                    assert.strictEqual(row.t_tz.getUTCMinutes(), 14);
                    assert.strictEqual(row.t_tz.getUTCSeconds(), 15);
                    assert.strictEqual(row.t_tz.getUTCMilliseconds(), 123);
                }

                // Row 4: string parameter preserved named zone and 4th fractional digit
                assert.strictEqual(rows[3].stored_ts.trim(), '2026-12-05 13:14:15.1234 Europe/Istanbul');
                assert.strictEqual(rows[3].stored_t.trim(), '13:14:15.1234 Europe/Istanbul');
                assert.strictEqual(rows[3].ts_tz.toISOString(), '2026-12-05T10:14:15.123Z');

                // Rows 5 & 7: NULL
                assert.strictEqual(rows[4].ts_tz, null);
                assert.strictEqual(rows[4].t_tz, null);
                assert.strictEqual(rows[6].ts_tz, null);
                assert.strictEqual(rows[6].t_tz, null);
            }
        } finally {
            await db.queryAsync('DROP TABLE TEST_TZ').catch(() => {});
        }
    });

    it('should handle sessionTimeZone option', async (ctx) => {
        if (!supportsTimezone) return ctx.skip();

        const utcConfig = Config.extends(config, { sessionTimeZone: 'UTC' });
        const utcDb = await Firebird.attachAsync(utcConfig);
        try {
            const rows = await utcDb.queryAsync(
                'SELECT CURRENT_TIMESTAMP, CAST(CURRENT_TIMESTAMP AS VARCHAR(60)) AS TXT FROM RDB$DATABASE'
            );
            assert.ok(rows[0].current_timestamp instanceof Date);
            assert.match(rows[0].txt.trim(), /UTC$/);
        } finally {
            await utcDb.detachAsync();
        }
    });
});
