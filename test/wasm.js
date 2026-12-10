'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const Firebird = require('../lib');

// Runs the Firebird engine in-process via the optional `firebird-wasm`
// package: no Firebird server is needed, so these tests run anywhere the
// package is installed and are skipped otherwise.
describe('Optional embedded WebAssembly engine (firebird-wasm)', () => {
    const hasWasm = Firebird.hasWasmDriver();

    test('exposes hasWasmDriver(), loadWasmDriver(), and the Firebird.wasm namespace', () => {
        expect(typeof Firebird.hasWasmDriver).toBe('function');
        expect(typeof Firebird.loadWasmDriver).toBe('function');
        expect(typeof hasWasm).toBe('boolean');
        for (const fn of ['attach', 'attachAsync', 'create', 'createAsync', 'attachOrCreate',
            'attachOrCreateAsync', 'drop', 'dropAsync', 'pool']) {
            expect(typeof Firebird.wasm[fn]).toBe('function');
        }
    });

    test('parses ?wasm=true in a connection URI', () => {
        const opts = Firebird.parseConnectionUri('firebird://localhost/tmp/x.fdb?wasm=true');
        expect(opts.wasm).toBe(true);
    });

    const describeIfWasm = hasWasm ? describe : describe.skip;

    describeIfWasm('when firebird-wasm is installed', () => {
        const opts = { wasm: true, database: 'memory://node-firebird-test', lowercase_keys: false };
        let db;

        beforeAll(async () => {
            db = await Firebird.attachAsync(opts);
            await db.queryAsync(`
                CREATE TABLE WASM_ITEMS (
                    ID INTEGER NOT NULL PRIMARY KEY,
                    NAME VARCHAR(64),
                    SCORE NUMERIC(10, 2),
                    BIG BIGINT,
                    NOTES BLOB SUB_TYPE TEXT,
                    RAW_DATA BLOB SUB_TYPE BINARY,
                    D DATE,
                    TS TIMESTAMP,
                    FLAG BOOLEAN
                )
            `);
        }, 60000);

        afterAll(async () => {
            if (db) await db.detachAsync();
        });

        test('pingAsync() works', async () => {
            await expect(db.pingAsync()).resolves.toBeUndefined();
        });

        test('round-trips values with node-firebird conventions', async () => {
            const ts = new Date(2024, 4, 6, 7, 8, 9, 123);
            const plain = await db.queryAsync(
                'INSERT INTO WASM_ITEMS (ID, NAME, SCORE, BIG, NOTES, RAW_DATA, D, TS, FLAG) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
                [1, 'Alpha', 42.5, 9007199254740991, 'Hello wasm', Buffer.from([1, 2, 3, 4]), ts, ts, true]
            );
            expect(plain).toBeUndefined();

            const [row] = await db.queryAsync('SELECT * FROM WASM_ITEMS WHERE ID = ?', [1]);
            expect(row.NAME).toBe('Alpha');
            expect(row.SCORE).toBe(42.5);
            expect(row.BIG).toBe(9007199254740991);
            expect(row.NOTES).toBe('Hello wasm');
            expect(Buffer.isBuffer(row.RAW_DATA)).toBe(true);
            expect(Array.from(row.RAW_DATA)).toEqual([1, 2, 3, 4]);
            expect(row.D).toEqual(new Date(2024, 4, 6));
            expect(row.TS).toEqual(ts);
            expect(row.FLAG).toBe(true);
        });

        test('honours numericMode and dateStrings', async () => {
            const exact = await Firebird.attachAsync({
                ...opts,
                numericMode: 'string',
                dateStrings: ['DATE'],
            });
            try {
                const [row] = await exact.queryAsync('SELECT SCORE, D FROM WASM_ITEMS WHERE ID = 1');
                expect(row).toEqual({ SCORE: '42.50', D: '2024-05-06' });
            } finally {
                await exact.detachAsync();
            }
        });

        test('executeAsync, named placeholders, db.sql and RETURNING', async () => {
            const inserted = await db.queryAsync(
                'INSERT INTO WASM_ITEMS (ID, NAME) VALUES (?, ?) RETURNING ID, NAME',
                [2, 'Beta']
            );
            expect(inserted).toEqual({ ID: 2, NAME: 'Beta' });

            expect(await db.executeAsync('SELECT ID, NAME FROM WASM_ITEMS ORDER BY ID')).toEqual([
                [1, 'Alpha'],
                [2, 'Beta'],
            ]);
            expect(
                await db.queryAsync('SELECT NAME FROM WASM_ITEMS WHERE ID = :id', { id: 2 }, { namedPlaceholders: true })
            ).toEqual([{ NAME: 'Beta' }]);
            expect(await db.sql`SELECT ID FROM WASM_ITEMS WHERE NAME = ${'Alpha'}`).toEqual([{ ID: 1 }]);
        });

        test('withMeta reports affected rows and fields', async () => {
            const upd = await db.queryAsync('UPDATE WASM_ITEMS SET NAME = NAME', [], { withMeta: true });
            expect(upd.affectedRows).toBe(2);
            const sel = await db.queryAsync('SELECT ID FROM WASM_ITEMS', [], { withMeta: true });
            expect(sel.rows).toHaveLength(2);
            expect(sel.fields[0].alias).toBe('ID');
        });

        test('executeBatchAsync inserts multiple rows', async () => {
            const res = await db.executeBatchAsync('INSERT INTO WASM_ITEMS (ID, NAME) VALUES (?, ?)', [
                [10, 'B10'],
                [11, 'B11'],
                [12, null],
            ]);
            expect(res.success).toBe(true);
            expect(res.recordCount).toBe(3);
        });

        test('explicit transactions commit, roll back and isolate', async () => {
            const tx = await db.transactionAsync(Firebird.ISOLATION_READ_COMMITTED);
            await tx.queryAsync('INSERT INTO WASM_ITEMS (ID) VALUES (30)');
            const outside = await db.queryAsync('SELECT COUNT(*) AS C FROM WASM_ITEMS WHERE ID = 30');
            expect(outside[0].C).toBe(0);
            await tx.rollbackAsync();
            await expect(tx.queryAsync('SELECT 1 FROM RDB$DATABASE')).rejects.toThrow(/finished/);

            await db.withTransaction(async (t) => {
                await t.queryAsync('INSERT INTO WASM_ITEMS (ID) VALUES (20)');
                await expect(
                    t.withSavepoint(async () => {
                        await t.queryAsync('INSERT INTO WASM_ITEMS (ID) VALUES (21)');
                        throw new Error('abort savepoint');
                    })
                ).rejects.toThrow('abort savepoint');
            });
            expect(await db.queryAsync('SELECT ID FROM WASM_ITEMS WHERE ID IN (20, 21, 30)')).toEqual([{ ID: 20 }]);

            const retaining = await db.transactionAsync();
            await retaining.queryAsync('INSERT INTO WASM_ITEMS (ID) VALUES (40)');
            await retaining.commitRetainingAsync();
            await retaining.queryAsync('INSERT INTO WASM_ITEMS (ID) VALUES (41)');
            await retaining.commitAsync();
            expect(await db.queryAsync('SELECT COUNT(*) AS C FROM WASM_ITEMS WHERE ID IN (40, 41)')).toEqual([{ C: 2 }]);
        });

        test('writers take turns instead of blocking the event loop on a row lock', async () => {
            const locking = await Firebird.attachAsync({ ...opts, wasmLockTimeout: 200 });
            try {
                const t1 = await locking.transactionAsync();
                await t1.queryAsync('UPDATE WASM_ITEMS SET NAME = ? WHERE ID = 1', ['Locked']);

                // a second writer gets a lock conflict rather than freezing the process
                const err = await locking.transactionAsync().catch((e) => e);
                expect(err).toBeInstanceOf(Error);
                expect(err.gdscode).toBe(335544345); // isc_lock_conflict
                const ISC_TPB_NOWAIT = 7;
                await expect(
                    locking.transactionAsync([...Firebird.ISOLATION_READ_COMMITTED, ISC_TPB_NOWAIT])
                ).rejects.toMatchObject({ gdscode: 335544345 });

                // readers never queue
                const [row] = await locking.queryAsync('SELECT NAME FROM WASM_ITEMS WHERE ID = 1');
                expect(row.NAME).toBe('Alpha');

                // a queued autocommit write runs once the open transaction finishes
                const queued = locking.queryAsync('UPDATE WASM_ITEMS SET NAME = ? WHERE ID = 1', ['Alpha']);
                await t1.commitAsync();
                await queued;
                expect(await locking.queryAsync('SELECT NAME FROM WASM_ITEMS WHERE ID = 1')).toEqual([{ NAME: 'Alpha' }]);
            } finally {
                await locking.detachAsync();
            }
        });

        test('errors carry gdscode and the engine message', async () => {
            const err = await db.queryAsync('INSERT INTO WASM_ITEMS (ID) VALUES (1)').catch((e) => e);
            expect(err).toBeInstanceOf(Error);
            expect(err.gdscode).toBe(335544665); // isc_unique_key_violation
            expect(err.message).toMatch(/^violation of PRIMARY or UNIQUE KEY constraint/);
        });

        test('sequentiallyAsync visits every row', async () => {
            const ids = [];
            await db.sequentiallyAsync('SELECT ID FROM WASM_ITEMS WHERE ID < 3 ORDER BY ID', (row) => ids.push(row.ID));
            expect(ids).toEqual([1, 2]);
        });

        test('Firebird.pool shares one engine per memory:// database', async () => {
            const pool = Firebird.pool(2, opts);
            try {
                const pooled = await pool.getAsync();
                const res = await pooled.queryAsync('SELECT COUNT(*) AS C FROM WASM_ITEMS WHERE ID = 1');
                expect(res).toEqual([{ C: 1 }]);
                await pooled.detachAsync();
            } finally {
                await pool.destroyAsync();
            }
        });

        test('file-backed databases are created, persisted, reopened and dropped', async () => {
            const file = path.join(os.tmpdir(), `node-firebird-wasm-${process.pid}.fdb`);
            fs.rmSync(file, { force: true });
            const fopts = { wasm: true, database: file };

            await expect(Firebird.attachAsync(fopts)).rejects.toMatchObject({ gdscode: 335544344 });

            const created = await Firebird.createAsync(fopts);
            expect(fs.existsSync(file)).toBe(true);
            await created.queryAsync('CREATE TABLE P (ID INTEGER)');
            await created.queryAsync('INSERT INTO P VALUES (7)');
            await created.detachAsync();

            await expect(Firebird.createAsync(fopts)).rejects.toThrow(/already exists/);

            const reopened = await Firebird.attachOrCreateAsync(fopts);
            expect(await reopened.queryAsync('SELECT ID FROM P')).toEqual([{ ID: 7 }]);
            await reopened.dropAsync();
            expect(fs.existsSync(file)).toBe(false);
        }, 60000);

        // The engine's own UTC rendering of a zoned value, as a Date.
        const engineUtc = async (value, type) => {
            const [row] = await db.queryAsync(
                `SELECT CAST(? AS ${type}) AS V,
                        CAST(CAST(? AS ${type}) AT TIME ZONE 'UTC' AS VARCHAR(60)) AS U
                   FROM RDB$DATABASE`, [value, value]);
            const u = row.U.replace(' UTC', '');
            const iso = type.startsWith('TIME ') ? `1970-01-01T${u}` : u.replace(' ', 'T');
            return { value: row.V, expected: new Date(iso.slice(0, 23) + 'Z') };
        };

        test('TIMESTAMP WITH TIME ZONE values are Dates of the instant the engine stores', async () => {
            for (const text of [
                '2024-01-01 00:00:00.0000 -03:00',
                '2024-06-30 23:59:59.1234 +05:30',
                '0050-01-01 00:00:00 +01:00',
                '2024-03-10 12:34:56.789 Europe/Bucharest',
                '2024-11-03 01:30:00 America/New_York',
            ]) {
                const { value, expected } = await engineUtc(text, 'TIMESTAMP WITH TIME ZONE');
                expect(value).toBeInstanceOf(Date);
                expect(value.toISOString()).toBe(expected.toISOString());
            }
        });

        test('TIME WITH TIME ZONE values are Dates on 1970-01-01 UTC, as on the wire protocol', async () => {
            for (const text of ['01:00:00 +03:00', '23:30:00.5 -02:00', '12:34:56.789 Europe/Bucharest']) {
                const { value, expected } = await engineUtc(text, 'TIME WITH TIME ZONE');
                expect(value).toBeInstanceOf(Date);
                expect(value.toISOString()).toBe(expected.toISOString());
            }
            // dateStrings does not apply to zoned types, as on the wire protocol
            const [row] = await db.queryAsync(
                "SELECT CAST('10:00:00 +00:00' AS TIME WITH TIME ZONE) AS T FROM RDB$DATABASE", [], { dateStrings: true });
            expect(row.T).toEqual(new Date(Date.UTC(1970, 0, 1, 10)));
        });

        test('Date parameters of zoned types bind the instant, whatever the session time zone', async () => {
            await db.queryAsync('CREATE TABLE WASM_TZ (TS TIMESTAMP WITH TIME ZONE, T TIME WITH TIME ZONE)');
            const at = new Date(Date.UTC(2024, 5, 1, 10, 20, 30, 456));
            await db.queryAsync("SET TIME ZONE '+07:00'");
            try {
                await db.queryAsync('INSERT INTO WASM_TZ VALUES (?, ?)', [at, at]);
                const [row] = await db.queryAsync(
                    "SELECT TS, T, CAST(TS AT TIME ZONE 'UTC' AS VARCHAR(60)) AS U FROM WASM_TZ");
                expect(row.TS.toISOString()).toBe('2024-06-01T10:20:30.456Z');
                expect(row.T.toISOString()).toBe('1970-01-01T10:20:30.456Z');
                expect(row.U).toBe('2024-06-01 10:20:30.4560 UTC');
            } finally {
                await db.queryAsync('SET TIME ZONE LOCAL');
            }
        });

        test('searchPath and defaultSchema apply to each connection of the shared engine', async () => {
            const name = 'memory://node-firebird-search-path';
            const admin = await Firebird.attachAsync({ wasm: true, database: name });
            await admin.queryAsync('CREATE SCHEMA APP_A');
            await admin.queryAsync('CREATE SCHEMA APP_B');
            await admin.queryAsync('CREATE TABLE APP_A.ITEMS (WHO VARCHAR(10))');
            await admin.queryAsync('CREATE TABLE APP_B.ITEMS (WHO VARCHAR(10))');
            await admin.queryAsync("INSERT INTO APP_A.ITEMS VALUES ('a')");
            await admin.queryAsync("INSERT INTO APP_B.ITEMS VALUES ('b')");

            const a = await Firebird.attachAsync({ wasm: true, database: name, defaultSchema: 'APP_A' });
            const b = await Firebird.attachAsync({ wasm: true, database: name, searchPath: ['APP_B', 'PUBLIC'] });
            try {
                const current = 'SELECT CURRENT_SCHEMA AS S FROM RDB$DATABASE';
                expect(await a.queryAsync('SELECT WHO FROM ITEMS')).toEqual([{ WHO: 'a' }]);
                expect(await b.queryAsync('SELECT WHO FROM ITEMS')).toEqual([{ WHO: 'b' }]);
                expect(await admin.queryAsync(current)).toEqual([{ S: 'PUBLIC' }]);
                expect(await a.queryAsync(current)).toEqual([{ S: 'APP_A' }]);

                const tx = await b.transactionAsync();
                await tx.queryAsync("INSERT INTO ITEMS VALUES ('b2')");
                expect(await a.queryAsync('SELECT COUNT(*) AS C FROM ITEMS')).toEqual([{ C: 1 }]);
                expect(await tx.queryAsync('SELECT COUNT(*) AS C FROM ITEMS')).toEqual([{ C: 2 }]);
                await tx.commitAsync();
                expect(await admin.queryAsync('SELECT COUNT(*) AS C FROM APP_B.ITEMS')).toEqual([{ C: 2 }]);
            } finally {
                await a.detachAsync();
                await b.detachAsync();
                await admin.detachAsync();
            }
        });
    });
});
