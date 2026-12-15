'use strict';

/**
 * One API, three backends: the same scenarios run against the pure-JS wire
 * protocol (default), the optional native client (`native: true`,
 * node-firebird-driver-native + libfbclient) and the optional embedded
 * WebAssembly engine (`wasm: true`, firebird-wasm).
 *
 * A backend whose package (or libfbclient) is not available is skipped.
 * Set FIREBIRD_REQUIRE_BACKENDS (comma-separated, e.g. "native,wasm") to
 * turn a missing backend into a failure instead, so CI cannot pass by
 * silently skipping one.
 *
 * Differences are encoded per backend: binary BLOBs are reader functions on
 * the wire backend and Buffers on the others (docs/WASM.md "What behaves
 * differently"), and `gaps` names the scenarios a backend cannot pass yet,
 * each with the reason. A gap's test is skipped on that backend only.
 */

const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const assert = require('node:assert');

if (!process.env.FIREBIRD_LOCK) {
    process.env.FIREBIRD_LOCK = os.tmpdir();
}

const Firebird = require('../lib');
const { GDSCode } = require('../lib/gdscodes');
const Const = require('../lib/wire/const');
const Config = require('./config');

const required = (process.env.FIREBIRD_REQUIRE_BACKENDS || '')
    .split(',').map(s => s.trim()).filter(Boolean);

function serverDatabase(tag) {
    return path.join(process.env.FIREBIRD_DATA || Config.testDir,
        `test-api-${tag}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.fdb`);
}

const serverBase = { ...Config.default, lowercase_keys: false, blobAsText: true };

const BACKENDS = [
    {
        name: 'wire',
        available: () => true,
        options: () => ({ ...serverBase, database: serverDatabase('wire') }),
    },
    {
        name: 'native',
        available: () => Firebird.hasNativeDriver(),
        gaps: {
            // node-firebird-driver-native reads every SMALLINT/INTEGER/BIGINT/
            // NUMERIC column as DOUBLE PRECISION (fixMetadata), so values past
            // 2^53 lose precision before the adapter sees them
            exactNumerics: 'numerics arrive as DOUBLE PRECISION from node-firebird-driver-native',
            // its errors carry only the message (no status vector)
            gdscode: 'node-firebird-driver-native errors have no gdscode',
            // not implemented by the native adapter (Dates arrive with ms
            // precision only, the wire strings carry 1/10000 s)
            dateStrings: 'the native adapter does not implement dateStrings',
        },
        options: () => ({ ...serverBase, database: serverDatabase('native'), native: true }),
    },
    {
        name: 'wasm',
        available: () => Firebird.hasWasmDriver(),
        options: () => ({ wasm: true, database: `memory://api-${crypto.randomBytes(4).toString('hex')}`, lowercase_keys: false, blobAsText: true }),
    },
];

/** Read a BLOB value whatever its shape: Buffer, string or wire reader function. */
function readBlob(value) {
    if (value === null || value === undefined || Buffer.isBuffer(value) || typeof value === 'string') {
        return Promise.resolve(value);
    }
    if (typeof value !== 'function') {
        return Promise.reject(new Error('unexpected BLOB value: ' + typeof value));
    }
    return new Promise((resolve, reject) => {
        value((err, name, e) => {
            if (err) return reject(err);
            const chunks = [];
            e.on('data', c => chunks.push(c));
            e.on('end', () => resolve(Buffer.concat(chunks)));
            e.on('error', reject);
        });
    });
}

test('FIREBIRD_REQUIRE_BACKENDS names known, available backends', () => {
    for (const name of required) {
        const backend = BACKENDS.find(b => b.name === name);
        assert.ok(backend, `unknown backend in FIREBIRD_REQUIRE_BACKENDS: ${name}`);
        assert.ok(backend.available(), `required backend "${name}" is not available`);
    }
});

for (const backend of BACKENDS) {
    const describeIf = backend.available() ? describe : describe.skip;

    describeIf(`API on the ${backend.name} backend`, () => {
        let options;
        let db;
        const reattach = (extra) => Firebird.attachAsync({ ...options, ...extra });

        beforeAll(async () => {
            options = backend.options();
            db = await Firebird.createAsync(options);
            await db.queryAsync(`
                CREATE TABLE ITEMS (
                    ID INTEGER NOT NULL PRIMARY KEY,
                    NAME VARCHAR(64),
                    BIG BIGINT,
                    PRICE NUMERIC(10, 2),
                    RATIO DOUBLE PRECISION,
                    FLAG BOOLEAN,
                    BORN DATE,
                    STAMP TIMESTAMP,
                    NOTE BLOB SUB_TYPE TEXT,
                    RAW BLOB SUB_TYPE BINARY
                )`);
            await db.queryAsync(`
                CREATE PROCEDURE COUNT_TO (N INTEGER) RETURNS (I INTEGER, LABEL BLOB SUB_TYPE TEXT) AS
                BEGIN
                    I = 1;
                    WHILE (I <= N) DO BEGIN
                        LABEL = 'item ' || I;
                        SUSPEND;
                        I = I + 1;
                    END
                END`);
            await db.queryAsync(`
                CREATE PROCEDURE ECHO (A INTEGER) RETURNS (B INTEGER, T BLOB SUB_TYPE TEXT) AS
                BEGIN
                    B = A * 2;
                    T = 'echo ' || A;
                END`);
        });

        afterAll(async () => {
            if (db) {
                await db.dropAsync().catch(() => {});
            }
        });

        const sample = {
            ID: 1,
            NAME: 'Zürich ✓',
            BIG: 1234567890123,
            PRICE: 42.5,
            RATIO: 0.125,
            FLAG: true,
            BORN: new Date(2020, 1, 29),
            STAMP: new Date(2024, 5, 30, 13, 14, 15, 678),
            NOTE: 'text blob — ünïcödé',
            RAW: Buffer.from([0, 1, 2, 250, 255]),
        };

        const gaps = backend.gaps || {};
        const testUnlessGap = (gap) => (gaps[gap] ? test.skip : test);

        test('pingAsync resolves', async () => {
            await db.pingAsync();
        });

        test('round-trips typed parameters and values', async () => {
            await db.queryAsync(
                'INSERT INTO ITEMS (ID, NAME, BIG, PRICE, RATIO, FLAG, BORN, STAMP, NOTE, RAW) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
                Object.values(sample));
            await db.queryAsync('INSERT INTO ITEMS (ID) VALUES (?)', [2]);

            const rows = await db.queryAsync('SELECT * FROM ITEMS ORDER BY ID');
            assert.strictEqual(rows.length, 2);
            const [r, nulls] = rows;
            assert.strictEqual(r.ID, 1);
            assert.strictEqual(r.NAME, sample.NAME);
            assert.strictEqual(r.BIG, sample.BIG);
            assert.strictEqual(r.PRICE, sample.PRICE);
            assert.strictEqual(r.RATIO, sample.RATIO);
            assert.strictEqual(r.FLAG, true);
            assert.ok(r.BORN instanceof Date);
            assert.strictEqual(r.BORN.getTime(), sample.BORN.getTime());
            assert.ok(r.STAMP instanceof Date);
            assert.strictEqual(r.STAMP.getTime(), sample.STAMP.getTime());
            assert.strictEqual(r.NOTE, sample.NOTE);
            const raw = await readBlob(r.RAW);
            assert.ok(Buffer.isBuffer(raw) && raw.equals(sample.RAW), 'binary BLOB round-trips');

            for (const key of Object.keys(sample).filter(k => k !== 'ID')) {
                assert.strictEqual(nulls[key], null, `${key} is NULL`);
            }
        });

        test('executeAsync returns rows as arrays', async () => {
            const rows = await db.executeAsync('SELECT ID, NAME FROM ITEMS WHERE ID = ?', [1]);
            assert.deepStrictEqual(rows, [[1, sample.NAME]]);
        });

        test('namedPlaceholders and the db.sql tagged template', async () => {
            const named = await db.queryAsync('SELECT NAME FROM ITEMS WHERE ID = :id', { id: 1 }, { namedPlaceholders: true });
            assert.deepStrictEqual(named, [{ NAME: sample.NAME }]);

            const ids = [1, 2];
            const tagged = await db.sql`SELECT ID FROM ITEMS WHERE ID IN (${ids}) AND ${db.sql('ID')} > ${0} ORDER BY ID`;
            assert.deepStrictEqual(tagged.map(x => x.ID), [1, 2]);
        });

        test('withMeta reports affected rows and fields', async () => {
            const upd = await db.queryAsync('UPDATE ITEMS SET RATIO = RATIO WHERE ID IN (1, 2)', [], { withMeta: true });
            assert.strictEqual(upd.affectedRows, 2);

            const sel = await db.queryAsync('SELECT ID, NAME FROM ITEMS WHERE ID = 1', [], { withMeta: true });
            assert.strictEqual(sel.rows.length, 1);
            assert.deepStrictEqual(sel.fields.map(f => f.alias), ['ID', 'NAME']);
        });

        test('INSERT ... RETURNING returns the row', async () => {
            const ret = await db.queryAsync('INSERT INTO ITEMS (ID, NAME) VALUES (?, ?) RETURNING ID, NAME', [3, 'three']);
            assert.deepStrictEqual(ret, { ID: 3, NAME: 'three' });
        });

        test('selectable procedure rows, including text BLOB outputs', async () => {
            const rows = await db.queryAsync('SELECT * FROM COUNT_TO(?)', [3]);
            assert.deepStrictEqual(rows, [
                { I: 1, LABEL: 'item 1' },
                { I: 2, LABEL: 'item 2' },
                { I: 3, LABEL: 'item 3' },
            ]);
        });

        test('EXECUTE PROCEDURE returns its outputs as one object', async () => {
            const out = await db.queryAsync('EXECUTE PROCEDURE ECHO(?)', [21]);
            assert.deepStrictEqual(out, { B: 42, T: 'echo 21' });
        });

        test('executeBatchAsync inserts every row', async (ctx) => {
            // the wire backend uses the protocol 16 batch API (Firebird 4+)
            if (db.connection && db.connection.accept && db.connection.accept.protocolVersion < Const.PROTOCOL_VERSION16) {
                return ctx.skip();
            }
            await db.executeBatchAsync('INSERT INTO ITEMS (ID, NAME) VALUES (?, ?)', [[10, 'a'], [11, 'b'], [12, 'c']]);
            const rows = await db.queryAsync('SELECT ID FROM ITEMS WHERE ID >= 10 ORDER BY ID');
            assert.deepStrictEqual(rows.map(r => r.ID), [10, 11, 12]);
        });

        test('withTransaction commits, and rolls back when work throws', async () => {
            await db.withTransaction(tx => tx.queryAsync('INSERT INTO ITEMS (ID) VALUES (20)'));
            await assert.rejects(db.withTransaction(async tx => {
                await tx.queryAsync('INSERT INTO ITEMS (ID) VALUES (21)');
                throw new Error('abort');
            }), /abort/);
            const rows = await db.queryAsync('SELECT ID FROM ITEMS WHERE ID IN (20, 21) ORDER BY ID');
            assert.deepStrictEqual(rows.map(r => r.ID), [20]);
        });

        test('savepoint undoes only its own work', async () => {
            await db.withTransaction(async tx => {
                await tx.queryAsync('INSERT INTO ITEMS (ID) VALUES (30)');
                await assert.rejects(tx.savepoint(async sp => {
                    await sp.queryAsync('INSERT INTO ITEMS (ID) VALUES (31)');
                    throw new Error('undo 31');
                }), /undo 31/);
                await tx.savepoint(sp => sp.queryAsync('INSERT INTO ITEMS (ID) VALUES (32)'));
            });
            const rows = await db.queryAsync('SELECT ID FROM ITEMS WHERE ID BETWEEN 30 AND 32 ORDER BY ID');
            assert.deepStrictEqual(rows.map(r => r.ID), [30, 32]);
        });

        test('explicit transactions: uncommitted work is invisible, rollback discards it', async () => {
            const tx = await db.transactionAsync(Firebird.ISOLATION_READ_COMMITTED);
            await tx.queryAsync('INSERT INTO ITEMS (ID) VALUES (40)');
            const inside = await tx.queryAsync('SELECT COUNT(*) AS N FROM ITEMS WHERE ID = 40');
            assert.strictEqual(Number(inside[0].N), 1);
            await tx.rollbackAsync();
            const after = await db.queryAsync('SELECT COUNT(*) AS N FROM ITEMS WHERE ID = 40');
            assert.strictEqual(Number(after[0].N), 0);
        });

        test('errors reject with the engine message', async () => {
            await assert.rejects(db.queryAsync('INSERT INTO ITEMS (ID) VALUES (1)'), (err) => {
                assert.ok(err instanceof Error);
                assert.match(err.message, /violation of PRIMARY or UNIQUE KEY constraint/i);
                return true;
            });
        });

        test('a parameter that cannot be converted rejects the query and keeps the connection', async () => {
            // its conversion throws (as Temporal values' valueOf() does)
            const bad = { valueOf() { throw new TypeError('cannot convert this value'); } };
            await assert.rejects(
                db.queryAsync('SELECT ID FROM ITEMS WHERE BORN = ?', [bad]),
                (err) => err instanceof Error,
            );
            const [r] = await db.queryAsync('SELECT 1 AS N FROM RDB$DATABASE');
            assert.strictEqual(Number(r.N), 1);
        });

        test('a column named __proto__ is an own property, not the row prototype', async () => {
            const db2 = await reattach({ jsonAsObject: true });
            try {
                const [r] = await db2.queryAsync(
                    `SELECT '{"isAdmin": true}' AS "__proto__", 7 AS ID FROM RDB$DATABASE`);
                assert.strictEqual(Object.getPrototypeOf(r), Object.prototype);
                assert.ok(Object.prototype.hasOwnProperty.call(r, '__proto__'));
                assert.strictEqual(r.isAdmin, undefined);
                assert.deepStrictEqual(Object.keys(r), ['__proto__', 'ID']);
            } finally {
                await db2.detachAsync();
            }
        });

        testUnlessGap('gdscode')('errors carry gdscode', async () => {
            await assert.rejects(db.queryAsync('INSERT INTO ITEMS (ID) VALUES (1)'), (err) => {
                assert.strictEqual(err.gdscode, GDSCode.UNIQUE_KEY_VIOLATION);
                return true;
            });
            await assert.rejects(db.queryAsync('SELECT * FROM NO_SUCH_TABLE'), (err) => {
                assert.strictEqual(typeof err.gdscode, 'number');
                assert.match(err.message, /NO_SUCH_TABLE/);
                return true;
            });
        });

        testUnlessGap('exactNumerics')('BIGINT beyond 2^53 and numericMode "string" are exact', async () => {
            await db.queryAsync('INSERT INTO ITEMS (ID, BIG) VALUES (?, ?)', [50, 9007199254740993n]);
            const db2 = await reattach({ numericMode: 'string' });
            try {
                const [r] = await db2.queryAsync('SELECT BIG, PRICE FROM ITEMS WHERE ID IN (1, 50) ORDER BY ID DESC');
                assert.strictEqual(r.BIG, '9007199254740993');
                const [p] = await db2.queryAsync('SELECT PRICE FROM ITEMS WHERE ID = 1');
                assert.strictEqual(p.PRICE, '42.50');
            } finally {
                await db2.detachAsync();
            }
        });

        testUnlessGap('dateStrings')('dateStrings returns dates as text (per query)', async () => {
            const [d] = await db.queryAsync('SELECT BORN FROM ITEMS WHERE ID = 1', [], { dateStrings: true });
            assert.strictEqual(d.BORN, '2020-02-29');
        });

        test('a failed savepoint is rolled back and released', async () => {
            const tx = await db.transactionAsync();
            try {
                await assert.rejects(tx.savepoint(() => { throw new Error('undo'); }), /undo/);
                // already released: releasing it again finds no such savepoint
                await assert.rejects(tx.queryAsync('RELEASE SAVEPOINT NF_SP_1'), /savepoint/i);
            } finally {
                await tx.rollbackAsync();
            }
        });

        test('wire-only transaction options are sent or rejected, never dropped', async () => {
            const wireOnly = { autoReleaseTempBlobId: true };
            if (backend.name === 'wire') {
                // what the server makes of the TPB is covered in transaction-options.js
                return;
            }
            await assert.rejects(db.transactionAsync(wireOnly), /autoReleaseTempBlobId not supported by the .* backend/);
            // the connection stays usable
            const tx = await db.transactionAsync({ isolation: Firebird.ISOLATION_READ_COMMITTED_READ_CONSISTENCY });
            await tx.commitAsync();
        });

        test('resetSessionAsync clears context variables (Firebird 4+)', async () => {
            const get = "SELECT RDB$GET_CONTEXT('USER_SESSION', 'E4') AS V FROM RDB$DATABASE";
            await db.queryAsync("SELECT RDB$SET_CONTEXT('USER_SESSION', 'E4', 'x') AS R FROM RDB$DATABASE");
            const reset = await db.resetSessionAsync();
            const rows = await db.queryAsync(get);
            // false only on a server without session reset (Firebird 3)
            assert.strictEqual(rows[0].V, reset ? null : 'x');
            if (!reset) await db.queryAsync("SELECT RDB$SET_CONTEXT('USER_SESSION', 'E4', NULL) AS R FROM RDB$DATABASE");
        });

        test('pool with resetOnRelease hands out a reset session', async () => {
            const pool = Firebird.pool(1, { ...options, resetOnRelease: true });
            try {
                const first = await pool.getAsync();
                await first.queryAsync("SELECT RDB$SET_CONTEXT('USER_SESSION', 'E4', 'x') AS R FROM RDB$DATABASE");
                const reset = await first.resetSessionAsync();
                const waiting = pool.getAsync();
                first.detach();
                const second = await waiting;
                const rows = await second.queryAsync("SELECT RDB$GET_CONTEXT('USER_SESSION', 'E4') AS V FROM RDB$DATABASE");
                if (reset) assert.strictEqual(rows[0].V, null);
                second.detach();
            } finally {
                await new Promise(resolve => pool.destroy(resolve));
            }
        });

        test('pool leases stop working once released', async () => {
            const pool = Firebird.pool(1, { ...options, leases: true });
            try {
                const first = await pool.getAsync();
                await first.queryAsync('SELECT 1 AS N FROM RDB$DATABASE');
                await first.detachAsync();
                const second = await pool.getAsync();
                await assert.rejects(first.queryAsync('SELECT 1 AS N FROM RDB$DATABASE'),
                    (err) => err.code === 'FIREBIRD_CONNECTION_RELEASED');
                await first.detachAsync(); // no-op: must not release second
                assert.strictEqual(pool.activeCount, 1);
                await second.queryAsync('SELECT 1 AS N FROM RDB$DATABASE');
                await second.detachAsync();
            } finally {
                await new Promise(resolve => pool.destroy(resolve));
            }
        });

        test('Temporal parameters', async (ctx) => {
            const T = globalThis.Temporal;
            if (!T) return ctx.skip();
            const v = (sql) => 'CAST(' + sql + ' AS VARCHAR(60))';
            const rows = await db.queryAsync('SELECT ' + v('CAST(? AS DATE)') + ' AS D, ' + v('CAST(? AS TIME)') + ' AS T, ' +
                v('CAST(? AS TIMESTAMP)') + ' AS TS FROM RDB$DATABASE', [
                T.PlainDate.from('2024-02-29'), T.PlainTime.from('13:14:15.678'), T.PlainDateTime.from('2024-02-29T13:14:15.678'),
            ]);
            assert.deepStrictEqual({ ...rows[0] }, { D: '2024-02-29', T: '13:14:15.6780', TS: '2024-02-29 13:14:15.6780' });
            await assert.rejects(db.queryAsync('SELECT CAST(? AS DATE) AS D FROM RDB$DATABASE', [T.PlainTime.from('10:00')]), TypeError);

            // WITH TIME ZONE needs Firebird 4 (the native backend always
            // reports protocol 20, so ask the server)
            const hasTz = await db.queryAsync("SELECT CAST('12:00:00 UTC' AS TIME WITH TIME ZONE) AS X FROM RDB$DATABASE")
                .then(() => true, () => false);
            if (!hasTz) return;
            const tz = await db.queryAsync('SELECT ' + v('CAST(? AS TIMESTAMP WITH TIME ZONE)') + ' AS Z, ' +
                v('CAST(? AS TIMESTAMP WITH TIME ZONE)') + ' AS I FROM RDB$DATABASE', [
                T.ZonedDateTime.from('2024-03-10T12:34:56.789[Europe/Bucharest]'), T.Instant.from('2024-03-10T10:34:56.789Z'),
            ]);
            assert.deepStrictEqual({ ...tz[0] }, { Z: '2024-03-10 12:34:56.7890 Europe/Bucharest', I: '2024-03-10 10:34:56.7890 UTC' });
        });

        test('temporal option returns Temporal results', async (ctx) => {
            const T = globalThis.Temporal;
            if (!T) return ctx.skip();
            const [r] = await db.queryAsync("SELECT DATE '2024-02-29' AS D, TIME '13:14:15.678' AS T, " +
                "TIMESTAMP '2024-02-29 13:14:15.678' AS TS, CAST(NULL AS DATE) AS N FROM RDB$DATABASE", [], { temporal: true });
            assert.ok(r.D instanceof T.PlainDate && r.D.equals(T.PlainDate.from('2024-02-29')));
            assert.ok(r.T instanceof T.PlainTime && r.T.equals(T.PlainTime.from('13:14:15.678')));
            assert.ok(r.TS instanceof T.PlainDateTime && r.TS.equals(T.PlainDateTime.from('2024-02-29T13:14:15.678')));
            assert.strictEqual(r.N, null);
            const [plain] = await db.queryAsync("SELECT DATE '2024-02-29' AS D FROM RDB$DATABASE");
            assert.ok(plain.D instanceof Date);

            const hasTz = await db.queryAsync("SELECT CAST('12:00:00 UTC' AS TIME WITH TIME ZONE) AS X FROM RDB$DATABASE")
                .then(() => true, () => false);
            if (!hasTz) return;
            const [z] = await db.queryAsync("SELECT TIMESTAMP '2024-07-01 12:00:00.5 Europe/Bucharest' AS Z, " +
                "TIMESTAMP '2024-07-01 12:00:00 +05:30' AS O, TIME '23:30:00 -03:00' AS TT FROM RDB$DATABASE", [], { temporal: true });
            assert.ok(z.Z instanceof T.ZonedDateTime);
            // the wall clock in the value's zone, at the instant the Date results give
            // (an engine without time zone data, as firebird-wasm may be, reads regions as UTC)
            assert.strictEqual(z.Z.toPlainDateTime().toString(), '2024-07-01T12:00:00.5');
            assert.ok(['Europe/Bucharest', 'UTC'].includes(z.Z.timeZoneId), z.Z.timeZoneId);
            const [d] = await db.queryAsync("SELECT TIMESTAMP '2024-07-01 12:00:00.5 Europe/Bucharest' AS Z FROM RDB$DATABASE");
            // (the native backend gives { date, timeZone, offset } by default)
            assert.strictEqual(z.Z.epochMilliseconds, (d.Z instanceof Date ? d.Z : d.Z.date).getTime());
            assert.strictEqual(z.O.toString(), '2024-07-01T12:00:00+05:30[+05:30]');
            assert.strictEqual(z.TT, '23:30:00.0000 -03:00');
        });

        test('credentials may be functions', async () => {
            let calls = 0;
            const password = async () => {
                calls++;
                return options.password || 'masterkey';
            };
            const db2 = await Firebird.attachAsync({ ...options, user: () => options.user || 'SYSDBA', password });
            try {
                const rows = await db2.queryAsync('SELECT 1 AS N FROM RDB$DATABASE');
                assert.strictEqual(Number(rows[0].N), 1);
                assert.strictEqual(calls, 1);
            } finally {
                await db2.detachAsync();
            }
            const boom = new Error('vault unreachable');
            await assert.rejects(Firebird.attachAsync({ ...options, password: () => Promise.reject(boom) }), (err) => err === boom);
        });

        test('pool hands out working connections', async () => {
            const pool = Firebird.pool(2, options);
            try {
                const rows = await pool.withConnection(c => c.queryAsync('SELECT COUNT(*) AS N FROM ITEMS'));
                assert.ok(Number(rows[0].N) > 0);
            } finally {
                await new Promise(resolve => pool.destroy(resolve));
            }
        });

        test('pool onConnect hook and queueTimeoutMillis', async () => {
            let calls = 0;
            let rejectNext = true;
            const pool = Firebird.pool(1, {
                ...options,
                queueTimeoutMillis: 60,
                onConnect: async (c) => {
                    calls++;
                    if (rejectNext) {
                        throw new Error('onConnect rejected');
                    }
                    await c.queryAsync("SELECT RDB$SET_CONTEXT('USER_SESSION', 'E8', 'ok') AS R FROM RDB$DATABASE");
                },
            });
            try {
                await assert.rejects(pool.getAsync(), /onConnect rejected/);
                assert.strictEqual(pool.totalCount, 0);

                rejectNext = false;
                const first = await pool.getAsync();
                assert.strictEqual(calls, 2);
                const [ctxRow] = await first.queryAsync("SELECT RDB$GET_CONTEXT('USER_SESSION', 'E8') AS V FROM RDB$DATABASE");
                assert.strictEqual(ctxRow.V, 'ok');

                // While `first` is held on max=1 pool, a second checkout times out in the queue
                await assert.rejects(pool.getAsync(), (err) => err && err.code === 'FIREBIRD_QUEUE_TIMEOUT');
                await first.detachAsync();

                // Reuse does not re-run onConnect
                const second = await pool.getAsync();
                assert.strictEqual(calls, 2);
                await second.detachAsync();
            } finally {
                await pool.destroyAsync();
            }
        });
    });
}
