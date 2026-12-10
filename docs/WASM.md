# Embedded Firebird in WebAssembly (`firebird-wasm`)

[`firebird-wasm`](https://www.npmjs.com/package/firebird-wasm) is the Firebird engine compiled to
WebAssembly. It runs in-process in Node.js, and in the browser inside a Web Worker. You don't need
a server, `libfbclient` or a native addon.

`node-firebird` can use it as an optional backend. Pass `wasm: true` and the normal `Database` and
`Transaction` API (`queryAsync`, `executeAsync`, `executeBatchAsync`, `withTransaction`,
`db.sql`, `pool`, …) runs on the embedded engine instead of the wire protocol.

| Where | Use | Storage |
| :--- | :--- | :--- |
| Node.js (tests, CLIs, desktop and Electron apps, edge caches) | `node-firebird` with `{ wasm: true }` | `memory://name` or a local `.fdb` file |
| Browser (offline-first apps, demos, playgrounds) | `firebird-wasm/browser` directly | `memory://`, IndexedDB, OPFS |

`node-firebird` is a Node.js library (it uses `net`, `fs` and `Buffer`), so it doesn't run in the
browser. In the browser, use `firebird-wasm`'s own API, shown [below](#browser-embedded). The
database file format is the same in both places, so an image you build in one opens in the other.
See [Moving databases between browser, Node and server](#moving-databases-between-browser-node-and-server).

---

## Installation

`firebird-wasm` is an optional peer dependency. It isn't installed with `node-firebird`. Add it
yourself:

```bash
npm install node-firebird firebird-wasm
```

```js
const Firebird = require('node-firebird');

Firebird.hasWasmDriver(); // true when firebird-wasm can be loaded
```

To load the package from a non-standard location, set `FIREBIRD_WASM_PATH`.

---

## Node.js: in-process embedded database

### In-memory database

```js
const Firebird = require('node-firebird');

const db = await Firebird.attachAsync({
    wasm: true,
    database: 'memory://app', // created on first attach, gone after the last detach
    lowercase_keys: true,
});

await db.queryAsync(`
    CREATE TABLE ITEMS (
        ID INTEGER NOT NULL PRIMARY KEY,
        NAME VARCHAR(100),
        PRICE NUMERIC(10, 2),
        CREATED_AT TIMESTAMP
    )`);

await db.queryAsync('INSERT INTO ITEMS VALUES (?, ?, ?, ?)', [1, 'Widget', 9.99, new Date()]);

const rows = await db.sql`SELECT * FROM ITEMS WHERE PRICE < ${20}`;
// [{ id: 1, name: 'Widget', price: 9.99, created_at: 2026-12-09T… }]

await db.detachAsync();
```

A `memory://` database is useful in test suites. Each test file can own a fresh database,
start-up takes a few hundred milliseconds, and nothing needs cleaning up afterwards.

### File-backed database

Give a file path instead of `memory://`. The `.fdb` file is loaded into memory when the database
is opened, and written back to disk (atomically, through a temporary file and a rename) according
to `wasmPersist`:

```js
// fails if the file exists
const db = await Firebird.createAsync({ wasm: true, database: './data/app.fdb' });

// or open an existing file, creating it if it is missing
const db2 = await Firebird.attachOrCreateAsync({
    wasm: true,
    database: './data/app.fdb',
    wasmPersist: 'commit', // default: write the file after every committed write
});
```

| `wasmPersist` | The `.fdb` file is written… | Trade-off |
| :--- | :--- | :--- |
| `'commit'` *(default)* | after every committed write (an autocommitted statement, `commit()`, `executeBatch`) | Durable. Each write rewrites the whole file, so it is slow with large databases. |
| `'detach'` | when the last attachment detaches | Fast. A crash loses everything since the database was opened. |
| `'manual'` | only when you call `await db.persistAsync()` | You choose the checkpoints. |

| Other option | Default | Meaning |
| :--- | :--- | :--- |
| `wasmLockTimeout` | `10000` | How long (ms) a writer waits for the [write lock](#what-behaves-differently) before it fails with `isc_lock_conflict`. `0` fails at once. |
| `wasmOptions` | `{}` | Passed to the `firebird-wasm` engine (`FirebirdBrowser`), e.g. `{ threads: true, encryptionKey }`. |

`Firebird.dropAsync({ wasm: true, database })` (or `db.dropAsync()`) closes the engine and deletes
the file.

### Connection URIs and pools

```js
const pool = Firebird.pool(5, { wasm: true, database: 'memory://cache' });
const db3 = await Firebird.attachAsync('firebird://localhost/data/app.fdb?wasm=true');
```

`Firebird.wasm` exposes the entry points directly: `attach`, `create`, `attachOrCreate`, `drop`,
`pool` and their `…Async` forms.

All attachments to the same database within a process share one engine instance. Pool
connections, and several `attachAsync` calls with the same `database`, see the same data. Each
transaction keeps its normal isolation.

### Reaching firebird-wasm features

A `{ wasm: true }` database also has:

- `db.wasmDatabase`: the underlying `firebird-wasm` `FirebirdBrowser`. Use it for features that
  only `firebird-wasm` has, such as `queryArrow()`, `queryColumnar()`, `snapshot()`, `branch()`,
  `live()` and `dumpDataDir()`.
- `tx.wasmTransaction`: the underlying `firebird-wasm` transaction.
- `db.file`: the absolute path of the backing `.fdb` file (`undefined` for `memory://`).
- `db.persistAsync()`: writes the image to its file now.
- `wasmOptions`: an option object passed to the engine, for example
  `{ wasmOptions: { threads: true, encryptionKey } }`.

### What behaves differently

The adapter converts values to the `node-firebird` conventions. `NUMERIC` and `BIGINT` follow
`numericMode`. `DATE`, `TIME` and `TIMESTAMP` become local-time `Date` objects, or strings with
`dateStrings`. `TIMESTAMP WITH TIME ZONE` and `TIME WITH TIME ZONE` become `Date` objects of the
UTC instant (a time on 1970-01-01 UTC), and a `Date` parameter binds that instant, as on the wire
protocol. `searchPath` and `defaultSchema` work. Binary BLOBs are `Buffer`s and text BLOBs are strings. A single-row `RETURNING` or
`EXECUTE PROCEDURE` returns an object, and plain DML returns `undefined`. `withMeta`, named
placeholders, `transformKeys`/`lowercase_keys`, savepoints, `commitRetaining` and
`diagnostics_channel` events all work. Some things differ from the wire protocol:

- **Engine version.** `firebird-wasm` 0.30 embeds a **Firebird 6.0** engine (ODS 14.0). Your SQL
  sees Firebird 6 behaviour, including SQL schemas (`PUBLIC`).
- **No time zone region data.** `firebird-wasm` 0.30 is built without ICU time zone data, so the
  engine treats a region such as `'Europe/Bucharest'` as UTC (offsets like `'+02:00'` are exact),
  and `RDB$TIME_ZONE_UTIL` fails. Zoned values are read the way the engine stores them. On a build
  with the data, regions are resolved with their real offsets.
- **One session per database.** Every connection to a database shares the engine's single
  session. The adapter switches the session's search path before each statement of a connection
  whose `searchPath` / `defaultSchema` differs from the last one used, but other session state you
  change with `SET` (for example `SET TIME ZONE`) applies to every connection.
- **Server-only features don't exist.** There are no Service Manager calls (`backup`, `restore`,
  traces, users), no `POST_EVENT` subscriptions (`attachEvent`), no wire encryption or
  compression, and no authentication. `user`, `password`, `host` and `port` are ignored.
- **One process per database file.** The engine holds the whole database in memory and doesn't
  lock the `.fdb` file. Don't open the same file from two processes, or from a process and a
  Firebird server, at the same time.
- **Writers take turns, as in SQLite.** `firebird-wasm` starts every transaction in WAIT mode, and
  its engine runs synchronously on the Node.js thread. A statement waiting for a row lock held by
  another transaction in the same process would block the event loop forever, because the code
  that could release the lock never gets to run. So the adapter allows **one read-write transaction
  (or autocommitted write) at a time per database**. Other writers queue. Read-only transactions
  and plain `SELECT`s never queue. A writer that waits longer than `wasmLockTimeout` (default
  `10000` ms) fails with `isc_lock_conflict` (`gdscode` 335544345, `code: 'ELOCKED'`). With
  `isc_tpb_nowait` in the isolation array, it fails at once. One consequence: while your code
  holds a read-write transaction, an autocommitted `db.queryAsync('INSERT …')` on the same
  database waits for that transaction to finish. Do the write inside the transaction instead.
- **Single-threaded engine.** Statements run one at a time on the Node.js main thread. A long query
  blocks the event loop for as long as it runs, so this backend suits embedded workloads, not a
  high-concurrency server.
- **Not supported:** `typeCast`, `blobAsText: false` (BLOBs are always read fully), `queryStream`,
  `batchStream`, scrollable cursors and `statementCacheSize` (the engine caches statements itself).
  Errors carry `gdscode`, `sqlcode` and `sqlState`, but not the full `status` vector.

---

## Browser embedded

In the browser, use `firebird-wasm` directly. It has its own API, shaped like PGlite's. The engine
runs in a dedicated Web Worker and the database persists in IndexedDB or OPFS:

```ts
// firebird-engine-worker.ts: bundle this as its own worker script
import 'firebird-wasm/browser/worker-entry';
```

```ts
// app.ts
import { FirebirdBrowser } from 'firebird-wasm/browser';

const db = new FirebirdBrowser('opfs://todos', {           // or 'idb://todos', 'memory://'
    worker: new Worker(new URL('./firebird-engine-worker.ts', import.meta.url), { type: 'module' }),
    types: { dates: true, bigint: true, binary: true },     // opt-in JS type conversions
});

await db.exec('CREATE TABLE TODOS (ID INTEGER NOT NULL PRIMARY KEY, TITLE VARCHAR(200), DONE BOOLEAN)');
await db.query('INSERT INTO TODOS VALUES (?, ?, ?)', [1, 'Try Firebird in the browser', false]);

const { rows } = await db.query('SELECT * FROM TODOS ORDER BY ID');

// re-runs the callback whenever a referenced table changes
const live = await db.live('SELECT COUNT(*) AS OPEN FROM TODOS WHERE NOT DONE', (rows) => render(rows));

await db.transaction(async (tx) => {
    await tx.query('UPDATE TODOS SET DONE = TRUE WHERE ID = ?', [1]);
});

await live.unsubscribe();
await db.close();
```

What you need to know:

- **Assets.** The package ships `firebird-embedded-st.wasm` (single-threaded, about 2.3 MB
  Brotli-compressed), which needs no special headers, and `firebird-embedded.wasm` (threaded),
  which needs COOP/COEP cross-origin isolation. Copy them, with their `.js` glue files, from
  `node_modules/firebird-wasm/dist/wasm/` to your public folder, and point `locateFile` at them:
  `locateFile: (file) => '/wasm/' + file`.
- **Storage.** `memory://` is discarded on `close()`. `idb://name` (or a bare `name`) persists
  pages to IndexedDB. `opfs://name` writes straight to the Origin Private File System from the
  worker.
- **Multiple tabs.** Web Locks keep a database to one tab by default. Use
  `multiTab: 'shared'` for leader election across tabs.
- **Framework hooks.** Use `firebird-wasm/react`, `/vue`, `/svelte` and `/solid`
  (`useLiveQuery`, …).

For the full browser guide (bundler setup, encryption at rest, sync and replication), see the
[firebird-wasm documentation](https://github.com/mariuz/electric-firebird/tree/main/docs) and the
[live SQL console demo](https://mariuz.github.io/electric-firebird/).

### Sharing code between browser and Node

The `node-firebird` API and the `firebird-wasm` API are different. If one module needs to run in
both places, write it against `firebird-wasm` (`query`, `exec`, `transaction`). In Node, get a
`firebird-wasm` instance from `node-firebird` through `db.wasmDatabase`:

```js
const db = await Firebird.attachAsync({ wasm: true, database: './app.fdb' });
await sharedRepository(db.wasmDatabase); // the same code also runs in the browser
```

---

## Moving databases between browser, Node and server

The database image is a standard Firebird `.fdb` file, so it can move between all three:

```ts
// Browser: export the database (e.g. to download or upload it)
const bytes: Uint8Array = await db.dumpDataDir();

// Browser: start from a .fdb shipped with the app
const seed = new Uint8Array(await (await fetch('/seed.fdb')).arrayBuffer());
const db = new FirebirdBrowser('idb://app', { worker, loadDataDir: seed }); // only used when the database does not exist yet
```

```js
// Node: open that file in-process...
const local = await Firebird.attachAsync({ wasm: true, database: './seed.fdb' });

// ...or attach to it through a Firebird server with the same ODS (Firebird 6.0 / ODS 14.0)
const remote = await Firebird.attachAsync({ host: '127.0.0.1', database: '/srv/seed.fdb', user: 'SYSDBA', password: 'masterkey' });
```

We checked the round trip with `firebird-wasm` 0.30 and a Firebird 6.0 server. A file created
with `{ wasm: true }` opens on the server, and rows the server writes are visible when the file is
reopened with `{ wasm: true }`. Only one of them can have the file open at a time.

---

## Performance

The WASM engine runs in your process, so it has no network round trip. On the same machine, point
lookups take tens of microseconds instead of milliseconds. Throughput depends on the CPU and on how
much of the database fits in memory. Run the benchmarks yourself:

```bash
npm install --no-save firebird-wasm
npm run bench:wasm      # node-firebird ({ wasm: true }) vs the raw firebird-wasm API; no server needed
npm run bench:compare   # adds both WASM columns to the wire/native comparison against a live server
```

For the numbers, and for why in-process and over-the-network results don't compare directly, see
[`benchmarks/COMPARISON.md`](../benchmarks/COMPARISON.md#embedded-webassembly-engine-firebird-wasm).
