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
    });
});
