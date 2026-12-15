# Pure JavaScript and Asynchronous Firebird client for Node.js

![Firebird Logo](https://firebirdsql.org/file/about/firebird-logo-90.png)

[![NPM version][npm-version-image]][npm-url] [![NPM downloads][npm-downloads-image]][npm-url] [![Mozilla License][license-image]][license-url]

[![NPM](https://nodei.co/npm/node-firebird.png?downloads=true&downloadRank=true)](https://nodei.co/npm/node-firebird/)

## Table of contents

- [Installation](#installation)
- [Usage](#usage) — including [developing the driver](#developing-the-driver)
- [Promises and async/await](#promises-and-asyncawait) — the `*Async` API plus `withConnection` / `withTransaction` helpers
- [Connection types](#connection-types) — connection options, `firebird://` / `inet://` URIs and traditional connection strings, classic connections, pooling
- [Database object (db)](#database-object-db) — database, transaction and statement methods/options
- [Examples](#examples) — parametrized queries, tagged-template queries (sql), named placeholders, nested result tables (nestTables), row-key transforms (transformKeys), result metadata / affected rows (withMeta), custom type parsers (typeCast), BLOBs, streaming big data, transactions, driver events, database events (POST_EVENT), service manager, charsets/encoding, Firebird 3.0–6.0 features
- [Extensive Examples](#extensive-examples) — DECFLOAT/INT128, query cancellation (AbortSignal), batch execution (bulk inserts incl. BLOBs), bulk-insert stream (batchStream), statement timeouts, scrollable cursors, RETURNING multiple rows, SKIP LOCKED, advanced pooling
- [Using node-firebird with Express.js](#using-node-firebird-with-expressjs)
- [FAQ](docs/FAQ.md)
- [Optional backends](#optional-backends) — the native client library (`{ native: true }`) and the embedded WebAssembly engine (`{ wasm: true }`, no server needed)
- [Benchmarks & driver comparison](#benchmarks--driver-comparison)
- [Contributing](#contributing) · [Contributors](#contributors)

## Community & resources

- [Firebird forum](https://groups.google.com/forum/#!forum/node-firebird) on Google Groups — questions and discussion
- [GitHub issues](https://github.com/hgourvest/node-firebird/issues) — bug reports and feature requests; [FAQ](docs/FAQ.md) — answers to recurring questions
- [ROADMAP](ROADMAP.md) — open work; [ROADMAP_DONE](ROADMAP_DONE.md) — shipped work and protocol implementation status
- Embedded Firebird in Node.js and the browser: [WebAssembly guide](docs/WASM.md)
- Driver internals: [SRP authentication protocol](docs/SRP_PROTOCOL.md) · [database encryption key callback](docs/ENCRYPTION_CALLBACK.md)
- Firebird itself: [documentation](https://firebirdsql.org/en/documentation/) · [limits and data types](https://firebirdsql.org/en/firebird-technical-specifications/) · [Twitter/X](https://twitter.com/firebirdsql/) · [Facebook](https://www.facebook.com/FirebirdSQL)

## Installation

```bash
npm install node-firebird
```

The driver is pure JavaScript at runtime — no native addons and no runtime
dependencies. CI runs on Node.js 22, 24 and 26 against Firebird 3, 4, 5 and
6. Node.js 20 reached end of life in April 2026 and is no longer tested.

## Usage

CommonJS and ESM are both first-class (conditional `exports`):

```js
// CommonJS
const Firebird = require('node-firebird');

// ESM — default and named imports both work
import Firebird from 'node-firebird';
import { attach, pool, GDSCode, SQL_TYPES } from 'node-firebird';
```

The documented subpaths keep working in both module systems
(`require('node-firebird/lib/gdscodes')`, …).

TypeScript is fully supported — the driver itself is written in TypeScript and
ships its own type declarations, with generics on the query APIs:

```ts
import * as Firebird from 'node-firebird';
import type { Options, Database } from 'node-firebird';

interface Emp { ID: number; NAME: string }
const rows = await db.queryAsync<Emp>('SELECT ID, NAME FROM EMP');  // Emp[]
db.query<Emp>('SELECT ID, NAME FROM EMP', [], (err, rows) => { /* rows: Emp[] */ });
const r = await db.queryAsync<Emp>('SELECT ...', [], { withMeta: true }); // QueryResult<Emp>
```

### Developing the driver

Since v2.4.0 the driver is written in TypeScript and compiled with the native
TypeScript 7 compiler (`tsc`). The published package ships both the compiled
output and the sources.

**Requirements**

- Node.js >= 20 (CI matrix: 20, 22, 24, 26)
- npm (TypeScript 7 and all tooling are installed as devDependencies — no
  global installs needed)
- a Firebird server on `127.0.0.1:3050` with `SYSDBA`/`masterkey` for the
  integration tests (CI tests against Firebird 3, 4, 5 and 6-snapshot); the
  unit tests under `test/unit/` run without a server

The quickest way to get a test server is Docker:

```bash
docker run -d --name firebird -p 3050:3050 \
  -e FIREBIRD_ROOT_PASSWORD=masterkey \
  firebirdsql/firebird:5
```

**Layout**

- `src/` — the TypeScript sources; this is what you edit
- `lib/` — compiled CommonJS + generated `.d.ts` declarations; build output,
  gitignored — never edit it by hand
- `test/` — vitest suite (integration tests at the top level, server-free
  tests in `test/unit/`; `test/wasm.js` runs on the embedded `firebird-wasm`
  engine, a dev dependency, and needs no server either)
- `benchmarks/` — zero-dependency wire-protocol, live server, driver
  comparison and embedded WASM benchmark suites (see
  [`benchmarks/README.md`](benchmarks/README.md))

**Workflow**

```bash
npm install        # installs deps and builds lib/ via the prepare script
npm run build      # compile src/ -> lib/
npm run typecheck  # type-check sources and tests without emitting
npm run lint       # oxlint
npm test           # build + run the vitest suite (unit + integration)
npm run bench      # run offline wire-protocol & CPU micro-benchmarks
npm run bench:live # run offline + live Firebird server benchmarks
```

### Methods

- `Firebird.escape(value) -> return {String}` - prevent for SQL Injections
- `Firebird.attach(options, function(err, db))` attach a database
- `Firebird.create(options, function(err, db))` create a database
- `Firebird.attachOrCreate(options, function(err, db))` attach or create database
- `Firebird.pool(max, options) -> return {Object}` create a connection pooling
- `Firebird.attachAsync(options) -> Promise<Database>`, `createAsync`, `attachOrCreateAsync`, `dropAsync` — promise counterparts, see [Promises and async/await](#promises-and-asyncawait)

## Promises and async/await

Every callback API has a promise-returning counterpart with an `Async`
suffix, plus two higher-level helpers: `pool.withConnection()` and
`db.withTransaction()`. The callback API is unchanged and the two styles can
be mixed freely, though sticking to one per project keeps code readable.

```js
const Firebird = require('node-firebird');

const pool = Firebird.pool(5, options);

// acquire → work → always release, even when `work` throws
const users = await pool.withConnection((db) =>
    db.queryAsync('SELECT id, name FROM users WHERE plan = ?', ['pro'])
);

// commit on success, rollback on error
await pool.withConnection((db) =>
    db.withTransaction(async (transaction) => {
        await transaction.executeAsync('INSERT INTO audit (msg) VALUES (?)', ['signup']);
        await transaction.executeAsync('UPDATE stats SET signups = signups + 1');
    })
);

await pool.destroyAsync();
```

Available wrappers:

- **module** — `Firebird.attachAsync(options)`, `createAsync`, `attachOrCreateAsync`, `dropAsync`; resolve with a `Database` (or a `ServiceManager` when `options.manager` is `true`)
- **pool** — `pool.getAsync()`, `pool.destroyAsync()`, `pool.withConnection(work)`
- **database** — `db.queryAsync(sql, params?, options?)`, `executeAsync`, `executeBatchAsync(sql, rows, options?)`, `sequentiallyAsync(sql, params?, onRow, options?)`, `transactionAsync(options?)`, `newStatementAsync(sql)`, `attachEventAsync()`, `detachAsync()`, `dropAsync()`, `db.withTransaction(work, options?)`
- **transaction** — `queryAsync`, `executeAsync`, `executeBatchAsync`, `sequentiallyAsync`, `newStatementAsync`, `commitAsync`, `rollbackAsync`, `commitRetainingAsync`, `rollbackRetainingAsync`
- **statement** — `executeAsync(transaction, params?, options?)`, `executeBatchAsync(transaction, rows, options?)`, `fetchAsync`, `fetchScrollAsync`, `fetchAllAsync`, `closeAsync`, `dropAsync`, `releaseAsync`
- **service manager** — every [Service Manager function](#service-manager-functions) has an `*Async` counterpart (`backupAsync`, `restoreAsync`, `getUsersAsync`, `addUserAsync`, `getFbserverInfosAsync`, `startTraceAsync`, …); stream-producing functions resolve with the `Readable`, info functions with the info object

Notes:

- Rejections are always `Error` instances carrying the usual Firebird
  properties (`err.gdscode`, `err.gdsparams`) — see [Using GDS codes](#using-gds-codes).
- `queryAsync` / `executeAsync` resolve with the rows only; column metadata
  is currently available through the callback API only.
- An un-`await`ed rejected promise becomes an unhandled rejection instead of
  a callback error — prefer the `withConnection` / `withTransaction` helpers,
  which guarantee cleanup on every path.
- TypeScript: the async methods accept a row-shape generic, e.g.
  `db.queryAsync<User>(sql, params)` returns `Promise<User[]>`.

## Connection types

### Connection options

Settings you leave out fall back to environment variables first — using
Firebird's own conventions (`ISC_USER` and `ISC_PASSWORD`, the same
variables isql honours) plus `FIREBIRD_HOST`, `FIREBIRD_PORT`,
`FIREBIRD_DATABASE` and `FIREBIRD_ROLE` — and to the built-in defaults
below (SYSDBA / masterkey / 127.0.0.1) only after that. Explicitly
provided options always win, so credentials can stay out of code the
same way `PGUSER`/`PGPASSWORD` work with pg.

```js
var options = {};

options.host = '127.0.0.1';
options.eventHost = undefined; // optional; override the server-advertised host for the auxiliary event connection
options.eventBaseline = false; // optional; emit the first event counter snapshot as 'baseline' instead of 'post_event'
options.port = 3050;
options.database = 'database.fdb';
options.user = 'SYSDBA'; // or a function, sync or async (see Rotating credentials)
options.password = 'masterkey'; // or a function, sync or async (see Rotating credentials)
options.lowercase_keys = false; // set to true to lowercase keys
options.role = null; // default
options.pageSize = 4096; // default when creating database
options.retryConnectionInterval = 1000; // reconnect interval in case of connection drop
options.blobAsText = false; // set to true to get blob as text, only affects blob subtype 1
options.blobChunkSize = 1024; // segment size in bytes used when WRITING blobs (default 1024, max 65535)
options.blobReadChunkSize = 1024; // buffer size in bytes requested per op_get_segment when READING blobs (default 1024, max 65535)
options.encoding = 'UTF8'; // default encoding for connection is UTF-8
options.wireCompression = false; // set to true to enable firebird compression on the wire (works only on FB >= 3 and compression is enabled on server (WireCompression = true in firebird.conf))
options.wireCrypt = Firebird.WIRE_CRYPT_ENABLE; // default; set to Firebird.WIRE_CRYPT_DISABLE to disable wire encryption (FB >= 3)
options.pluginName = undefined; // optional, auto-negotiated (later connections to the same server and user lead with the SRP plugin it accepted, saving a round trip); can be set to Firebird.AUTH_PLUGIN_SRP256, Firebird.AUTH_PLUGIN_SRP, or Firebird.AUTH_PLUGIN_LEGACY
options.authPlugins = undefined; // optional; auth plugins the client accepts, e.g. ['Srp256', 'Srp'] or 'Srp256,Srp' (wire backend). A server asking for any other plugin is refused before the password is used. Default: all SRP variants plus Legacy_Auth; Legacy_Auth (DES-based, also used by Firebird 2.5) becomes opt-in in 3.0, and a login that falls back to it emits a one-time FIREBIRD_LEGACY_AUTH deprecation warning
options.dbCryptConfig = undefined; // optional; database encryption key for encrypted databases. Use 'base64:<value>' for base64-encoded keys or plain text
options.connectTimeout = 10000; // optional; timeout in ms for a single pool.get() attach operation (default: no timeout)
options.socketTimeout = 0; // optional; client-side pending-request watchdog in ms (0 = disabled; rejects stalled requests with ETIMEDOUT and destroys the dead socket)
options.pingIntervalMillis = 0; // optional (pool only); verify idle pooled connections with db.ping() on checkout after sitting idle for this many ms (0 = disabled)
options.pingTimeoutMillis = 5000; // optional (pool only); timeout in ms for the checkout db.ping() probe
options.queueTimeoutMillis = 0; // optional (pool only); max ms a checkout may wait in the queue for a free slot (0 = wait indefinitely; fails with err.code === 'FIREBIRD_QUEUE_TIMEOUT')
options.onConnect = undefined; // optional (pool only); sync or async (db) => ... hook awaited once per new physical connection before its first checkout
options.allowExitOnIdle = false; // optional (pool only); unref idle pooled sockets so they do not keep the Node.js event loop alive
options.enableKeepAlive = true; // TCP keepalive probing to detect dead/stale connections (same option names as mysql2); set to false to disable
options.keepAliveInitialDelay = 60000; // ms a socket must be idle before the first keepalive probe (ignored when enableKeepAlive is false)
options.ipFamily = 4; // optional; force IPv4 (4) or IPv6 (6) when resolving host — also set by inet4:// / inet6:// URIs
options.socketPath = undefined; // optional; Firebird 6 Unix domain socket path instead of host/port — also set by unix://<socket>:<database> strings
options.parallelWorkers = undefined; // optional; request multiple thread workers for maintenance/index tasks (FB >= 5)
options.maxInlineBlobSize = undefined; // optional; threshold size in bytes for inline blob transmission (default 65535, FB >= 5.0.3)
options.maxNegotiatedProtocols = undefined; // optional; cap how many protocol versions are offered, oldest first (default: all, up to Protocol 20; set to 10 to stop at Protocol 19)
options.fetchSize = 200; // rows requested per fetch round-trip when reading results (default 200, max 65535); overridable per query
options.defaultSchema = undefined; // optional; sets session CURRENT_SCHEMA at connect time by putting the schema first in the search path (FB >= 6.0)
options.searchPath = undefined; // optional; ordered list/array of schemas to resolve unqualified object references (FB >= 6.0)
options.owner = undefined; // optional; owner of a newly created database — lets a superuser create a database for another user (create only, FB >= 6.0)
options.jsonAsObject = false; // optional; automatically stringify parameters and parse query results that contain JSON (FB >= 6.0)
options.namedPlaceholders = false; // set to true to allow :name placeholders in SQL with a { name: value } params object (see Named placeholders)
options.nestTables = false; // true nests object rows by source table (row[table][column]); a string separator flattens to 'table<sep>column' keys — see Nested result tables (nestTables). Overridable per query
options.transformKeys = undefined; // 'camel' (FIRST_NAME → firstName) or a (key) => key mapper for object-row keys — see Transforming row keys (transformKeys). Overridable per query
options.numericMode = Firebird.NUMERIC_MODE_LOSSY; // INT64/INT128 result policy: LOSSY (default), SAFE, or STRING
options.dateStrings = false; // true (or ['DATE', 'TIME', 'TIMESTAMP']) returns zone-less temporal columns as exact stored strings with 4 fractional digits instead of JS Date; overridable per query
options.temporal = false; // true returns DATE / TIME / TIMESTAMP as Temporal.PlainDate / PlainTime / PlainDateTime and TIMESTAMP WITH TIME ZONE as a ZonedDateTime (Node 26+); overridable per query
options.typeCast = undefined; // optional; custom type parser called for every result column value (see Custom type parsers)
options.statementCacheSize = 0; // optional; per-connection LRU cache of prepared statements, 0 = disabled (see Prepared-statement cache)
```

### Rotating credentials

`user` and `password` may be functions, sync or async. The driver calls them for each new connection: every attach, every connection a pool opens, and every automatic reconnect. A pool then picks up a rotated password without being rebuilt:

```js
const pool = Firebird.pool(10, {
    host: 'db.internal',
    database: '/data/app.fdb',
    user: 'APP',
    password: async () => (await secrets.get('firebird/app')).password,
});
```

- A connection reused from the pool's idle list doesn't call them again.
- If a function throws or rejects, the attach (or the pool checkout) fails with that error. A result that is not a string fails with a `TypeError`.
- The options object you pass keeps its functions; the driver works on a copy.
- This works on the wire, native and WASM backends.

### Connection URI strings

Everywhere an options object is accepted — `attach`, `create`,
`attachOrCreate`, `drop`, `Firebird.pool()` and their `*Async`
counterparts — a `firebird://` URI string works too, which is handy for
12-factor apps and containers that configure the database via a single
environment variable:

```js
const db = await Firebird.attachAsync(process.env.DATABASE_URL);
// e.g. DATABASE_URL=firebird://SYSDBA:masterkey@db.example.com:3050//var/fb/prod.fdb?encoding=UTF8

const pool = Firebird.pool(10,
    'firebird://app:secret@localhost/appdb?lowercase_keys=true&idleTimeoutMillis=30000');
```

The database part after `host[:port]/` can be:

| URI | database |
| :--- | :--- |
| `firebird://host/employee` | the alias `employee` |
| `firebird://host//var/fb/prod.fdb` | `/var/fb/prod.fdb` (explicit absolute path) |
| `firebird://host/var/fb/prod.fdb` | `/var/fb/prod.fdb` (a database part with `/` is a path — aliases cannot contain slashes) |
| `firebird://host/C:/fbdata/prod.fdb` | the Windows path `C:/fbdata/prod.fdb` |

Query parameters map 1:1 onto the connection options above and are coerced
to the right type (`?pageSize=8192&lowercase_keys=true&wireCompression=1`).
Credentials and paths are URL-decoded, so reserved characters can be
percent-encoded (`p%40ss` for `p@ss`); `user`/`password` may alternatively
be passed as query parameters. IPv6 hosts use brackets:
`firebird://[::1]:3050/employee`. The parser is exported as
`Firebird.parseConnectionUri(uri)` if you need the resulting options object.

Firebird's own URL-style connection strings (Firebird 3+) are accepted with
the same rules, so a string that works with isql works here unchanged:

| URI | meaning |
| :--- | :--- |
| `inet://host/employee` | same as `firebird://host/employee` |
| `inet://host:3051//var/fb/prod.fdb` | host, port and an absolute path |
| `inet4://host/employee` | resolve `host` as IPv4 only (sets `ipFamily: 4`) |
| `inet6://[::1]/employee` | IPv6 only (sets `ipFamily: 6`) |

`inet://` strings may carry credentials and query options exactly like
`firebird://` ones. The Windows-only shared-memory and named-pipe
transports `xnet://` and `wnet://` are rejected.

### Unix domain sockets (Firebird 6)

A Firebird 6 server can also listen on a Unix domain socket
(`RemoteServiceUnixSocket` in `firebird.conf`), using the same wire
protocol. Connect with the `socketPath` option or Firebird's own
`unix://<socket path>:<database>` string:

```js
const db = await Firebird.attachAsync({
  socketPath: '/run/firebird/firebird.sock',
  database: '/db/mydb.fdb',
  user: 'SYSDBA',
  password: 'masterkey',
});

// or, with the default credentials / environment defaults:
const db2 = await Firebird.attachAsync('unix:///run/firebird/firebird.sock:employee');
```

`host`, `port`, `ipFamily` and the TCP keepalive options are ignored when
`socketPath` is set. Events work too: the server opens a second socket
(`fb_event.<pid>.<n>`) in the directory of the main one, and the driver
connects to that name in the directory of *its* `socketPath`, so a socket
bind-mounted from a container under a different path still works. The
client needs permission to connect to both sockets (directory group or the
server's umask).

### Traditional connection strings (old style)

The classic Firebird connection string format — the same
`[host[/port]:]{path | alias}` strings isql and the other Firebird tools
use — is accepted everywhere too:

```js
const db = await Firebird.attachAsync('db.example.com/3051:/var/fb/prod.fdb');
```

| Connection string | meaning |
| :--- | :--- |
| `employee` | the alias `employee` on `127.0.0.1:3050` |
| `/var/fb/prod.fdb` | a path on `127.0.0.1:3050` |
| `db.example.com:employee` | the alias `employee` on `db.example.com:3050` |
| `db.example.com/3051:/var/fb/prod.fdb` | host and explicit port |
| `myserver:C:\fbdata\prod.fdb` | a Windows path behind a host |
| `C:\fbdata\prod.fdb` | a single character before `:` is a drive letter, not a host (same rule as Firebird) |
| `[::1]/3050:employee` | IPv6 hosts use brackets |

Unlike `firebird://` URIs, traditional strings carry no credentials or
options — the driver defaults apply (`SYSDBA`/`masterkey`, port 3050), and
the port must be numeric (`/etc/services` names are not resolved). Use the
URI form or an options object when you need to set anything else.
`Firebird.parseConnectionString(str)` parses both forms and is what
`attach`/`create`/`pool` use internally for string arguments.

### Classic

```js
Firebird.attach(options, function (err, db) {
  if (err) throw err;

  // db = DATABASE
  db.query('SELECT * FROM TABLE', function (err, result) {
    // IMPORTANT: close the connection
    db.detach();
  });
});
```

### Pooling

```js
// 5 = the number is count of opened sockets
var pool = Firebird.pool(5, options);

// Get a free pool
pool.get(function (err, db) {
  if (err) throw err;

  // db = DATABASE
  db.query('SELECT * FROM TABLE', function (err, result) {
    // IMPORTANT: release the pool connection
    db.detach();
  });
});

// Destroy pool
pool.destroy();
```

#### Pool events and metrics

The pool is an `EventEmitter` and exposes live counters, following the
`pg.Pool` conventions:

```js
const pool = Firebird.pool(10, {
    ...options,
    idleTimeoutMillis: 30000,   // close connections idle for 30s…
    min: 2,                     // …but always keep 2 alive
    connectTimeout: 5000,
    maxUses: 7500,              // retire a connection after 7500 checkouts (pg's maxUses)
    maxLifetimeMillis: 3600000, // …or 1h after creation (Postgres.js's max_lifetime)
    pingIntervalMillis: 15000,  // verify connections idle >= 15s with op_ping on checkout
    pingTimeoutMillis: 2000,    // bound the checkout ping round-trip to 2s
    resetOnRelease: true,       // ALTER SESSION RESET on release (Firebird 4+)
    leases: true,               // each get() returns a lease that stops working after detach()
    onConnect: async (db) => {  // run once per new physical connection before its first checkout (pg 8.20)
        await db.queryAsync("SELECT RDB$SET_CONTEXT('USER_SESSION', 'APP', 'api') AS R FROM RDB$DATABASE");
    },
    queueTimeoutMillis: 2000,   // bound how long get() waits in the queue for a free slot (Postgres.js queue_timeout)
    allowExitOnIdle: true,      // unref idle sockets so the process can exit naturally (pg allowExitOnIdle)
});

pool.on('connect', (db) => console.log('new server connection'));
pool.on('acquire', (db) => console.log('connection handed to a caller'));
pool.on('release', (db) => console.log('connection returned to the pool'));
pool.on('remove',  (db) => console.log('connection closed & removed'));
pool.on('error',   (err, db) => console.error('background pool error', err));

// live metrics — e.g. for a /health endpoint or periodic monitoring
console.log({
    total:   pool.totalCount,   // physical connections (idle + in use)
    idle:    pool.idleCount,    // available in the pool
    active:  pool.activeCount,  // handed out to callers
    waiting: pool.waitingCount, // get() calls queued for a free slot
});
```

- `idleTimeoutMillis` closes connections that sat idle in the pool for that
  long, never shrinking below `min` — long-lived pools no longer hold every
  connection they ever created (issue [#329](https://github.com/hgourvest/node-firebird/issues/329)).
  The sweep also evicts idle connections whose socket has died, so callers
  don't receive them after a server restart (issue [#343](https://github.com/hgourvest/node-firebird/issues/343)).
- `maxUses` and `maxLifetimeMillis` **recycle** physical connections: a
  worn-out or over-age connection is closed for good when returned to the
  pool (lifetime is also enforced on idle connections by the sweep, even
  below `min`) and a replacement is created on demand. Recycling bounds
  server-side resource drift on long-lived connections. Both default to 0
  (off).
- `pingIntervalMillis` verifies connections that have sat idle for at least
  that many milliseconds by issuing a lightweight wire `db.ping()` (`op_ping`)
  before handing them out. If the ping fails or exceeds `pingTimeoutMillis`,
  the dead/blackholed connection is evicted (`remove` + `error` events) and a
  healthy replacement is acquired transparently.
- `resetOnRelease` runs `ALTER SESSION RESET` on every connection returned
  to the pool (Firebird 4+; nothing is sent to older servers), so the next
  borrower does not inherit `USER_SESSION` context variables, rows of
  `ON COMMIT PRESERVE ROWS` temporary tables, or session settings such as
  `SET TIME ZONE` and `SET BIND`. The connection is handed out again only
  after the server has answered. A connection released with a transaction
  still open cannot be reset: it is closed (`error` + `remove` events) and
  replaced on demand. `db.resetSessionAsync()` runs the same reset by hand.
- `leases` makes every `get()` return a new lease instead of the pooled
  `Database` object. Until its `detach()` the lease behaves like the
  Database: it is a `Proxy` over it, so `instanceof` and every method work.
  After release, its methods fail with a `FIREBIRD_CONNECTION_RELEASED`
  error: promises reject, callbacks receive the error, and other calls
  throw. A second `detach()` does nothing. Code that keeps a reference
  after release therefore can neither run statements in the next
  borrower's session nor release the next borrower's connection.
  Transactions and statements obtained through the lease are not wrapped.
- `onConnect(db)` runs once for each new physical connection the pool opens
  (sync or async) and is awaited before that connection's first checkout and
  before `'connect'` / `'acquire'` fire (`pg` 8.20). It receives the
  underlying `Database` even when `leases: true`. If it throws or rejects,
  the checkout fails with that error and the connection is closed instead of
  entering the pool. Reusing an idle connection does not call it again (note
  that `resetOnRelease: true` clears session state on release).
- `queueTimeoutMillis` caps how long a `get()` / `getAsync()` call may wait
  in the queue when all `max` slots are busy (Postgres.js `queue_timeout`).
  On expiry the checkout fails with `err.code === 'FIREBIRD_QUEUE_TIMEOUT'`
  and leaves the queue. Once a free slot is granted, opening a new connection
  is bounded by `connectTimeout` rather than `queueTimeoutMillis`.
- `allowExitOnIdle` unrefs pooled sockets while they sit idle in the pool
  and refs them again when checked out (`pg` `allowExitOnIdle`), so idle
  connections do not prevent a script or worker process from exiting once its
  work is done.
- `error` is a background-error channel (idle eviction failures and the
  like); unlike a plain `EventEmitter`, it is only emitted when a listener
  is attached, so existing applications keep working unchanged.
- Metrics are plain getters — reading them has no side effects.

#### Multi-host pooling (PoolCluster)

For primary/replica topologies (Firebird 4+ logical replication) or plain
redundancy, `Firebird.poolCluster` manages one pool per named node with
pattern-based selection and automatic failover — the mysql2 `PoolCluster`
model:

```js
const cluster = Firebird.poolCluster({
  defaults: { user: 'SYSDBA', password: 'masterkey', database: '/data/app.fdb', connectTimeout: 5000 },
  nodes: {
    primary:  { host: 'db-primary' },
    replica1: { host: 'db-replica-1' },
    replica2: { host: 'db-replica-2' },
  },
  max: 4,                    // per-node pool size
  selector: 'rr',            // 'rr' | 'random' | 'order' (first online match)
  removeNodeErrorCount: 5,   // offline a node after N consecutive connection failures
  restoreNodeTimeout: 30000, // put it back into rotation after 30s (0 = manual restore())
});

// writes go to the primary, reads round-robin across replicas
await cluster.withConnection('primary', db => db.queryAsync('UPDATE ...'));
const rows = await cluster.withConnection('replica*', db => db.queryAsync('SELECT ...'));

// or bind a pattern once (mysql2's cluster.of)
const replicas = cluster.of('replica*', 'rr');
const db = await replicas.getAsync();  // release with db.detach(), as with a plain pool
```

A failed connection attempt marks the node and **fails over** to the next
matching online node; only when every candidate has failed does the call
error (set `connectTimeout` in `defaults` so dead-but-routable hosts fail
fast). Nodes taken offline emit `'offline'`, restorations emit
`'online'`, and `cluster.status()` returns per-node
`{ online, errorCount, totalCount, idleCount, activeCount, waitingCount }`
for monitoring. Each node's pool is a regular
[connection pool](#pool-events-and-metrics) — health checks, idle
reaping, `maxUses`/`maxLifetimeMillis` recycling and keepalive all apply
per node. `add(name, overrides)` / `remove(name)` manage nodes at
runtime; `destroy()` closes everything.

#### Advanced Pooling Features

The pool implementation includes several safeguards for reliability:

1.  **Connection Timeout**: Use `options.connectTimeout` to prevent the pool from hanging if a server accepts the TCP connection but fails to respond to the Firebird wire protocol (e.g., during high load or authentication stalls).
2.  **Pool Destruction**: Calling `pool.destroy()` now immediately drains the `pending` queue, notifying all waiting callers with an error. It also prevents any further `pool.get()` calls.
3.  **Slot Recovery**: If a connection attempt times out, the pool slot is correctly freed so subsequent requests can be served. Late-arriving connections are automatically discarded to prevent resource leaks.
4.  **Idle Reaping & Health**: `idleTimeoutMillis`/`min` shrink the pool when traffic drops and evict dead idle connections (see [Pool events and metrics](#pool-events-and-metrics)).

#### Pool Lifecycle State Diagram

```mermaid
stateDiagram-v2
    [*] --> Active
    Active --> Destroying: pool.destroy()
    Destroying --> Destroyed: all connections detached
    Destroyed --> [*]

    state Active {
        [*] --> Idle
        Idle --> Creating: pool.get() [no idle db]
        Creating --> InUse: attach() success
        Creating --> Idle: attach() failure/timeout
        Idle --> InUse: pool.get() [idle db exists]
        InUse --> Idle: db.detach()
    }

    state Destroying {
        [*] --> DrainingPending
        DrainingPending --> DetachingIdle
        DetachingIdle --> WaitingForInUse
        WaitingForInUse --> [*]
    }
```

#### Connect Timeout Sequence

```mermaid
sequenceDiagram
    participant User
    participant Pool
    participant Firebird
    User->>Pool: pool.get()
    Pool->>Pool: increment _creating
    Pool->>Pool: start timer (connectTimeout)
    Pool->>Firebird: attach(options)
    Note over Firebird: Server accepts TCP but hangs
    Pool-->>Pool: timer expires
    Pool->>Pool: decrement _creating
    Pool-->>User: callback(Error: Connection timeout)
    Note over Firebird: Server eventually responds
    Firebird-->>Pool: attach callback(db)
    Pool->>Firebird: db.detach() (discard late connection)
```

## Database object (db)

### Database Methods

- `db.query(query, [params], function(err, result), options)` - classic query, returns Array of Object
- `db.execute(query, [params], function(err, result), options)` - classic query, returns Array of Array
- `db.executeBatch(query, rows, function(err, result), options)` - bulk execution in one round-trip, all-or-nothing (FB >= 4.0, see [Batch Execution](#batch-execution-firebird-40))
- `db.sequentially(query, [params], function(row, index), function(err), options)` - sequentially query
- `db.detach(function(err))` detach a database
- `db.transaction(options, function(err, transaction))` create transaction
- `db.createTablespace(name, filePath, function(err, result))` - Create a physical tablespace (FB >= 6.0)
- `db.alterTablespace(name, filePath, function(err, result))` - Alter an existing tablespace physical location (FB >= 6.0)
- `db.dropTablespace(name, function(err, result))` - Drop a tablespace (FB >= 6.0)
- `db.createSchema(schemaName, [tablespaceName], function(err, result))` - Create a schema/namespace, optionally binding it to a tablespace (FB >= 6.0)
- `db.dropSchema(schemaName, [{ cascade, ifExists }], function(err, result))` - Drop a schema (FB >= 6.0). Without `cascade` the server refuses a schema that still has objects; with it, they are dropped too. `ifExists` makes a missing schema a no-op.

### Transaction options

```js
const options = {
    autoCommit: false,
    autoUndo: true,
    isolation: Firebird.ISOLATION_READ_COMMITTED,
    ignoreLimbo: false,
    readOnly: false,
    wait: true,
    waitTimeout: 0,
    // the options below are optional and supported by the wire backend only
    snapshotNumber: undefined,      // Firebird 4+: share another transaction's snapshot
    autoReleaseTempBlobId: false,   // Firebird 5+
    reserving: [],                  // tables to lock at start (SQL RESERVING)
};
```

- **`ISOLATION_READ_COMMITTED_READ_CONSISTENCY`** (Firebird 4+): each statement sees one consistent snapshot of committed data. With the server's default `ReadConsistency = 1`, every READ COMMITTED transaction already runs this way.
- **`snapshotNumber`** (Firebird 4+): starts a SNAPSHOT transaction that sees the database as another transaction does. Read the number there with `RDB$GET_CONTEXT('SYSTEM', 'SNAPSHOT_NUMBER')`; that transaction must still be active. Implies `ISOLATION_REPEATABLE_READ` when `isolation` is not given.
- **`autoReleaseTempBlobId`** (Firebird 5+): releases a temporary BLOB id as soon as it has been used.
- **`reserving`**: locks tables when the transaction starts. Each entry is `{ table, schema?, mode?: 'read' | 'write', lock?: 'shared' | 'protected' | 'exclusive' }`; the defaults are `'read'` and `'shared'`. Table and schema names are matched as stored, so unquoted names are upper case. `schema` needs Firebird 6.

```js
const source = await db.transactionAsync(Firebird.ISOLATION_REPEATABLE_READ);
const [{ SN }] = await source.queryAsync(
    "SELECT RDB$GET_CONTEXT('SYSTEM', 'SNAPSHOT_NUMBER') AS SN FROM RDB$DATABASE");
// a second transaction (on any connection) that sees exactly what `source` sees
const twin = await db.transactionAsync({ snapshotNumber: SN });

const tx = await db.transactionAsync({
    isolation: Firebird.ISOLATION_REPEATABLE_READ,
    reserving: [{ table: 'ORDERS', schema: 'PUBLIC', mode: 'write', lock: 'protected' }],
});
```

The native and WASM backends reject `snapshotNumber`, `autoReleaseTempBlobId` and `reserving` rather than ignore them.

### Transaction methods

- `transaction.query(query, [params], function(err, result), options)` - classic query, returns Array of Object
- `transaction.execute(query, [params], function(err, result), options)` - classic query, returns Array of Array
- `transaction.executeBatch(query, rows, function(err, result), options)` - bulk execution with per-record errors (FB >= 4.0, see [Batch Execution](#batch-execution-firebird-40))
- `transaction.sequentially(query, [params], function(row, index), function(err), options)` - sequentially query
- `transaction.commit(function(err))` commit current transaction
- `transaction.rollback(function(err))` rollback current transaction

### Statement options 

```js
const options = {
  timeout: 1000, // Statement timeout in ms, default is 0 (no timeout)
  fetchSize: 5000, // Rows per fetch round-trip, overrides the connection option (default 200, max 65535)
}
```

## Examples

### Parametrized Queries

### Parameters

```js
Firebird.attach(options, function (err, db) {
  if (err) throw err;

  // db = DATABASE
  db.query(
    'INSERT INTO USERS (ID, ALIAS, CREATED) VALUES(?, ?, ?) RETURNING ID',
    [1, "Pe'ter", new Date()],
    function (err, result) {
      console.log(result[0].id);
      db.query(
        'SELECT * FROM USERS WHERE Alias=?',
        ['Peter'],
        function (err, result) {
          console.log(result);
          db.detach();
        }
      );
    }
  );
});
```

### Tagged-template queries (sql)

`db.sql` / `transaction.sql` offer a Postgres.js-style tagged-template API
on top of the regular parameter machinery. Interpolated values are bound
as positional parameters — never concatenated into the SQL — so the API is
injection-safe by construction:

```js
const id = 2;
const rows = await db.sql`SELECT NAME FROM EMP WHERE ID = ${id}`;
// → executes  SELECT NAME FROM EMP WHERE ID = ?  with params [2]
```

The returned query is a **lazy thenable**: it runs when awaited (or via
`.then`/`.catch`/`.finally`), exactly once. Until then it can be embedded
in another tag as a **fragment**, splicing its text and parameters in
place:

```js
const filter = db.sql`DEPT_ID = ${1} AND ACTIVE = ${true}`;
const rows = await db.sql`SELECT * FROM EMP WHERE ${filter} ORDER BY ID`;
```

Arrays expand to placeholder lists (for `IN`), and calling the tag with a
string produces a safely quoted, dot-qualified **identifier** for dynamic
table/column names:

```js
await db.sql`SELECT * FROM EMP WHERE ID IN (${[1, 2, 3]})`;

const col = 'NAME';
await db.sql`SELECT ${db.sql(col)} FROM ${db.sql('S1.EMP')}`;
// → SELECT "NAME" FROM "S1"."EMP"
```

`.options({...})` attaches per-query options (`timeout`, `signal`,
`nestTables`, …), `.withMeta()` executes resolving the
[full result object](#result-metadata-and-affected-rows-withmeta), and
`.toQuery()` returns the compiled `{ text, params }` without executing —
handy for logging and tests:

```js
const r = await db.sql`UPDATE EMP SET ACTIVE = false WHERE ID = ${9}`.withMeta();
// r.affectedRows === 1
```

Sharp edges, made loud instead of silent: a query executes once, in the
shape of its first consumer — consuming it again in the *other* shape
(plain `await` after `.withMeta()`, or vice versa) throws, as does
`.options()` after execution. Interpolating an **empty array** throws
(it would compile to invalid SQL like `IN ()`), and circular fragments
are rejected instead of overflowing the stack. The compiled text is
positional-only, so the [named placeholders](#named-placeholders)
rewriter is disabled for tagged queries — PSQL `:variable` references
in an `EXECUTE BLOCK` template are safe even with `namedPlaceholders:
true` on the connection.

### Named placeholders

With the `namedPlaceholders: true` connection option, SQL may use `:name`
markers and parameters may be passed as a values-by-name object instead of
a positional array. The rewrite happens client-side before the statement is
prepared, so it works on every Firebird version; positional `?` arrays keep
working unchanged on the same connection.

```js
const db = await Firebird.attachAsync({ ...options, namedPlaceholders: true });
// or: firebird://user:pass@host/db?namedPlaceholders=true

const rows = await db.queryAsync(
  'SELECT * FROM USERS WHERE ALIAS = :alias AND CREATED > :since',
  { alias: 'Peter', since: new Date(2026, 0, 1) });

// A name may repeat — it binds once per occurrence:
await db.queryAsync(
  'SELECT * FROM T WHERE A = :v OR B = :v', { v: 42 });

// Batch rows can be objects too (Firebird 4.0+):
await db.executeBatchAsync(
  'INSERT INTO USERS (ID, ALIAS) VALUES (:id, :alias)',
  [{ id: 1, alias: 'a' }, { id: 2, alias: 'b' }]);
```

Placeholders inside string literals (`'...'`), quoted identifiers (`"..."`),
comments and `q'{...}'` alternative literals are left untouched. A key
present with value `null` binds SQL `NULL`; a *missing* key raises
`Missing value for named placeholder(s): ...`.

The scanner has no SQL grammar, so inside an `EXECUTE BLOCK` body every
PSQL `:variable` reference looks like a placeholder too. The option is
therefore off by default — and can be disabled for a single statement with
the per-query option:

```js
await db.queryAsync(execBlockSql, [], { namedPlaceholders: false });
```

#### Firebird 6: server-side named parameters

Firebird 6 parses `:name` itself. On such a server (detected once per
connection through `fb_info_features`), the wire backend sends the SQL
unchanged and binds a values-by-name object by the parameter names the
server reports, so:

- `EXECUTE BLOCK` bodies work with `namedPlaceholders: true`: only the
  parameters in its header are parameters.
- A repeated name is **one** parameter, typed by the server across all of
  its uses (with a positional array, pass one value per distinct name, in
  order of first appearance).
- Unquoted names are reported in upper case, as identifiers are: the key
  `id` binds `:id`; a quoted `:"Id"` needs the key `Id`.
- Mixing `?` and `:name` in one statement is rejected by the server.
- Even without `namedPlaceholders`, a values-by-name object binds `:name`
  markers on Firebird 6; a missing name is an error, never a silent `NULL`.

```js
await db.queryAsync(
  'EXECUTE BLOCK (x INTEGER = :x) RETURNS (r INTEGER) AS ' +
  'DECLARE y INTEGER; BEGIN y = :x * 2; r = y; SUSPEND; END',
  { x: 21 });
```

Older servers keep the client-side rewrite described above. The native and
WASM backends always use the client-side rewrite.

### Nested result tables (nestTables)

In a `JOIN`, columns sharing a name overwrite each other in object rows —
`SELECT EMP.ID, DEPT.ID ...` leaves only one `ID` key. The `nestTables`
option (same as mysql2's) qualifies row keys by source table instead. It is
accepted at connection level and per query; the per-query value wins.

With `nestTables: true` each row nests one sub-object per table:

```js
const rows = await db.queryAsync(
  'SELECT EMP.ID, EMP.NAME, DEPT.ID, DEPT.NAME FROM EMP JOIN DEPT ON DEPT.ID = EMP.DEPT_ID',
  [], { nestTables: true });
// rows[0] = { EMP: { ID: 10, NAME: 'Ada' }, DEPT: { ID: 1, NAME: 'Engineering' } }
```

With a string separator the keys stay flat but qualified:

```js
const rows = await db.queryAsync(sql, [], { nestTables: '_' });
// rows[0] = { EMP_ID: 10, EMP_NAME: 'Ada', DEPT_ID: 1, DEPT_NAME: 'Engineering' }
```

The table qualifier is the query's relation alias when one is used, the
table name otherwise — so self-joins nest cleanly:

```js
const rows = await db.queryAsync(
  'SELECT E.NAME, B.NAME FROM EMP E LEFT JOIN EMP B ON B.ID = E.BOSS_ID',
  [], { nestTables: true });
// rows[0] = { E: { NAME: 'Grace' }, B: { NAME: 'Ada' } }
```

Expression columns (no source table) qualify as `''`, exactly like mysql2:
they land under the `''` key when nesting (`row[''].ANSWER`) and get the
bare separator prefix in separator mode (`row._ANSWER`) — always prefixing
keeps qualified keys collision-free (a bare expression alias could
otherwise collide with a real `table<sep>column` key). Keys honour
`lowercase_keys`, and the option composes with
`typeCast`, `blobAsText` and `queryStream`. Object rows only: `db.execute`
array rows are positional and need no qualification. Works on every
supported Firebird version (the source-table metadata comes from the
statement describe, available since Firebird 2.0).

### Transforming row keys (transformKeys)

`transformKeys` rewrites object-row keys — the counterpart of
Postgres.js's `transform`. The built-in `'camel'` maps `FIRST_NAME` →
`firstName`; a custom `(key) => key` mapper gives full control. Accepted
at connection level and per query (per-query wins):

```js
const rows = await db.queryAsync('SELECT EMP_ID, FIRST_NAME FROM EMP_INFO', [],
  { transformKeys: 'camel' });
// rows[0] = { empId: 1, firstName: 'Ada' }
```

The transform runs after `lowercase_keys` and applies to both parts of
[`nestTables`](#nested-result-tables-nesttables) keys (`row.e.empId`).
Column *metadata* — `withMeta` `fields` and the `typeCast` hook — keeps
the raw server aliases. A custom mapper that throws falls back to the
untransformed key (with a console warning) rather than corrupting the
row decode.

### Result metadata and affected rows (withMeta)

By default, queries deliver bare rows and DML row counts are not reported.
The per-query `withMeta: true` option switches the result (callback and
promise APIs alike) to a full result object, the counterpart of pg's
`{ rows, rowCount, fields }` and mysql2's `affectedRows`:

```js
const r = await db.queryAsync('UPDATE EMP SET ACTIVE = false WHERE DEPT_ID = ?', [1],
  { withMeta: true });
// r = {
//   rows: undefined,            // rows array (SELECT), row object (RETURNING), or undefined
//   fields: [...],              // per-column metadata (see below)
//   affectedRows: 2,            // what the server actually changed
//   recordCounts: { selectCount: 0, insertCount: 0, updateCount: 2, deleteCount: 0 },
//   warnings: [],               // isc_arg_warning entries from the execute response
// }
```

For DML (`INSERT`/`UPDATE`/`DELETE`, including `... RETURNING` and
`EXECUTE PROCEDURE`), `affectedRows` is the server-reported count
(`isc_info_sql_records`) and `recordCounts` breaks it down per verb — this
costs one extra lightweight info request per statement, which is why the
option is opt-in. For `SELECT`, `affectedRows` is simply the number of rows
returned (pg's `rowCount` convention) with no extra round-trip, and
`recordCounts` is absent.

Each entry in `fields` describes one output column — the same vocabulary
the [typeCast hook](#custom-type-parsers-typecast) receives, plus
nullability and the relation alias/schema:

```js
{ type: 448, typeName: 'VARYING', subType: 4, scale: 0, length: 80,
  nullable: true, field: 'NAME', relation: 'EMP', relationAlias: '',
  relationSchema: 'PUBLIC', alias: 'NAME' }
```

(`relationSchema` is filled on Firebird 6.0+; `subType` of a text column is
its character-set id.) In TypeScript, `queryAsync<T>(sql, params,
{ withMeta: true })` resolves to `QueryResult<T>` automatically. Server
warnings attached to any response — not just queries — are also emitted as
[`'warning'` driver events](#driver-events).

The option is honoured by `query`/`execute` (and their `*Async` wrappers),
on databases and transactions alike. It is ignored by the streaming APIs
(`sequentially`, `queryStream` — rows bypass the result there) and by
`executeBatch` (which has its own completion shape). For `EXECUTE
PROCEDURE`, `affectedRows` reflects DML the procedure performed — a
procedure that only returns values reports 0 alongside its row.

### Fixed-point numeric results (numericMode)

Firebird sends `BIGINT`, `INT128`, and the `NUMERIC`/`DECIMAL` types backed by
them as signed integer coefficients plus a decimal scale. JavaScript numbers
cannot represent every INT64 or INT128 coefficient exactly. The connection
option `numericMode` controls how those result values are exposed:

| Mode | Result policy |
| :--- | :--- |
| `Firebird.NUMERIC_MODE_LOSSY` | INT64-backed values are returned as `number`, losing precision beyond the safe integer range; INT128 returns a `number` for a safe coefficient and an exact scaled `string` for an unsafe one. |
| `Firebird.NUMERIC_MODE_SAFE` | Safe coefficients are returned as `number`; unsafe coefficients as exact scaled `string`. |
| `Firebird.NUMERIC_MODE_STRING` | All values are returned as exact scaled `string`. |

`LOSSY` decodes INT64-backed values through JavaScript `Number`, so a
coefficient beyond JavaScript's safe integer range loses digits silently.
INT128 instead takes a mixed path: a coefficient inside the inclusive safe
range is returned as a scaled `number`, and one outside it — in either
direction — is returned as an exact scaled `string`, formatted just as
`STRING` would format it. The result type of an INT128 column therefore
depends on the value:

```js
// numericMode: LOSSY, INT128 column
// coefficient 12345, scale -2   -> 123.45   (number)
// coefficient -12345, scale -2  -> -123.45  (number)
// coefficient 2^127-1, scale 0  -> '170141183460469231731687303715884105727'
// coefficient -2^127, scale 0   -> '-170141183460469231731687303715884105728'
```

Use `SAFE` or `STRING` when a stable result type matters. `LOSSY` remains the
default so that adding `numericMode` does not silently change result types for
applications upgrading from earlier node-firebird releases.

`SAFE` tests the raw integer coefficient against JavaScript's inclusive safe
range (`Number.MIN_SAFE_INTEGER` through `Number.MAX_SAFE_INTEGER`) before
applying its scale. `STRING` provides a stable result type and retains zeroes
implied by the declared scale:

```js
const db = await Firebird.attachAsync({
    ...options,
    numericMode: Firebird.NUMERIC_MODE_STRING,
});

// BIGINT 42                     -> '42'
// DECIMAL coefficient 420000,-4 -> '42.0000'
```

Every declared scale is supported in all three modes, including the 18
fractional digits an INT64-backed `NUMERIC(18,18)` allows and the 38 an INT128
column can declare. A Firebird coefficient represents `value * 10^scale`, so
the positive scales that dialect 1 and some legacy metadata still produce
scale the value up rather than down.

The string literals `'lossy'`, `'safe'`, and `'string'` are accepted too,
including in connection URIs (`?numericMode=safe`). `NULL` remains `null` in
every mode. The option does not change `FLOAT`, `DOUBLE`, `DECFLOAT`, or input
parameter encoding. A `SAFE` result returned as a number still has the normal
IEEE-754 behavior of JavaScript fractional numbers; use `STRING` when the
decimal representation itself must remain exact.

### Exact DATE, TIME and TIMESTAMP strings (dateStrings)

By default, zone-less `DATE`, `TIME`, and `TIMESTAMP` columns decode to local
JavaScript `Date` objects. Because a JavaScript `Date` is an epoch-millisecond
instant projected through the client's local time zone, it cannot represent
wall times that fall inside a local daylight-saving spring-forward gap (for
example `2015-03-29 03:30:00` in `Europe/Istanbul` or `2024-03-10 02:30:00` in
`America/New_York`) and drops Firebird's fourth fractional second digit
(100-microsecond precision, `.SSSS`).

Set `dateStrings: true` (on the connection/pool options, in a connection URI as
`?dateStrings=true`, or per query) to decode those columns directly from their
wire values as exact strings:

| SQL type | `dateStrings` format | Example |
| --- | --- | --- |
| `DATE` | `YYYY-MM-DD` | `'2024-06-01'` |
| `TIME` | `HH:MM:SS.ffff` | `'12:34:56.7894'` |
| `TIMESTAMP` | `YYYY-MM-DD HH:MM:SS.ffff` | `'2015-03-29 03:30:00.0000'` |

Pass an array of type names (e.g. `dateStrings: ['TIMESTAMP']` or
`?dateStrings=DATE,TIMESTAMP`) to decode only selected types as strings while
keeping `Date` objects for the rest. Binding wall-clock strings back to `DATE`,
`TIME`, or `TIMESTAMP` parameters (including in `executeBatch`) also encodes
the Modified Julian Day and 100-microsecond ticks directly without passing
through `new Date()`.

### Temporal parameters

`Temporal` values (a global in Node 26, or a polyfill on older Node) can be
passed as query parameters on every backend, in `executeBatch` too:

| Value | `DATE` / `TIME` / `TIMESTAMP` | `... WITH TIME ZONE` (Firebird 4+) |
| --- | --- | --- |
| `Temporal.PlainDate` | its date (midnight for a `TIMESTAMP`) | that date, in the session time zone |
| `Temporal.PlainTime` | its time (`TIME` only) | that time, in the session time zone |
| `Temporal.PlainDateTime` | its date and time | that wall time, in the session time zone |
| `Temporal.ZonedDateTime` | its wall-clock date and time | the instant, in its own time zone |
| `Temporal.Instant` | the local wall clock, as for a `Date` | the instant, in UTC |

```js
await db.queryAsync('INSERT INTO EVENTS (DAY, STARTS_AT, AT) VALUES (?, ?, ?)', [
    Temporal.PlainDate.from('2024-06-30'),
    Temporal.PlainDateTime.from('2024-06-30T09:15:00.1234'),
    Temporal.ZonedDateTime.from('2024-06-30T09:15:00[Europe/Bucharest]'),
]);
```

- Values keep Firebird's full precision of 100 µs on the wire and WASM
  backends. Smaller fractions are truncated. The native backend binds with
  millisecond precision.
- A `PlainTime` is refused for a `DATE` or `TIMESTAMP` parameter, and a
  `PlainDate` for a `TIME` parameter. Both throw a `TypeError`, and the
  connection stays usable.
- `executeBatch` sends binary messages, so a `WITH TIME ZONE` column there
  needs a `ZonedDateTime` or an `Instant`. The value is stored in UTC.
- The native backend needs a `ZonedDateTime` or an `Instant` for a
  `WITH TIME ZONE` parameter, for the same reason.
- Any other column type receives the value's ISO text, and `db.escape()`
  writes a Firebird literal.

### Temporal results

With `temporal: true` (a connection option, overridable per query),
temporal columns come back as `Temporal` values instead of `Date` objects:

| Column type | Result |
| --- | --- |
| `DATE` | `Temporal.PlainDate` |
| `TIME` | `Temporal.PlainTime` |
| `TIMESTAMP` | `Temporal.PlainDateTime` |
| `TIMESTAMP WITH TIME ZONE` | `Temporal.ZonedDateTime`, in the value's own zone |
| `TIME WITH TIME ZONE` | a string, as Firebird writes it: `'12:34:56.7890 Europe/Bucharest'` |

```js
const db = await Firebird.attachAsync({ ...options, temporal: true });
const [row] = await db.queryAsync('SELECT DAY, STARTS_AT, AT FROM EVENTS');
row.DAY.toString();       // '2024-06-30'
row.STARTS_AT.toString(); // '2024-06-30T09:15:00.1234'
row.AT.toString();        // '2024-06-30T09:15:00+03:00[Europe/Bucharest]'
```

- Values keep Firebird's full precision of 100 µs on the wire and WASM
  backends. The native backend reads through node-firebird-driver, which
  gives milliseconds.
- Temporal has no time of day with a zone, so `TIME WITH TIME ZONE` stays
  text. Its wall time in a region uses that region's offset on 2020-01-01,
  as Firebird does.
- A type listed in `dateStrings` stays a string.
- Without a `Temporal` global, attaching with `temporal: true`, or a
  query with `{ temporal: true }`, fails with an error saying so.
- The WASM engine resolves `WITH TIME ZONE` values from their text. It may
  have no time zone data, and then it reads every region as UTC. The
  results say UTC too, as its `Date` results do. A wall time that a
  daylight-saving fold repeats resolves to the earlier instant.

### Custom type parsers (typeCast)

The `typeCast` connection option lets you override how column values are
decoded, per SQL type or per column — the same idea as mysql2's `typeCast`
and pg's `setTypeParser`. The hook is called for **every column value of
every result row** (including `NULL`s); whatever it returns becomes the
value in the row. Call `next()` to get the value the driver would produce
by default (after `blobAsText` / `jsonAsObject` are applied).

```js
const Firebird = require('node-firebird');

Firebird.attach({
    ...options,
    typeCast: (column, next) => {
        // dates as ISO strings instead of Date objects
        if (column.typeName === 'DATE') {
            const v = next();
            return v === null ? null : v.toISOString().slice(0, 10);
        }
        return next(); // everything else: default decoding
    },
}, (err, db) => { /* ... */ });
```

`column` describes the result column:

| Property   | Meaning                                                             |
| :--------- | :------------------------------------------------------------------ |
| `type`     | Firebird SQL type code — compare against `Firebird.SQL_TYPES.*`      |
| `typeName` | Friendly name: `'VARYING'`, `'INT64'`, `'DATE'`, `'BLOB'`, ...       |
| `subType`  | Column subtype (`1` = text for BLOBs)                                |
| `scale`    | Negative decimal scale for `NUMERIC`/`DECIMAL` (e.g. `-2`)           |
| `length`   | Declared length in bytes                                             |
| `field`    | Column name in the table                                             |
| `relation` | Table name                                                           |
| `alias`    | SELECT-list alias (the row key for object rows)                      |

Notes:

- The hook runs after [`numericMode`](#fixed-point-numeric-results-numericmode).
  Calling `String(next())` cannot recover digits already lost by lossy
  numeric decoding; select `SAFE` or `STRING` when exact coefficients matter.
- Non-text BLOB columns reach the hook as the usual asynchronous fetch
  function; text BLOBs with `blobAsText: true` reach it as the resolved
  string.
- The hook must be a **pure function** of its inputs: when a response
  spans multiple TCP packets the affected rows can be decoded more than
  once, calling the hook again for the same value.
- The hook runs for every value on the hot row-decoding path — keep it
  cheap, and prefer dispatching on `column.type`/`column.typeName` early.
- Exceptions thrown by the hook are caught: the default value is used and
  a warning is printed. A throw cannot be allowed to escape into the wire
  decoder, so validate inside the hook and encode failures in the value.

### Prepared-statement cache

Setting `statementCacheSize` keeps a per-connection LRU cache of prepared
statements (like mysql2's statement cache): running the same SQL string
again transparently reuses the already-prepared server-side statement,
skipping the prepare round-trip. No API changes are needed — `db.query`,
`tx.query`, `sequentially`, `executeBatch` and the `*Async` wrappers all
benefit automatically.

```js
Firebird.attach({ ...options, statementCacheSize: 100 }, (err, db) => {
    // the second identical query reuses the prepared statement
    db.query('SELECT * FROM t WHERE id = ?', [1], () => {
        db.query('SELECT * FROM t WHERE id = ?', [2], () => { /* ... */ });
    });
});
```

How it works:

- The number is the maximum of **idle** statements kept per connection;
  the least-recently-used statement is dropped when the limit is exceeded.
- A cached statement leaves the cache while in use, so concurrent runs of
  the same SQL never share a server-side cursor — extra preparations run
  in parallel and only one goes back into the cache.
- Statements that failed and DDL statements are never cached.
- Cache keys are exact SQL strings (after the `namedPlaceholders`
  rewrite), so use parametrized queries to get hits.
- The legacy `cacheQuery: true` / `maxCachedQuery` options remain
  supported and now map onto the same LRU cache (with a default limit of
  100 instead of the old unbounded map).

> **Note (DDL):** a statement prepared before a metadata change (e.g.
> `ALTER TABLE`) may fail when reused. If you mix DDL with hot queries on
> the same connection, keep the cache small or disabled.

### Streaming rows with queryStream

`db.queryStream(sql, params, options)` returns an **object-mode
`Readable`** emitting one row per chunk — the counterpart of
`pg-query-stream` and mysql2's `.stream()`. It is built on
`sequentially()`'s backpressure: fetching from the server pauses while
the stream's buffer is full and resumes as the consumer drains it, so
constant memory is used regardless of the result size.

```js
const { pipeline } = require('stream/promises');

// async iteration
for await (const row of db.queryStream('SELECT * FROM big_table')) {
    console.log(row.ID);
}

// or piping into any Writable/Transform (HTTP response, CSV encoder, ...)
await pipeline(
    db.queryStream('SELECT * FROM big_table WHERE grp = ?', [42]),
    myCsvTransform,
    res);
```

- `db.queryStream` runs in its own transaction (like `db.query`);
  `transaction.queryStream` runs inside your transaction, which is *not*
  committed when the stream ends.
- Destroying the stream early — including an error mid-`pipeline()` —
  aborts the fetch and releases the statement; the connection stays
  usable.
- Options: everything `query` accepts (e.g. `signal`), plus
  `highWaterMark` (rows buffered before fetching pauses, default 16) and
  `asObject: false` for array rows.
- Rows go through the regular decode path, so `typeCast`, `blobAsText`
  and `jsonAsObject` all apply.

### Tablespaces and Schema Partitioning (Firebird 6.0+)

For Firebird 6.0+ (Protocol 20+), you can create and manage physical tablespace locations and logical schema namespaces, optionally partitioning schemas into specific physical tablespaces.

```js
Firebird.attach(options, function (err, db) {
  if (err) throw err;

  // 1. Create a physical tablespace mapping to a physical storage location
  db.createTablespace('FAST_TS', '/ssd/fast_data.ts', function (err, result) {
    if (err) throw err;
    console.log('Tablespace FAST_TS created successfully');

    // 2. Create a schema namespace and partition it into the FAST_TS tablespace
    db.createSchema('MYSCHEMA', 'FAST_TS', function (err, result) {
      if (err) throw err;
      console.log('Schema MYSCHEMA partitioned to FAST_TS');

      // 3. Drop tablespace when no longer needed
      // db.dropTablespace('FAST_TS', function (err, result) { ... });

      db.detach();
    });
  });
});
```

### Native JSON Data Type Support (Firebird 6.0+)

By enabling the `jsonAsObject` connection parameter, the driver will automatically serialize JavaScript objects/arrays passed as query parameters to JSON strings, and automatically parse returned JSON text/BLOB columns back into JavaScript objects/arrays.

```js
const options = {
    // ...other connection options
    jsonAsObject: true,
    blobAsText: true  // recommended to read text BLOBs as strings
};

Firebird.attach(options, function (err, db) {
  if (err) throw err;

  const data = { name: 'Alice', age: 30, roles: ['admin', 'user'] };

  db.query(
    'INSERT INTO USERS (ID, PROFILE_JSON) VALUES (?, ?)',
    [1, data],
    function (err, result) {
      if (err) throw err;

      db.query(
        'SELECT PROFILE_JSON FROM USERS WHERE ID = ?',
        [1],
        function (err, result) {
          if (err) throw err;
          // PROFILE_JSON is automatically parsed back to a JavaScript object
          console.log(result[0].profile_json); // { name: 'Alice', age: 30, roles: ['admin', 'user'] }
          db.detach();
        }
      );
    }
  );
});
```

### SQL-Standard ROW Type (Firebird 6.0+)

Firebird 6.0+ supports the SQL-standard `ROW` type representing composite records / tuples (e.g. `ROW(id INT, name VARCHAR(20))`). Since the database server compiles row value expressions into individual scalar columns/parameters at the wire interface, you can pass individual parameters or tuple arrays natively:

```js
Firebird.attach(options, function (err, db) {
  if (err) throw err;

  // Use a row value expression / tuple comparison
  db.query(
    'SELECT * FROM USERS WHERE (ID, NAME) = (ROW(?, ?))',
    [1, 'Alice'],
    function (err, rows) {
      if (err) throw err;
      console.log(rows);
      db.detach();
    }
  );
});
```

For PSQL block declarations (triggers, procedures), you can declare and use `ROW`/`RECORD` variables (such as `DECLARE VARIABLE myrow ROW(id INT, name VARCHAR(20))`) directly within the compiled SQL strings executed via `db.query` or `db.execute`.

### BLOB (stream)

```js
Firebird.attach(options, function (err, db) {
  if (err) throw err;

  // db = DATABASE
  // INSERT STREAM as BLOB
  db.query(
    'INSERT INTO USERS (ID, ALIAS, FILE) VALUES(?, ?, ?)',
    [1, 'Peter', fs.createReadStream('/users/image.jpg')],
    function (err, result) {
      // IMPORTANT: close the connection
      db.detach();
    }
  );
});
```

### BLOB (buffer)

```js
Firebird.attach(options, function (err, db) {
  if (err) throw err;

  // db = DATABASE
  // INSERT BUFFER as BLOB
  db.query(
    'INSERT INTO USERS (ID, ALIAS, FILE) VALUES(?, ?, ?)',
    [1, 'Peter', fs.readFileSync('/users/image.jpg')],
    function (err, result) {
      // IMPORTANT: close the connection
      db.detach();
    }
  );
});
```

### Reading Blobs (Asynchronous)

```js
Firebird.attach(options, function (err, db) {
  if (err) throw err;

  // db = DATABASE
  db.query('SELECT ID, ALIAS, USERPICTURE FROM USER', function (err, rows) {
    if (err) throw err;

    // first row
    rows[0].userpicture(function (err, name, e) {
      if (err) throw err;

      // +v0.2.4
      // e.pipe(writeStream/Response);

      // e === EventEmitter
      e.on('data', function (chunk) {
        // reading data
      });

      e.on('end', function () {
        // end reading
        // IMPORTANT: close the connection
        db.detach();
      });
    });
  });
});
```

### Reading Multiples Blobs (Asynchronous)

```js
Firebird.attach(options, (err, db) => {
  if (err) throw err;

  db.transaction(Firebird.ISOLATION_READ_COMMITTED, (err, transaction) => {
    if (err) {
      throw err;
    }

    transaction.query('SELECT FIRST 10 * FROM JOB', (err, result) => {
      if (err) {
        transaction.rollback();
        return;
      }

      const arrBlob = [];
      for (const item of result) {
        const fields = Object.keys(item);
        for (const key of fields) {
          if (typeof item[key] === 'function') {
            item[key] = new Promise((resolve, reject) => {
              // the same transaction is used (better performance)
              // this is optional
              item[key](transaction, (error, name, event, row) => {
                if (error) {
                  return reject(error);
                }

                // reading data
                let value = '';
                event.on('data', (chunk) => {
                  value += chunk.toString('binary');
                });
                event.on('end', () => {
                  resolve({ value, column: name, row });
                });
              });
            });
            arrBlob.push(item[key]);
          }
        }
      }

      Promise.all(arrBlob)
        .then((blobs) => {
          for (const blob of blobs) {
            result[blob.row][blob.column] = blob.value;
          }

          transaction.commit((err) => {
            if (err) {
              transaction.rollback();
              return;
            }

            db.detach();
            console.log(result);
          });
        })
        .catch((err) => {
          transaction.rollback();
        });
    });
  });
});
```

### Optimizing BLOB Read/Write Chunk Sizes

When working with large blobs (especially over remote or high-latency connections), you can configure the chunk/segment sizes to minimize the number of network round-trips:

*   **blobChunkSize**: The segment size in bytes used when writing blobs (default: `1024`, maximum: `65535`).
*   **blobReadChunkSize**: The buffer size in bytes requested per segment read operation when reading blobs (default: `1024`, maximum: `65535`).

For example, setting `blobReadChunkSize: 65535` requests 64KB segments at a time, resulting in up to 64x fewer network packets/round-trips when reading large blobs.

```js
var options = {
    host: '127.0.0.1',
    port: 3050,
    database: 'database.fdb',
    user: 'SYSDBA',
    password: 'masterkey',
    blobChunkSize: 65535,      // Minimize write round-trips
    blobReadChunkSize: 65535   // Minimize read round-trips
};

Firebird.attach(options, function (err, db) {
  if (err) throw err;

  // Insert/Read operations will use the configured 64KB chunk sizes
  db.detach();
});
```

### Streaming a big data

`db.query` / `db.execute` buffer the **entire** result set into memory as an array before your callback runs — fine for small/medium results, but a poor fit for big tables or unbounded exports (this is what causes "Sequential heap limit / allocation failed"-style errors on very large result sets). `db.sequentially` / `transaction.sequentially` stream rows one at a time to an `on(row, index)` callback instead: node-firebird never accumulates the rows itself, so memory use stays flat regardless of table size (the `rows` argument passed to the completion callback is always `[]`).

```js
Firebird.attach(options, function (err, db) {
  if (err) throw err;

  // db = DATABASE
  db.sequentially(
    'SELECT * FROM BIGTABLE',
    function (row, index) {
      // EXAMPLE
      stream.write(JSON.stringify(row));
    },
    function (err) {
      // END
      // IMPORTANT: close the connection
      db.detach();
    }
  );
});
```

#### Backpressure

Rows are still fetched from the server in batches (200 rows per round-trip by default, see `fetchSize` below) as fast as your `on` callback returns. If you're forwarding each row to something that can fall behind (an HTTP response, a file write stream, a rate-limited API), declare `on` with a third `next` parameter — or return a `Promise` — and node-firebird will wait for you to call it (or for the promise to resolve) before fetching or processing the next row:

```js
db.sequentially(
  'SELECT * FROM BIGTABLE',
  function (row, index, next) {
    // Only ask for the next row once the downstream write has drained.
    if (outputStream.write(JSON.stringify(row) + '\n')) {
      next();
    } else {
      outputStream.once('drain', next);
    }
  },
  function (err) {
    db.detach();
  }
);
```

#### Do / Don't

- **Do** use `sequentially` for large tables, full-table exports, or any query whose row count you can't bound in advance.
- **Do** use the 3-arg `on(row, index, next)` form (or return a `Promise` from `on`) when writing rows to something that applies its own backpressure, so unprocessed rows can't pile up faster than they're consumed.
- **Don't** use `db.query` / `db.execute` for big or unbounded result sets — both build the full array in memory before your callback ever runs.
- **Don't** assume the 2-arg `on(row, index)` form throttles you — it only guarantees node-firebird itself won't buffer rows; if your handler does async work without waiting on it (e.g. fire-and-forget writes), buffering can still build up on the *consumer* side.

#### Fetch size

Every batch of rows is a separate network round-trip, so on a high-latency link a large result set spends most of its time waiting for the next batch. `fetchSize` (connection option, overridable per query, default `200`, maximum `65535`) sets how many rows are requested per round-trip; it applies to `query`, `execute`, `sequentially` and `queryStream`:

```js
// 20 round-trips instead of 500 for 100k rows
db.query('SELECT * FROM BIGTABLE', [], function (err, rows) {
  // ...
}, { fetchSize: 5000 });
```

Larger batches use more memory per batch and delay the first row of a stream slightly; with backpressure (`next` / `queryStream`) a whole batch is buffered before fetching pauses. The server may return fewer rows than requested: Firebird ends a batch after 16 network packets, so for wide rows the effective batch size is lower.

### Transactions

**Transaction types:**

- `Firebird.ISOLATION_READ_UNCOMMITTED`
- `Firebird.ISOLATION_READ_COMMITTED`
- `Firebird.ISOLATION_REPEATABLE_READ`
- `Firebird.ISOLATION_SERIALIZABLE`
- `Firebird.ISOLATION_READ_COMMITTED_READ_ONLY`
- `Firebird.ISOLATION_READ_COMMITTED_READ_CONSISTENCY` (Firebird 4+)

```js
Firebird.attach(options, function (err, db) {
  if (err) throw err;

  // db = DATABASE
  db.transaction(
    Firebird.ISOLATION_READ_COMMITTED,
    function (err, transaction) {
      transaction.query(
        'INSERT INTO users VALUE(?,?)',
        [1, 'Janko'],
        function (err, result) {
          if (err) {
            transaction.rollback();
            return;
          }

          transaction.commit(function (err) {
            if (err) transaction.rollback();
            else db.detach();
          });
        }
      );
    }
  );
});
```

#### Savepoints

`transaction.savepoint(work)` runs `work` inside a savepoint (Firebird
1.5+): on resolve the savepoint is **released**, on reject the transaction
**rolls back to the savepoint** — undoing only `work`'s changes — and the
error is rethrown while the transaction itself stays usable. Calls nest;
names are generated automatically. This is the counterpart of
Postgres.js's `sql.savepoint()` and mirrors `db.withTransaction`'s style:

```js
await db.withTransaction(async (tx) => {
  await tx.sql`INSERT INTO ORDERS VALUES (${1}, ${'paid'})`;

  try {
    await tx.savepoint(async () => {
      await tx.sql`INSERT INTO AUDIT VALUES (${1}, ${'optional enrichment'})`;
      await maybeFailingStep(tx);
    });
  } catch (err) {
    // the AUDIT insert is undone; the ORDERS insert survives and the
    // transaction continues toward commit
  }
});
```

If the rollback-to itself fails (e.g. the connection died), the original
error is still thrown, with the rollback failure attached as
`err.savepointRollbackError`. A release failure does **not** roll the
work back — only a `work` failure does.

> **Note:** do not run sibling savepoints concurrently on one transaction
> (`Promise.all`): Firebird's `RELEASE SAVEPOINT` also releases every
> savepoint created after it, so interleaved siblings would release each
> other. Nested (awaited) savepoints are fine.

> **Firebird 6: no DDL inside a savepoint.** Firebird 6 refuses DDL while a
> user savepoint is active ("Running under user savepoint NF_SP_1, DDL
> prohibited"), so `CREATE`/`ALTER`/`DROP` inside `transaction.savepoint()`
> fails there. Run DDL in the transaction outside the savepoint, or in its
> own transaction. DML inside savepoints is unaffected, and Firebird 5 and
> older allow DDL there.

### Driver Events

Driver events are synchronous notifications emitted on the `Database` object for connection-level operations. Subscribe with `db.on(eventName, handler)`.

```js
Firebird.attach(options, function (err, db) {
  if (err) throw err;

  db.on('attach', function () {
    // fired once the database is attached
  });

  db.on('detach', function (isPoolConnection) {
    // isPoolConnection === Boolean
  });

  db.on('reconnect', function () {
    // fired after the driver reconnects a dropped socket
  });

  db.on('error', function (err) {
    // connection-level errors (socket errors, closed connection, etc.).
    // Delivered to listeners only: without one, background failures (e.g.
    // a failed automatic reconnect) are NOT re-thrown as uncaught
    // exceptions — the operations they affect still receive the error
    // through their own callbacks/promises.
  });

  db.on('transaction', function (options) {
    // fired when a transaction is started (before server response)
    // options === resolved transaction options object
  });

  db.on('commit', function () {
    // fired when a transaction commit is sent
  });

  db.on('rollback', function () {
    // fired when a transaction rollback is sent
  });

  db.on('query', function (sql) {
    // fired with the SQL string when a statement is prepared
  });

  db.on('row', function (row, index, isObject) {
    // fired for each row decoded during a fetch
    // index === Number, isObject === Boolean
  });

  db.on('result', function (rows) {
    // fired with the full rows array once all rows are fetched
    // rows === Array
  });

  db.on('warning', function (warning) {
    // fired (next tick) for every isc_arg_warning the server attaches to a
    // successful response — e.g. "parallel workers value capped" when
    // parallelWorkers exceeds the server maximum. The listener above is
    // registered inside the attach callback and still catches attach-time
    // warnings, because emission is deferred by one tick.
    // warning === { gdscode: Number, params?: Array, message: String }
  });

  db.detach();
});
```

### Zero-Overhead Diagnostics Channel (`node:diagnostics_channel`)

`node-firebird` publishes structured telemetry events on Node's built-in `node:diagnostics_channel` so OpenTelemetry, APM agents, and custom loggers can observe queries, batch executions, pool checkouts, and transactions without monkey-patching. When no subscribers are registered on a channel (`channel.hasSubscribers === false`), event objects and high-resolution timers are not allocated.

| Channel Name | Constant | Payload |
| :--- | :--- | :--- |
| `'firebird:query:start'` | `Firebird.DIAGNOSTICS_CHANNELS.QUERY_START` | `{ query, params, database, host, port, transaction, batch, timestamp }` |
| `'firebird:query:end'` | `Firebird.DIAGNOSTICS_CHANNELS.QUERY_END` | `{ query, params, database, host, port, transaction, batch, durationMs, rowCount, isSelect, timestamp }` |
| `'firebird:query:error'` | `Firebird.DIAGNOSTICS_CHANNELS.QUERY_ERROR` | `{ query, params, database, host, port, transaction, batch, durationMs, error, timestamp }` |
| `'firebird:pool:checkout'` | `Firebird.DIAGNOSTICS_CHANNELS.POOL_CHECKOUT` | `{ pool, db, database, host, port, created, waitMs, totalCount, idleCount, activeCount, waitingCount, error, timestamp }` |
| `'firebird:transaction'` | `Firebird.DIAGNOSTICS_CHANNELS.TRANSACTION` | `{ action, transaction, database, host, port, options, durationMs, error, timestamp }` (`action`: `'start'` \| `'commit'` \| `'rollback'` \| `'commitRetaining'` \| `'rollbackRetaining'`) |

```js
const dc = require('node:diagnostics_channel');
const Firebird = require('node-firebird');

dc.subscribe(Firebird.DIAGNOSTICS_CHANNELS.QUERY_END, (event) => {
  console.log(`[firebird] ${event.query} (${event.durationMs.toFixed(2)} ms, rows=${event.rowCount ?? 0})`);
});

dc.subscribe(Firebird.DIAGNOSTICS_CHANNELS.QUERY_ERROR, (event) => {
  console.error(`[firebird] ERROR in ${event.query} after ${event.durationMs.toFixed(2)} ms:`, event.error);
});
```

### Firebird Database Events (POST_EVENT)

Firebird database events are **asynchronous** notifications triggered by `POST_EVENT` inside PSQL
triggers or stored procedures. They travel over a separate "aux" connection (opened via
`db.attachEvent()`) and are managed through a `FbEventManager` instance.

Event names must be 1–127 bytes when UTF-8 encoded, matching Firebird's
[`POST_EVENT` limit](https://www.firebirdsql.org/file/documentation/chunk/en/refdocs/fblangref50/fblangref50-psql-coding.html#fblangref50-psql-postevent).
`registerEvent()` rejects an invalid name through its callback without changing
the current subscription.

By default, the first event notification after registration follows the existing
`post_event` behavior. Set `options.eventBaseline = true` to emit that initial
counter snapshot as `baseline` instead, without a `post_event` for that packet.
Each register/unregister reconfiguration starts a new baseline. A `baseline`
listener receives a snapshot of the currently registered event counters; install
it, and any `post_event` listener, **before** calling `registerEvent()` because
the auxiliary packet can arrive before the registration callback. A real event
committed during registration can be included in that first snapshot, so an
application using this option should query its current database state on
`baseline` rather than assume every individual change will generate a later
`post_event`. The default remains unchanged for applications that use the first
`post_event` as a startup refresh signal.

```js
Firebird.attach(options, function (err, db) {
  if (err) throw err;

  // 1. Open the aux event connection and get a FbEventManager
  db.attachEvent(function (err, evtmgr) {
    if (err) throw err;

    // Auxiliary socket/protocol failures after attachment are reported here.
    // Install this listener before registering events.
    evtmgr.on('error', function (err) {
      console.error('event connection failed:', err);
    });

    // With options.eventBaseline = true, initialize from the current DB state.
    // evtmgr.on('baseline', function (counts) { refreshFromDatabase(); });

    evtmgr.on('post_event', function (name, count) {
      // name  === event name string (e.g. 'MY_EVENT')
      // count === cumulative trigger count since last notification
    });

    // 2. Subscribe to one or more named events (names must match POST_EVENT('name') in your
    //    PSQL triggers/procedures). Resolves once op_que_events is acknowledged by the server.
    evtmgr.registerEvent(['MY_EVENT'], function (err) {
      if (err) throw err;

      // 3. Subscription acknowledged. Notifications may already have arrived.
    });

    // 4. Unsubscribe from one or more events. Passing all currently registered names cancels
    //    the subscription (sends op_cancel_events); the manager re-subscribes automatically if
    //    other event names remain registered.
    // evtmgr.unregisterEvent(['MY_EVENT'], function (err) { ... });

    // 5. Inspect the current subscription state for debugging: returns
    //    { state, hasActiveSubscription, registeredEvents, eventId,
    //      isEventConnectionOpen, isDatabaseConnectionClosed }.
    //    state is one of 'IDLE' (aux connection open, no active subscription),
    //    'SUBSCRIBED' (op_que_events acknowledged) or 'CLOSED'.
    // const state = evtmgr.getState();

    // 6. Release the manager when done. Cancels any active subscription first; the aux
    //    socket stays open for the next attachEvent() and is closed by db.detach().
    // evtmgr.close(function (err) { ... });
  });
});
```

#### The auxiliary connection, and when `attachEvent` fails

Events do **not** travel over the connection you attached with. `db.attachEvent()` sends
`op_connect_request`; the server opens a fresh listening socket, replies with its address and
port, and the driver dials that address as a **second, independent TCP connection**. Only once
that aux socket is up is the `FbEventManager` created and handed to your callback.

The aux connection is opened by the first `attachEvent()` of an attachment and shared by all
of its event managers (notifications are routed by event id), as fbclient does.
`evtmgr.close()` only releases the manager; the socket is closed by `db.detach()`. Opening and
closing an aux connection per manager could corrupt the main connection: the server's teardown
of the old aux port writes to the main port from another thread, and that write could interleave
with the reply to the next `op_connect_request`.

The aux port is chosen by the server and is *not* the port you connected to, so it has to be
reachable from the client in its own right. Two deployments commonly get this wrong:

- **Containers.** A Firebird container that publishes only `3050` answers `op_connect_request`
  with an aux port nothing outside the container can reach. Pin it with `RemoteAuxPort` in
  `firebird.conf` and publish that port too, or run the client on the same network.
- **Firewalls.** A rule that DROPs the aux port (rather than REJECTing it) leaves the dial
  waiting out the operating system's connect timeout — around two minutes on Linux — before
  the failure is reported.

If the server reports `0.0.0.0` or `::` as the aux address — usual when it listens on all
interfaces — the driver dials the host from your connection options instead, so that host must
be the one reaching the aux port.

Behind NAT, a tunnel, container networking, or a load balancer, the advertised
address may not be reachable from the client. Set `options.eventHost` to override
only the host used for the auxiliary event connection. The auxiliary port is
still selected by Firebird; use `RemoteAuxPort` when it also needs to be fixed.

Since **2.16.2** a failed dial is reported to the attachment callback as an `Error`, exactly
once, carrying Node's socket `code`. Earlier versions recorded it internally and never called
back, so `attachEvent()` and `attachEventAsync()` hung indefinitely:

```js
db.attachEvent(function (err, evtmgr) {
  if (err) {
    // ECONNREFUSED  → aux port not reachable (unpublished container port, nothing listening)
    // ETIMEDOUT     → aux port filtered by a firewall
    // EHOSTUNREACH  → wrong host: the address the server reported, or your connection host
    //                 when the server reported 0.0.0.0/::
    console.error('event attachment failed:', err.code || err.message);
    return;
  }
  // ...
});
```

Errors on the aux socket *after* it connects are delivered through the manager's `error`
event. Install the listener before calling `registerEvent()`:

```js
evtmgr.on('error', function (err) {
  // The manager is now CLOSED. Reattach explicitly if the application wants
  // to resume event delivery; the driver does not reconnect automatically.
  console.error('event connection failed:', err);
});
```

When no manager error listener is installed, the driver forwards the failure to guarded
database `error` listeners when present. It never emits an unhandled EventEmitter `error`.
The primary database attachment remains available for ordinary queries.

### Escaping Query values

```js
var sql1 = 'SELECT * FROM TBL_USER WHERE ID>' + Firebird.escape(1);
var sql2 = 'SELECT * FROM TBL_USER WHERE NAME=' + Firebird.escape("Pe'er");
var sql3 =
  'SELECT * FROM TBL_USER WHERE CREATED<=' + Firebird.escape(new Date());
var sql4 = 'SELECT * FROM TBL_USER WHERE NEWSLETTER=' + Firebird.escape(true);

// or db.escape()

console.log(sql1);
console.log(sql2);
console.log(sql3);
console.log(sql4);
```

### Using GDS codes

```js
var { GDSCode } = require('node-firebird/lib/gdscodes');
/*...*/
db.query(
  'insert into my_table(id, name) values (?, ?)',
  [1, 'John Doe'],
  function (err) {
    if (err.gdscode == GDSCode.UNIQUE_KEY_VIOLATION) {
      console.log('constraint name:' + err.gdsparams[0]);
      console.log('table name:' + err.gdsparams[0]);
      /*...*/
    }
    /*...*/
  }
);
```

### Service Manager functions

- backup
- restore
- fixproperties
- serverinfo
- database validation
- commit transaction
- rollback transaction
- recover transaction
- database stats
- users infos
- user actions (add modify remove)
- get firebird file log
- tracing

```js
// each row : fctname : [params], typeofreturn
var fbsvc = {
    "backup" : { [ "options"], "stream" },
    "nbackup" : { [ "options"], "stream" },
    "restore" : { [ "options"], "stream" },
    "nrestore" : { [ "options"], "stream" },
    "setDialect": { [ "database","dialect"], "stream" },
    "setSweepinterval": { [ "database","sweepinterval"], "stream" },
    "setCachebuffer" : { [ "database","nbpagebuffers"], "stream" },
    "BringOnline" : { [ "database"], "stream" },
    "Shutdown" : { [ "database","shutdown","shutdowndelay","shutdownmode"], "stream" },
    "setShadow" : { [ "database","activateshadow"], "stream" },
    "setForcewrite" : { [ "database","forcewrite"], "stream" },
    "setReservespace" : { [ "database","reservespace"], "stream" },
    "setReadonlyMode" : { [ "database"], "stream" },
    "setReadwriteMode" : { [ "database"], "stream" },
    "validate" : { [ "options"], "stream" },
    "commit" : { [ "database", "transactid"], "stream" },
    "rollback" : { [ "database", "transactid"], "stream" },
    "recover" : { [ "database", "transactid"], "stream" },
    "getStats" : { [ "options"], "stream" },
    "getLog" : { [ "options"], "stream" },
    "getUsers" : { [ "username"], "object" },
    "addUser" : { [ "username", "password", "options"], "stream" },
    "editUser" : { [ "username", "options"], "stream" },
    "removeUser" : { [ "username","rolename"], "stream" },
    "getFbserverInfos" : { [ "options", "options"], "object" },
    "startTrace" : { [ "options"], "stream" },
    "suspendTrace" : { [ "options"], "stream" },
    "resumeTrace" : { [ "options"], "stream" },
    "stopTrace" : { [ "options"], "stream" },
    "getTraceList" : { [ "options"], "stream" },
    "hasActionRunning" : { [ "options"], "object"}
}

```

Every function also has a promise-returning `*Async` counterpart (no
callback argument): stream-producing functions resolve with the
`Readable`, info functions with the info object.

```js
const svc = await Firebird.attachAsync({ ...options, manager: true });
try {
    const info = await svc.getFbserverInfosAsync();
    console.log(info.fbversion);

    const backup = await svc.backupAsync({
        database: '/DB/MYDB.FDB',
        files: [{ filename: '/DB/MYDB.FBK' }]
    });
    for await (const line of backup) console.log(line);
} finally {
    await svc.detachAsync();
}
```

### Backup Service example

```js
const options = {...}; // Classic configuration with manager = true
Firebird.attach(options, function(err, svc) {
    if (err)
        return;
    svc.backup(
        {
            database:'/DB/MYDB.FDB',
            files: [
                    {
                     filename:'/DB/MYDB.FBK',
                     sizefile:'0'
                    }
                   ]
        },
        function(err, data) {
            data.on('data', line => console.log(line));
            data.on('end', () => svc.detach());
        }
    );
});
```

### Restore Service example

```js
const config = {...}; // Classic configuration with manager = true
const RESTORE_OPTS = {
    database: 'database.fdb',
    files: ['backup.fbk']
};

Firebird.attach(config, (err, srv) => {
    srv.restore(RESTORE_OPTS, (err, data) => {
        data.on('data', () => {});
        data.on('end', () =>{
            srv.detach();})
        });
    });
```

### Backup, restore and statistics switches

`backup`, `restore` and `getStats` take gbak and gstat switches as options. A server older than a switch rejects the request.

| Option | gbak / gstat switch | Applies to | Firebird |
|---|---|---|---|
| `skipdata: 'LOG%'` | `-skip_data` (SQL `SIMILAR TO` pattern of tables whose rows are left out) | backup, restore | 3+ |
| `includedata: 'T(1\|2)'` | `-include_data` (only these tables' rows are kept) | backup, restore | 4+ |
| `crypt`, `keyholder`, `keyname` | `-crypt`, `-keyholder`, `-keyname` (encrypted backups) | backup, restore | 4+ |
| `stats: 'TDRW'` | `-statistics` (columns added to `verbose` output) | backup, restore | 4+ |
| `zip: true` | `-zip` | backup | 4+ |
| `directio: true` | `-direct_io` | backup, restore | 5+ |
| `parallelworkers: 4` | `-parallel` | backup, restore | 5+ |
| `skipschemadata`, `includeschemadata` | `-skip_schema_data`, `-include_schema_data` (patterns of schema names) | backup, restore | 6+ |
| `fastpath: true` | `-fast_path` | backup, restore | 6+ |
| `tspaths: { TS1: '/ssd/ts1.dat' }` | `-ts NAME PATH` (new file per tablespace) | restore | 6+ |
| `tsmappingfile: '/db/ts.map'` | `-ts_mapping_file` | restore | 6+ |
| `tsoriginalpaths: true` | `-ts_original_paths` | restore | 6+ |
| `table: ['T1', 'T2']` | `-t` (only these tables) | getStats | all |
| `schema: 'PUBLIC'` | `-sch` | getStats | 6+ |
| `tablespace: true` or `'TS1'` / `['TS1', 'TS2']` | `-ts` (all user tablespaces, or these) | getStats | 6+ |

`restore` sets `individualcommit` and `create` by default; pass `false` to turn either off. `restore({ metadataonly: true })` restores the tables without their rows.

```js
const backup = await svc.backupAsync({
    database: '/DB/MYDB.FDB',
    files: '/DB/MYDB.FBK',
    skipdata: 'AUDIT_LOG',
    fastpath: true // Firebird 6
});
for await (const line of backup) console.log(line);

const restore = await svc.restoreAsync({
    database: '/DB/COPY.FDB',
    files: '/DB/MYDB.FBK',
    replace: true,
    tspaths: { ARCHIVE: '/hdd/archive.ts' } // Firebird 6
});
for await (const line of restore) console.log(line);
```

### getLog and getFbserverInfos Service examples with use of stream and object return

```js
fb.attach(_connection, function (err, svc) {
  if (err) return;
  // all function that return a stream take two optional parameter
  // optread => byline or buffer  byline use isc_info_svc_line and buffer use isc_info_svc_to_eof
  // buffersize => is the buffer for service manager it can't exceed 8ko (i'm not sure)

  svc.getLog({ optread: 'buffer', buffersize: 2048 }, function (err, data) {
    // data is a readablestream that contain the firebird.log file
    console.log(err);
    data.on('data', function (data) {
      console.log(data.toString());
    });
    data.on('end', function () {
      console.log('finish');
    });
  });

  // an other exemple to use function that return object
  svc.getFbserverInfos(
    {
      dbinfo: true,
      fbconfig: true,
      svcversion: true,
      fbversion: true,
      fbimplementation: true,
      fbcapatibilities: true,
      pathsecuritydb: true,
      fbenv: true,
      fbenvlock: true,
      fbenvmsg: true,
    },
    {},
    function (err, data) {
      console.log(err);
      console.log(data);
    }
  );
});
```

### Character Set & Encoding Support

Node-Firebird defaults to `UTF-8` for database connections, but fully supports custom client character sets. You can set the connection encoding by specifying `options.encoding` (e.g. `'UTF8'`, `'WIN1252'`, `'ISO8859_1'`, `'LATIN1'`, `'ASCII'`, or `'NONE'`).

Commonly used Firebird character sets are handled through the corresponding Node.js encoding or ICU codec:

| Firebird Character Set | Node.js encoding / ICU codec | Description / Notes |
| ---------------------- | ---------------------------- | ------------------- |
| `UTF8`, `UNICODE_FSS`  | `utf8`                       | Unicode. Handles character-level truncation automatically based on charset width. |
| `WIN1252`              | ICU `windows-1252` codec     | Windows Western European encoding, including the printable characters in bytes `0x80`–`0x9F`. |
| `ISO8859_1`, `LATIN1`  | `latin1`                     | ISO-8859-1-compatible byte mapping; intentionally distinct from Windows-1252. |
| `ASCII`                | `ascii`                      | 7-bit ASCII. |
| `NONE`                 | `latin1`                     | Raw/unspecified character set. Treated as binary-safe 8-bit characters. |

Beyond Node's native encodings, the driver ships **codepage codecs** for the
single-byte charsets (decode *and* encode — columns, parameters, SQL
literals and `blobAsText` blobs all transcode):

> `WIN1250`–`WIN1258` (Central European, Cyrillic, Greek, Turkish, Hebrew,
> Arabic, Baltic, Vietnamese), `ISO8859_2`–`ISO8859_9`, `ISO8859_13`,
> `KOI8R`, `KOI8U`, `DOS866`

```js
const options = { /* ... */ encoding: 'WIN1251' };
await db.queryAsync('INSERT INTO T VALUES (?)', ['Привет']); // encoded as cp1251
```

The codecs are built from Node's ICU tables at first use (present in every
official Node build). If a constrained runtime does not provide a requested
codec, the driver throws a descriptive error instead of silently falling back
to UTF-8 and corrupting text. `attachOrCreate`/`create` honour `options.encoding`
for the new database's default charset too. Accented characters and
fixed-length `CHAR(N)` whitespace/truncation are handled automatically per
the charset width — and single-byte columns (including charset `NONE`) are
readable in full under the default UTF8 connection (the declared fetch
lengths are widened per the charset-width ratio, fixing the
`string right truncation` errors of issue [#422](https://github.com/hgourvest/node-firebird/issues/422)).

#### Custom Charset Connection Example
```js
var options = {
    host: '127.0.0.1',
    port: 3050,
    database: 'win1252_db.fdb',
    user: 'SYSDBA',
    password: 'masterkey',
    encoding: 'WIN1252' // Uses the WHATWG/ICU Windows-1252 codec
};

Firebird.attach(options, function (err, db) {
    if (err) throw err;

    // Writes 'Ç Ã É Ú Ñ' correctly using Windows-1252 encoding
    db.query('INSERT INTO ACCENTED_TEST (ID, NAME) VALUES (?, ?)', [1, 'Ç Ã É Ú Ñ'], function (err) {
        if (err) throw err;

        db.query('SELECT NAME FROM ACCENTED_TEST WHERE ID = 1', function (err, rows) {
            if (err) throw err;
            console.log(rows[0].name); // 'Ç Ã É Ú Ñ' (perfectly decoded)
            db.detach();
        });
    });
});
```

### Firebird 3.0+ Support

Firebird 3.0 wire protocol versions 14 and 15 are now supported, including:

- **Srp256 authentication** (SHA-256) — preferred by default, alongside Srp (SHA-1) and Legacy_Auth
- **Wire encryption** (Arc4/RC4) — enabled by default via `wireCrypt`
- **Wire compression** — supported for protocol version 13+ (set `wireCompression: true`)
- **Database encryption callback** — support for encrypted databases via `dbCryptConfig` option

No server-side configuration changes are required for Firebird 3.0 with default settings.

```js
Firebird.attach({
  host: '127.0.0.1',
  port: 3050,
  database: '/path/to/db.fdb',
  user: 'SYSDBA',
  password: 'masterkey',
  wireCrypt: Firebird.WIRE_CRYPT_ENABLE,  // default, can set WIRE_CRYPT_DISABLE
  pluginName: Firebird.AUTH_PLUGIN_SRP256, // optional, auto-negotiated
}, function(err, db) {
  if (err) throw err;
  // ...
  db.detach();
});
```

#### Database Encryption Support

For encrypted databases, provide the encryption key via the `dbCryptConfig` option:

```js
Firebird.attach({
  host: '127.0.0.1',
  database: '/path/to/encrypted.fdb',
  user: 'SYSDBA',
  password: 'masterkey',
  dbCryptConfig: 'base64:bXlTZWNyZXRLZXkxMjM0NTY=',  // base64-encoded key
  // or dbCryptConfig: 'myPlainTextKey'  // plain text key (UTF-8 encoded)
}, function(err, db) {
  if (err) throw err;
  // ...
  db.detach();
});
```

**Notes:**
- The `dbCryptConfig` value can be prefixed with `base64:` for base64-encoded keys
- Plain text values are encoded as UTF-8
- Empty or undefined values send an empty response to the callback
- This feature requires Firebird 3.0.1+ (protocol 14/15) for encrypted databases

### Firebird 4.0 and 5.0 Support

Firebird 4.0+ wire protocol (versions 16 and 17) is fully supported, including:

- **Protocol versions 16 and 17** — Full support for Firebird 4.0+ and 5.0+ wire protocols (automatic fallback/negotiation).
- **DECFLOAT data types** — Production-ready support for `DECFLOAT(16)` (Decimal64, 8 bytes) and `DECFLOAT(34)` (Decimal128, 16 bytes) complying with the full IEEE 754-2008 standard using BID (Binary Integer Decimal) encoding. Supports special values such as `NaN`, `+Infinity`, `-Infinity`, `+0`, and `-0`.
- **INT128 data type** — Native support for 128-bit integers using Node.js `BigInt`.
- **Statement Timeout** — Support for query and statement-level execution timeouts (Protocol 16+).
- **Time Zone Support** — Native support for `TIME WITH TIME ZONE` and `TIMESTAMP WITH TIME ZONE` (represented as JavaScript `Date` objects).
- **Extended metadata identifiers** — Support for identifiers up to 63 characters.

No configuration changes are required for Firebird 4.0 or 5.0 servers. The driver will automatically negotiate the best protocol version supported by both the client and server.

```js
Firebird.attach({
  host: '127.0.0.1',
  port: 3050,
  database: '/path/to/fb4.fdb',
  user: 'SYSDBA',
  password: 'masterkey',
}, function(err, db) {
  if (err) throw err;
  
  // DECFLOAT and INT128 types are automatically supported
  db.query('SELECT CAST(123.456 AS DECFLOAT(16)) AS df16, CAST(9876543210 AS INT128) AS i128 FROM RDB$DATABASE', function(err, result) {
    console.log(result); // { df16: 123.456, i128: 9876543210n }
    db.detach();
  });
});
```

#### Using Timezones (FB 4.0+)

Columns of type `TIMESTAMP WITH TIME ZONE` and `TIME WITH TIME ZONE` are automatically mapped to JavaScript `Date` objects. Values are read as UTC and represented in the local timezone of the Node.js process.

```js
// Select timezone columns
db.query('SELECT TS_TZ_COL, T_TZ_COL FROM FB4_TABLE', function(err, result) {
    console.log(result[0].ts_tz_col); // JavaScript Date object
});

// Insert using Date objects
db.query('INSERT INTO FB4_TABLE (TS_TZ_COL) VALUES (?)', [new Date()], function(err) {
    // ...
});
```

For legacy Firebird 4 servers with SRP authentication only, use the following configuration in `firebird.conf`:

```bash
AuthServer = Srp256, Srp
WireCrypt = Enabled
```

For more details see:
- [Firebird 3 release notes — new authentication](https://firebirdsql.org/file/documentation/release_notes/html/en/3_0/rnfb30-security-new-authentication.html)
- [Firebird 4 release notes — Srp256](https://firebirdsql.org/file/documentation/release_notes/html/en/4_0/rlsnotes40.html#rnfb40-config-srp256)
- [Firebird 4 release notes — DECFLOAT](https://firebirdsql.org/file/documentation/release_notes/html/en/4_0/rlsnotes40.html#rnfb40-datatype-decfloat)
- [Firebird 4 migration guide — authorization](https://ib-aid.com/download/docs/fb4migrationguide.html#_authorization_with_firebird_2_5_client_library_fbclient_dll)
- [Firebird 5 migration guide — authorization](https://ib-aid.com/download/docs/fb5migrationguide.html#_authorization_from_firebird_2_5_client_libraries)


## Extensive Examples

### Firebird 4.0+ DECFLOAT & INT128 Usage
```js
Firebird.attach({
  host: '127.0.0.1',
  database: '/path/to/fb4.fdb',
  user: 'SYSDBA',
  password: 'masterkey',
}, function(err, db) {
  if (err) throw err;

  // Insert DECFLOAT and INT128 types
  db.query(
    'INSERT INTO INVENTORY (ID, PRICE, SERIAL_NUMBER) VALUES (?, ?, ?)',
    [1n, '12.34567890123456', 987654321098765432109876543210n],
    function(err) {
      if (err) throw err;

      // Select them back
      db.query('SELECT PRICE, SERIAL_NUMBER FROM INVENTORY WHERE ID = 1', function(err, result) {
        if (err) throw err;
        console.log(typeof result[0].price);          // 'string' (e.g. '12.34567890123456')
        console.log(typeof result[0].serial_number);   // 'bigint' (e.g. 987654321098765432109876543210n)
        db.detach();
      });
    }
  );
});
```

### Query Cancellation with AbortSignal (Firebird 2.5+)

Any query can be cancelled while it is executing on the server. Pass an
`AbortSignal` in the query options — when it fires, the driver sends an
out-of-band `op_cancel` packet and the running statement fails with
`err.gdscode === GDSCode.CANCELLED`. The connection itself stays healthy and
can run further queries immediately.

```js
const { GDSCode } = require('node-firebird/lib/gdscodes');

const controller = new AbortController();
setTimeout(() => controller.abort(), 5000); // or req.on('close', ...) in Express

try {
    const rows = await db.queryAsync('SELECT /* expensive */ ...', [], { signal: controller.signal });
} catch (err) {
    if (err.gdscode === GDSCode.CANCELLED) {
        // cancelled server-side; the connection remains usable
    } else if (err.name === 'AbortError') {
        // the signal was already aborted — the query was never sent
    } else {
        throw err;
    }
}
```

The option works with the callback API as well (`db.query(sql, params, cb,
{ signal })`) and on transaction-level queries. A running operation can also
be cancelled manually from anywhere with `db.cancel()` / `await
db.cancelAsync()`.

Notes:

- Cancellation is **per attachment** (that is how the Firebird protocol
  defines it): it cancels whatever is currently executing on that
  connection. With a pool this is naturally scoped to the request holding
  the connection.
- A signal that is already aborted rejects immediately with an `AbortError`
  without contacting the server; cancelling an idle connection is harmless.

### Batch Execution (Firebird 4.0+)

`executeBatch` sends many parameter rows for one statement in a single
round-trip using the Firebird 4 wire batch API (`op_batch_create` /
`op_batch_msg` / `op_batch_exec`) — typically 5–10× faster than executing
row by row. Available on the database, transaction and statement objects, in
callback and promise flavours.

```js
const rows = [
    [1, 'Alice', 10.50, new Date(), true,  100n],
    [2, 'Bob',   null,  new Date(), false, null],   // NULLs per column
    [3, 'Carol', 7.25,  new Date(), true,  300n],
];

// database level: own transaction, all-or-nothing (rollback if any record fails)
const res = await db.executeBatchAsync(
    'INSERT INTO t (id, name, amount, created, active, big) VALUES (?, ?, ?, ?, ?, ?)',
    rows);
console.log(res.recordCount, res.updateCounts, res.success);

// transaction level: partial success — failed records are reported,
// the rest can still be committed
const tr = await db.transactionAsync();
const r = await tr.executeBatchAsync('INSERT INTO t (...) VALUES (?, ?, ?, ?, ?, ?)', rows);
if (!r.success) {
    console.log('failed record indexes:', r.errorRecordNumbers);   // 0-based
    console.log('first error:', r.errors[0].error.message);
}
await tr.commitAsync();
```

The result object contains `recordCount`, `updateCounts` (one entry per
record), `errors` (`{ recordNumber, error }` with full gdscode details),
`errorRecordNumbers` and `success`. At the database level a failed batch
rejects with the first record error, carrying the full completion state as
`err.batchCompletion`.

Options (last argument): `chunkSize` (rows per `op_batch_msg` packet,
default 500), `multiError` (default `true` — collect all record errors
instead of stopping at the first), `bufferSize` (server-side batch buffer
in bytes).

Notes:

- Requires wire protocol 16+ (Firebird 4.0 or newer server).
- Values are encoded from the statement's own parameter metadata. Fixed-point
  `NUMERIC`/`DECIMAL`, `BIGINT`, and `INT128` parameters accept numbers, decimal
  strings, and `BigInt`. Decimal strings retain their exact digits; finite
  numbers are interpreted through their canonical decimal representation and
  rounded to the declared scale with ties away from zero. Use a string (or
  `BigInt` for whole values) when the input is outside JavaScript's safe integer
  range. `BOOLEAN`, `TIMESTAMP`/`DATE`/`TIME`, `FLOAT`/`DOUBLE`, and `DECFLOAT`
  use their corresponding wire types.
- `BLOB` columns accept Buffers, strings, JSON-able objects, or
  pre-created blob quad ids: values are uploaded as transaction blobs
  first — all initiated back-to-back so the blob ops pipeline on the
  wire — and the batch messages reference their ids. `ARRAY` parameters
  are not supported.
- Oversized `CHAR`/`VARCHAR` values fail the batch client-side before
  anything is sent; server-side record errors (constraint violations,
  truncation…) are reported per record.

### Bulk-insert stream (batchStream, Firebird 4.0+)

`db.batchStream(sql, options)` is the COPY FROM analogue: an object-mode
`Writable` that flushes parameter-array rows in chunks through one
prepared statement using the batch API. The Database form runs its own
transaction — **committed on finish, rolled back on error or destroy**,
all-or-nothing for the whole stream:

```js
const { pipeline } = require('stream/promises');

const stream = db.batchStream('INSERT INTO EVENTS VALUES (?, ?, ?)', {
  flushRows: 1000, // rows buffered per batch flush (default 1000)
});

await pipeline(mySourceOfRowArrays, stream); // e.g. a CSV parser
console.log(stream.recordCount, stream.affectedRows); // totals after 'finish'
```

Backpressure is the `Writable` machinery itself: writes pause while a
chunk is in flight, so an arbitrarily large source never accumulates in
memory beyond `flushRows`. BLOB columns accept Buffers/strings per the
batch rules above. `transaction.batchStream(sql, options)` runs inside an
existing transaction and leaves commit/rollback to you. The remaining
options (`chunkSize`, `bufferSize`, …) pass through to
[executeBatch](#batch-execution-firebird-40).

### Statement Timeouts (Firebird 4.0+)
Setting a statement timeout allows the client to automatically abort queries that take too long on the server.
```js
Firebird.attach(options, function(err, db) {
  if (err) throw err;

  // Specify a statement-level execution timeout of 1000ms
  db.query(
    'SELECT * FROM MY_LARGE_TABLE',
    [],
    function(err, result) {
      if (err) {
        if (err.message.includes('timeout')) {
          console.error('Query timed out!');
        } else {
          console.error('Error:', err);
        }
      }
      db.detach();
    },
    { timeout: 1000 } // timeout option passed to query/execute
  );
});
```

### Bidirectional Scrollable Cursors (Firebird 5.0+)
Firebird 5.0 introduced native support for scrollable cursors, enabling bi-directional result set traversal on the server side. You can execute a statement with `{ scrollable: true }` and navigate with `statement.fetchScroll()`.

```js
db.transaction(function(err, tx) {
  tx.newStatement('SELECT ID, VAL FROM MY_TABLE ORDER BY ID', function(err, statement) {
    if (err) throw err;

    // Execute the statement and request a scrollable cursor on the server
    statement.execute(tx, [], function(err) {
      if (err) throw err;

      // 1. Fetch the first row
      statement.fetchScroll(tx, 'FIRST', 0, 1, function(err, res) {
        console.log('First:', res.data); // Row 1

        // 2. Fetch the next row
        statement.fetchScroll(tx, 'NEXT', 0, 1, function(err, res) {
          console.log('Next:', res.data); // Row 2

          // 3. Fetch the prior row
          statement.fetchScroll(tx, 'PRIOR', 0, 1, function(err, res) {
            console.log('Prior:', res.data); // Row 1 again

            // 4. Fetch the absolute 3rd row
            statement.fetchScroll(tx, 'ABSOLUTE', 3, 1, function(err, res) {
              console.log('Absolute 3rd:', res.data); // Row 3

              statement.release();
              tx.commit();
              db.detach();
            });
          });
        });
      });
    }, { scrollable: true });
  });
});
```

Supported directions are: `'NEXT'` (0), `'PRIOR'` (1), `'FIRST'` (2), `'LAST'` (3), `'ABSOLUTE'` (4), and `'RELATIVE'` (5).

### DML RETURNING Multiple Rows (Firebird 5.0+)
In Firebird 5.0, DML statements like `UPDATE`, `DELETE`, and `INSERT ... SELECT` with a `RETURNING` clause can return multiple rows. When executing these statements, the driver receives an array of objects representing all the affected rows:

```js
db.query(
  'UPDATE MY_TABLE SET VAL = VAL || \'!\' WHERE ID > 1 RETURNING ID, VAL',
  [],
  function(err, rows) {
    if (err) throw err;
    console.log(rows); // Array of updated rows: [{ id: 2, val: 'two!' }, { id: 3, val: 'three!' }]
  }
);
```

### SKIP LOCKED (Firebird 5.0+)
Firebird 5.0 supports the `SKIP LOCKED` clause with `SELECT ... WITH LOCK`, `UPDATE`, and `DELETE` statements. This allows transactions to skip rows currently locked by other transactions instead of waiting or raising lock conflict errors, making it ideal for concurrency queues:

```js
// Selects unlocked rows, skipping any locked by concurrent processes
db.query(
  'SELECT * FROM QUEUE_TASK WHERE STATUS = \'PENDING\' WITH LOCK SKIP LOCKED',
  [],
  function(err, result) {
    if (err) throw err;
    console.log(result);
  }
);
```

### Advanced Connection Pooling & Life-cycle
```js
var pool = Firebird.pool(10, {
    host: '127.0.0.1',
    database: 'db.fdb',
    user: 'SYSDBA',
    password: 'masterkey',
    connectTimeout: 5000 // 5 seconds connect timeout for pool.get()
});

// Retrieve a connection
pool.get(function(err, db) {
    if (err) {
        console.error('Could not get connection from pool:', err);
        return;
    }

    db.query('SELECT * FROM TABLE', function(err, result) {
        // Return connection back to the pool
        db.detach();
    });
});

// Close all pool connections and reject pending requests
process.on('SIGTERM', function() {
    pool.destroy();
});
```

## Using node-firebird with Express.js

node-firebird works well with Express, but because the driver is connection/pool based rather than an ORM with automatic connection management, a few request-lifecycle patterns keep connections from leaking under load. This section documents the recommended architecture, referenced from the [roadmap](ROADMAP_DONE.md#2-expressjs-support-first-class-integration).

> The driver now ships native `pool.withConnection()` and `db.withTransaction()` helpers (see [Promises and async/await](#promises-and-asyncawait)) that supersede the hand-rolled `withConnection` / `transactional` helpers shown in the examples below. The examples remain valid and show what the helpers do under the hood.

### Recommended architecture: one pool per app, created at startup

Create a single `Firebird.pool(...)` when the app boots and reuse it for the lifetime of the process. Do **not** call `Firebird.pool()` or `Firebird.attach()` inside a request handler — that opens a new socket (or an entire new pool) on every request and will exhaust server and database resources under load.

```js
// db.js
const Firebird = require('node-firebird');

const options = {
  host: '127.0.0.1',
  database: '/var/lib/firebird/data/app.fdb',
  user: 'SYSDBA',
  password: 'masterkey',
  connectTimeout: 5000,
};

// Size the pool to your expected concurrency, not to the number of requests.
const pool = Firebird.pool(10, options);

module.exports = pool;
```

```js
// app.js
const express = require('express');
const pool = require('./db');

const app = express();

// ...routes...

const server = app.listen(3000);

// Close the pool (and reject any in-flight pool.get() calls) on shutdown.
process.on('SIGTERM', function () {
  server.close(function () {
    pool.destroy();
  });
});
```

### Request lifecycle: acquire → query → always release

Every request that touches the database must release its connection back to the pool exactly once, on every code path: success, query error, or a synchronous throw. There is no native `finally` across async callbacks, so a small helper plays that role:

```js
// withConnection.js
function withConnection(pool, handler) {
  return function (req, res, next) {
    pool.get(function (err, db) {
      if (err) return next(err);

      var finished = false;

      // Safe to call more than once; only the first call has any effect.
      function done(err) {
        if (finished) return;
        finished = true;
        db.detach();
        if (err) next(err);
      }

      try {
        handler(db, req, res, done);
      } catch (err) {
        done(err);
      }
    });
  };
}

module.exports = withConnection;
```

```js
app.get('/users', withConnection(pool, function (db, req, res, done) {
  db.query('SELECT ID, ALIAS FROM USERS', function (err, rows) {
    if (err) return done(err);
    res.json(rows);
    done();
  });
}));
```

### Transaction middleware: commit on success, rollback on error

For write endpoints, acquire a connection and start a transaction in middleware, expose it as `req.tx`, and let the route handler decide whether to commit or roll back:

```js
function transactional(pool) {
  return function (req, res, next) {
    pool.get(function (err, db) {
      if (err) return next(err);

      db.transaction(function (err, tx) {
        if (err) {
          db.detach();
          return next(err);
        }

        req.tx = tx;

        // Call on success — commits, releases the connection, then responds.
        req.commit = function (payload) {
          tx.commit(function (err) {
            db.detach();
            if (err) return next(err);
            res.json(payload);
          });
        };

        // Call on failure — rolls back, releases the connection, then
        // forwards the error to Express's error-handling middleware.
        req.rollbackOnError = function (err) {
          tx.rollback(function () {
            db.detach();
            next(err);
          });
        };

        next();
      });
    });
  };
}

app.post('/orders', transactional(pool), function (req, res, next) {
  req.tx.query(
    'INSERT INTO ORDERS (CUSTOMER, TOTAL) VALUES (?, ?) RETURNING ID',
    [req.body.customer, req.body.total],
    function (err, result) {
      if (err) return req.rollbackOnError(err);
      req.commit(result);
    }
  );
});
```

### Error handling: map Firebird errors to HTTP status codes

Firebird errors surface as a plain `Error` with `.message`, `.gdscode`, and `.gdsparams` (see `lib/callback.js`). Map the codes you care about — exported as named constants from `node-firebird/lib/gdscodes` — to HTTP status codes in your error-handling middleware, and log the original error server-side only. Don't forward `err.message` as-is to clients: it can contain SQL text, table/column names, or file paths.

```js
const { GDSCode } = require('node-firebird/lib/gdscodes');

function mapFirebirdErrorToStatus(err) {
  switch (err.gdscode) {
    case GDSCode.UNIQUE_KEY_VIOLATION:
      return 409; // Conflict
    case GDSCode.LOCK_CONFLICT:
      return 423; // Locked
    default:
      return 500;
  }
}

// Express error-handling middleware (register last, with 4 arguments).
app.use(function (err, req, res, next) {
  console.error(err); // full detail goes to server logs only

  res.status(mapFirebirdErrorToStatus(err)).json({
    error: err.gdscode === GDSCode.UNIQUE_KEY_VIOLATION ? 'Duplicate record' : 'Request failed',
  });
});
```

### BLOB streaming: pipe a BLOB column straight to the response

Blob columns come back from `db.query`/`transaction.query` as functions (see [Reading Blobs](#reading-blobs-asynchronous)). Call the column function to get an `EventEmitter` you can `.pipe()` straight into `res`, and release the connection once streaming ends, errors, *or* the client disconnects early.

```js
app.get('/users/:id/picture', withConnection(pool, function (db, req, res, done) {
  db.query(
    'SELECT USERPICTURE FROM USERS WHERE ID = ?',
    [req.params.id],
    function (err, rows) {
      if (err) return done(err);
      if (!rows.length) {
        res.sendStatus(404);
        return done();
      }

      rows[0].userpicture(function (err, name, blobStream) {
        if (err) return done(err);

        res.type('application/octet-stream');

        // done() is idempotent — whichever of these fires first releases
        // the connection; the rest are no-ops.
        blobStream.once('end', function () { done(); });
        blobStream.once('error', done);
        res.once('close', function () { done(); });

        blobStream.pipe(res);
      });
    }
  );
}));
```

## FAQ

Common questions (garbled WIN125x text, `LIST()` results, slow BLOBs, encodings, `LIKE` truncation errors, sporadic login failures, `attachEvent` behind a firewall) are answered in [docs/FAQ.md](docs/FAQ.md).

## Optional backends

By default the driver talks to a Firebird server over its own pure-JavaScript implementation of
the wire protocol. Two optional packages can replace that transport without changing your code:

| Option | Package | What runs | Needs a server |
| :--- | :--- | :--- | :--- |
| *(default)* | — | Pure-JS wire protocol | Yes |
| `native: true` | `node-firebird-driver-native` | `libfbclient` via N-API (remote or embedded `.fdb`) | Yes, unless `embedded: true` with a local Firebird install |
| `wasm: true` | `firebird-wasm` | The Firebird engine compiled to WebAssembly, in-process | **No** |

Both packages are optional. `node-firebird` has no dependency on them, and you install one only
if you want it.

### Native client library (`node-firebird-driver-native`)

By default, `node-firebird` uses its zero-dependency pure JavaScript wire protocol implementation. If `node-firebird-driver-native` (and `libfbclient.so` / `fbclient.dll` / `libfbclient.dylib`) is installed in your environment, you can opt into the native C++ N-API driver per connection or pool while keeping the exact same `node-firebird` API (`queryAsync`, `executeAsync`, `executeBatchAsync`, `withTransaction`, `db.sql`, `statementCacheSize`, `pool`, etc.):

```js
const Firebird = require('node-firebird');

// Check if node-firebird-driver-native is available in the current environment
if (Firebird.hasNativeDriver()) {
    const db = await Firebird.attachAsync({
        host: '127.0.0.1',
        port: 3050,
        database: '/path/to/database.fdb',
        user: 'SYSDBA',
        password: 'masterkey',
        native: true,            // opt into libfbclient via node-firebird-driver-native
        embedded: false,         // set true to connect directly to a local file without host/port
        statementCacheSize: 100, // LRU prepared statement cache works in native mode too
    });

    const rows = await db.sql`SELECT * FROM USERS WHERE ACTIVE = ${1}`;
    await db.detachAsync();
}
```

You can also use the `Firebird.native` namespace directly (`Firebird.native.attachAsync(options)`, `Firebird.native.createAsync(options)`, `Firebird.native.pool(max, options)`), or pass `?native=true` in a `firebird://` connection URI.

`test/api-backends.js` runs the same API scenarios on the wire, native and WASM backends in CI. The native backend still differs from the wire protocol in a few ways:

- `node-firebird-driver-native` reads every `SMALLINT`, `INTEGER`, `BIGINT` and `NUMERIC` column as `DOUBLE PRECISION`. Values beyond 2^53 lose precision, and `numericMode` has no effect.
- Errors carry the engine message but no `gdscode`.
- `dateStrings` is not supported. `DATE`, `TIME` and `TIMESTAMP` are `Date` objects, or Temporal values (to the millisecond) with `temporal: true`.
- Binary BLOBs are `Buffer`s, as on the WASM backend. On the wire backend they are reader functions.

### Embedded WebAssembly engine (`firebird-wasm`)

[`firebird-wasm`](https://www.npmjs.com/package/firebird-wasm) is the Firebird engine compiled to
WebAssembly. With `wasm: true` it runs inside your Node.js process. You don't need a server,
`libfbclient` or a native addon, and the `node-firebird` API stays the same. Use it for test
suites, CLIs, desktop or Electron apps, and local caches:

```js
const Firebird = require('node-firebird'); // npm install firebird-wasm

if (Firebird.hasWasmDriver()) {
    // in-memory: created on first attach, discarded after the last detach
    const db = await Firebird.attachAsync({ wasm: true, database: 'memory://app' });

    // or a local .fdb file, written back to disk after every commit by default
    // const db = await Firebird.attachOrCreateAsync({ wasm: true, database: './data/app.fdb' });

    await db.queryAsync('CREATE TABLE T (ID INTEGER NOT NULL PRIMARY KEY, NAME VARCHAR(50))');
    await db.queryAsync('INSERT INTO T VALUES (?, ?)', [1, 'hello']);
    console.log(await db.sql`SELECT * FROM T`); // [{ ID: 1, NAME: 'hello' }]
    await db.detachAsync();
}
```

`Firebird.wasm.*` mirrors `Firebird.native.*`. Pools (`Firebird.pool(n, { wasm: true, … })`) and
`?wasm=true` in a connection URI work too. `wasmPersist` (`'commit'`, `'detach'` or `'manual'`)
controls when a file-backed database is written to disk. Writers take turns, as in SQLite: one
read-write transaction at a time per database, with others queuing for up to `wasmLockTimeout`
ms. `db.wasmDatabase` exposes the underlying
`firebird-wasm` instance, which adds Arrow and columnar queries, snapshots and live queries.

In the **browser**, use `firebird-wasm` directly. It runs the same engine in a Web Worker and
persists to IndexedDB or OPFS, and `.fdb` images move between the browser, Node.js and a Firebird
6 server. [docs/WASM.md](docs/WASM.md) covers browser setup, persistence modes, differences from
the wire protocol (no Service Manager or events, one process per file) and benchmarks.

## Benchmarks & Driver Comparison

See [`benchmarks/README.md`](./benchmarks/README.md) for the offline micro-benchmark and live Firebird server benchmark suites (`npm run bench`, `npm run bench:live`), and [`benchmarks/COMPARISON.md`](./benchmarks/COMPARISON.md) for the head-to-head comparison across:

- **`node-firebird` (wire)** — default pure JS wire protocol driver
- **`node-firebird` (`{ native: true }`)** — optional native adapter
- **`node-firebird-driver-native`** — raw `libfbclient` N-API binding
- **`node-firebird-driver-wire`** — external pure JS wire driver
- **`node-firebird` (`{ wasm: true }`)** and raw **`firebird-wasm`** — the embedded in-process WebAssembly engine (when `firebird-wasm` is installed)

Run the comparison locally against a running Firebird server, or only the embedded WASM benchmarks (no server needed):

```bash
npm run bench:compare
npm run bench:wasm
```

## Contributing

Contributions are welcome — code, documentation, and bug reports alike.

- **Found a bug or have a question?** Open a [GitHub issue](https://github.com/hgourvest/node-firebird/issues). Please include your Node.js version, your Firebird server version, and a minimal reproduction (SQL plus code).
- **Want to write code?** See [Developing the driver](#developing-the-driver) for the build and test setup, and the [ROADMAP](ROADMAP.md) for ideas on what to pick up. Pull requests against `master` should come with tests and pass `npm test`, `npm run typecheck` and `npm run lint`.
- **Improving the documentation** is just as valuable — clearer examples and FAQ entries help everyone.

### Releasing

Releases are automated by [`.github/workflows/release.yml`](.github/workflows/release.yml). To release:

1. Merge a PR that bumps `version` in `package.json` and `package-lock.json` (`npm version 2.26.0 --no-git-tag-version`).
2. When CI passes on that commit in `master`, the workflow:
   - publishes the package to npm with provenance;
   - pushes the tag `v2.26.0`;
   - creates the GitHub release with generated notes, which you can edit afterwards.

A prerelease version such as `2.26.0-beta.1` is published under the npm dist-tag `next` and marked as a prerelease. If a run fails partway, re-run it or start it from the Actions tab: it does only the steps still missing.

The workflow publishes through npm trusted publishing, without a token: on npmjs.com, `node-firebird` needs this repository and `release.yml` as a trusted publisher.

## Contributors

`node-firebird` was created by **Henri Gourvest** and is maintained by **Popa Marius Adrian**, with major early contributions from **Peter Širka** (pooling, sequential selects, driver events).

- Henri Gourvest — author, <https://github.com/hgourvest>
- Popa Marius Adrian — maintainer, <https://github.com/mariuz>
- Peter Širka — <https://github.com/petersirka>

…and many more — see the full [list of contributors](https://github.com/hgourvest/node-firebird/graphs/contributors).

<a href="https://github.com/hgourvest/node-firebird/graphs/contributors">
  <img src="https://contrib.rocks/image?repo=hgourvest/node-firebird" alt="Contributors" />
</a>

[license-image]: http://img.shields.io/badge/license-MOZILLA-blue.svg?style=flat
[license-url]: LICENSE
[npm-url]: https://npmjs.org/package/node-firebird
[npm-version-image]: http://img.shields.io/npm/v/node-firebird.svg?style=flat
[npm-downloads-image]: http://img.shields.io/npm/dm/node-firebird.svg?style=flat
