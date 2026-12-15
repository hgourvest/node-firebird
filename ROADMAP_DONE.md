# Node-Firebird Roadmap — Completed Work

This file archives roadmap items that have shipped. Open work lives in [ROADMAP.md](ROADMAP.md).

---

## 1. User-Reported Issues (Prioritized)

These items come directly from current open issues and should be tracked as roadmap deliverables. Priority is based on user impact and frequency of reports.

### P0 — Correctness / hang / callback never called

- **[Issue #387](https://github.com/hgourvest/node-firebird/issues/387) — BLOB callback never runs** ✅ Resolved
  Goal: ensure query callbacks always settle (success or error) and that BLOB streaming cannot stall silently.
  Deliverables:
  - Add internal watchdog/timeout for pending requests (opt-in first, then default).
  - Add debug logging hooks (connection + statement lifecycle) to diagnose stalls.
  - Add regression test: BLOB read path must either resolve or error deterministically.

- **[Issue #357](https://github.com/hgourvest/node-firebird/issues/357) — Pool connections hanging after idle time** ✅ Resolved
  Goal: pool should detect dead sockets and recover cleanly.
  Deliverables:
  - Health-check on checkout (lightweight ping or keepalive).
  - Better handling of server disconnects + reconnect backoff.
  - Ensure `db.detach()` always returns connection to pool in all code paths.

- **[Issue #343](https://github.com/hgourvest/node-firebird/issues/343) — Pool connection errors** ✅ Resolved
  Goal: pool should provide reliable acquisition and clear error messages.
  Deliverables:
  - Clarify pool error semantics and add a retry strategy option.
  - Add tests for pool exhaustion and stale idle connections.

- **[Issue #313](https://github.com/hgourvest/node-firebird/issues/313) — Sequential heap limit / allocation failed** ✅ Resolved
  Goal: reduce memory pressure and document safe usage patterns.
  Deliverables:
  - Validate that `sequentially` does not retain rows unintentionally. ✅ Covered by existing regression test (`test/index.js` — "should not buffer all streamed rows in sequentially callback result").
  - Provide streaming patterns and "do/don't" guidance in docs. ✅ Added — see [README.md § Streaming a big data](README.md#streaming-a-big-data), including a backpressure example using the `on(row, index, next)` / Promise form.

### P1 — Behavior fixes / sharp edges

- **[Issue #446](https://github.com/hgourvest/node-firebird/issues/446) — `Error: Truncated` thrown from a socket event when a statement has > ~1800 parameters** ✅ Resolved
  Root cause: `op_prepare_statement` requests `DESCRIBE` metadata with `buffer_length = 65535` (the 16-bit DSQL limit); above ~1,810 bind parameters (or fewer with a wide `SELECT` list), Firebird terminates the info buffer with `isc_info_truncated` (`2`), which made `describe()` throw `new Error('Truncated')` synchronously inside the socket `data` handler.
  Deliverables:
  - `describe()` now returns `{ section, nextIndex }` on `isc_info_truncated` instead of throwing, discarding any incomplete variable entry.
  - `_finishPrepare()` iteratively pages the remaining `select` and/or `bind` variable descriptions via `op_info_sql` using `isc_info_sql_sqlda_start` (`[20, 2, lo, hi]`) until all variables are described.
  - Guarded `describe()` in `try / catch` so any malformed metadata cleans up the statement handle and rejects via the caller's callback/promise rather than crashing the process.
  - Regression tests added in `test/collations.js`.

- **[Issue #341](https://github.com/hgourvest/node-firebird/issues/341) — RETURNING failure leads to uncaught error** ✅ Resolved
  Goal: isolate statement failures and reset connection state correctly after errors.
  Deliverables:
  - Root cause fixed in `src/wire/connection.ts`: a failing `INSERT ... RETURNING` (`op_execute2`) left the trailing `op_response` of the empty `op_sql_response` unconsumed, shifting every later response to the wrong callback; the error is now consumed and delivered to the statement's callback (with `gdscode`/`gdsparams`), and the transaction/connection stay usable.
  - Also fixed: stale per-packet fetch decode state leaking between responses that share a TCP segment (could desync pipelined statements the same way).
  - Regression test added: `test/returning-failure.js` (failure + subsequent query on the same transaction, connection, pipelined mix, zero-row `UPDATE ... RETURNING`).

- **[Issue #312](https://github.com/hgourvest/node-firebird/issues/312) — Hang when preparing a statement with too many parameters on Firebird 2.5** ✅ Resolved
  Root cause (diagnosed by the reporter): Firebird 2.5 sign-extends XDR opaque lengths above 32767 (a 32768-byte describe response arrives with length `0xFFFF8000`), which corrupted the read position and left the prepare callback hanging. `XdrReader.readArray` now recovers the real length from the low 16 bits when the length is negative — valid positive lengths (including > 65535 on newer servers) are untouched, so the recovery only triggers on the 2.5 bug pattern. Unit test in `test/unit/serialize.test.ts`.

- **[Issue #329](https://github.com/hgourvest/node-firebird/issues/329) — Pool idle connection deletion** ✅ Resolved
  Goal: make pool idle cleanup safe and observable.
  Deliverables:
  - Document and/or fix idle cleanup behavior.
  - Add observable events/metrics: "connection closed due to idle timeout", etc.

- **[Issue #164](https://github.com/hgourvest/node-firebird/issues/164) — Insert data with charset `NONE` (or `ISO8859_1`)** ✅ Resolved
  Goal: allow binary-safe writes to non-UTF8 text columns without corrupting bytes on the way through Node's string layer.
  Deliverables:
  - Added `SQLParamBuffer` (`src/wire/xsqlvar.ts`) + `XdrWriter.addParamBuffer` (`src/wire/serialize.ts`): when a `Buffer` is passed as a parameter for a non-BLOB column, its raw bytes are written directly instead of being coerced through `Buffer#toString()` (which previously forced a UTF-8 decode and could corrupt data on `NONE`/`WIN1252`/`ISO8859_1` connections).
  - Regression test added: `test/index.js` — "should insert with string from buffer".
  - This is the direct fix for the workaround requested in [#336](https://github.com/hgourvest/node-firebird/issues/336) ("write the buffer directly to the database without any other transliteration") — combine with `encoding: 'NONE'` to pass already-encoded bytes straight through.

### P2 — Questions / documentation gaps (triage)

These may be closed with a clear explanation or resolved with a small doc/code fix.

- **[Issue #353](https://github.com/hgourvest/node-firebird/issues/353)** — LIST() function support question ✅ Resolved (closed upstream via `blobAsText`); now documented in [docs/FAQ.md](docs/FAQ.md)
- **[Issue #348](https://github.com/hgourvest/node-firebird/issues/348)** — Protocol version hard-coded? ✅ Resolved (protocol negotiation shipped since the issue was filed); now documented in [docs/FAQ.md](docs/FAQ.md)
- **[Issue #335](https://github.com/hgourvest/node-firebird/issues/335)** — BLOB loading slowly ✅ Closed (resolved by `blobChunkSize`/`blobReadChunkSize`); documented in [docs/FAQ.md](docs/FAQ.md)
- **[Issue #336](https://github.com/hgourvest/node-firebird/issues/336)** — Default encoding option (UTF-8 vs latin1) ✅ Resolved (`options.encoding` ships); now documented in [docs/FAQ.md](docs/FAQ.md), including the transliteration-mismatch caveat raised in the issue thread
- **[Issue #332](https://github.com/hgourvest/node-firebird/issues/332)** — LIKE clause error in SELECT ✅ Closed (server-side DSQL parameter-length behavior, not a driver bug; not reproducible on Firebird 6.0); workaround documented in [docs/FAQ.md](docs/FAQ.md)
- **[Issue #320](https://github.com/hgourvest/node-firebird/issues/320)** — Deno compatibility ✅ Resolved
- **[Issue #322](https://github.com/hgourvest/node-firebird/issues/322)** — `sum()` on NUMERIC columns errored (workaround was CAST) ✅ Resolved — not reproducible on 2.x (fixed by the native-BigInt scaled INT64 decoding); regression test added (`test/index.js` — "should sum NUMERIC columns exactly")
- **[Issue #347](https://github.com/hgourvest/node-firebird/issues/347)** — Sporadic gdscode 335544472 (wrong user/password) on attach ✅ Resolved — matches the SRP proof serialization bug fixed in 2.8.1 (issue #421, ~1.2% of Srp attaches); the reporter's `Legacy_UserManager` workaround bypassed the SRP path. FAQ entry added in [docs/FAQ.md](docs/FAQ.md)

---

## 2. Express.js Support (First-Class Integration)

The library already works with Express, but "support" should mean **documented, safe-by-default patterns** that prevent connection leaks and hangs in a request/response lifecycle.

### Deliverables

- **New docs section: "Using node-firebird with Express.js"** ✅ Added — see [README.md](README.md#using-node-firebird-with-expressjs)
  - Recommended architecture: create a single pool at app startup and reuse it. ✅
  - Request lifecycle pattern: acquire connection → run queries → always release in `finally`. ✅ (via an idempotent `withConnection` helper, since callback code has no native `finally`)
  - Transaction middleware example (commit on success, rollback on error). ✅
  - Error handling: map Firebird errors to HTTP status codes without exposing internals. ✅ (using the existing `GDSCode` constants from `src/gdscodes.ts`, published as `node-firebird/lib/gdscodes`)
  - BLOB streaming example: stream BLOBs directly to `res` and ensure `db.detach()` on `finish`/`close`. ✅

- **Optional helper utilities (non-breaking additions)** ✅ Implemented (shipped with the promise API):
  - `pool.withConnection(async (db) => { ... })` — guarantees release even on error.
  - `db.withTransaction(async (tx) => { ... })` — auto-commit or auto-rollback.

### Acceptance Criteria

Provide at least **two copy-paste ready examples**:

1. **Standard JSON API endpoint** — query rows and return JSON, with proper connection release. ✅
2. **BLOB streaming download endpoint** — pipe a BLOB column to the HTTP response, with cleanup on client disconnect. ✅

---

## 3. TypeScript Status & Roadmap

**The migration itself is done.** As of v2.4.0 ([PR #420](https://github.com/hgourvest/node-firebird/pull/420)) the driver is written in TypeScript: `src/` is compiled to `lib/` (CommonJS + generated `.d.ts`) by the native TypeScript 7 compiler, and the prototype-based code was rewritten as ES classes along the way. The runtime API is unchanged — existing JavaScript/callback users are unaffected. Build and development requirements are documented in [README.md § Developing the driver](README.md#developing-the-driver).

### Phase A — Accurate typings for the current API ✅ Done

Superseded by the migration: the hand-maintained `.d.ts` files are gone. Declarations are now generated from the sources at build time (`src/types.ts` and friends), so they cover connection options, the pool, database/transaction/statement objects, driver events and result shapes — and they cannot drift from the implementation.

**Remaining caveats (inherent, not migration debt):**
- Query result shapes are dynamic (depend on the SQL); TypeScript cannot infer column names automatically. Users must cast or supply their own row types.
- Blob columns being functions is a runtime quirk; the typings are accurate but may surprise users new to the library.
- Some options and event payloads vary by server version or protocol; typings stay permissive in those areas to avoid false type errors.

### Phase A.1 & A.2 — Strictness hardening & wire-core strict typing ✅ Done

The sources compile with full `"strict": true` (including `noImplicitAny`, `strictNullChecks`, `strictPropertyInitialization`, `useUnknownInCatchVariables`), and all explicit `: any` annotations in `src/wire/connection.ts`, `src/wire/xsqlvar.ts`, and `src/wire/service.ts` have been replaced with concrete internal interfaces (`SQLParamValue`, `DecodedCellValue`, `TextEncodingOptions`, `BlobHandle`, `BatchCompletionState`, `DecodedWirePacket`, `ServiceBackupOptions`, `ServiceRestoreOptions`, `ServiceQueryResult`, etc.).

### Phase B — Dual API: callbacks + promises ✅ Done

Shipped: every callback API has a promise-returning `*Async` counterpart (`Firebird.attachAsync`, `pool.getAsync`, `db.queryAsync`, `db.executeAsync`, `transaction.commitAsync`, `transaction.rollbackAsync`, statement wrappers, …) plus the `pool.withConnection()` and `db.withTransaction()` helpers. The wrappers delegate to the callback implementations, so execution ordering and serialization semantics are unchanged, and rejections are always `Error` instances carrying `gdscode`/`gdsparams`. Documented in [README.md § Promises and async/await](README.md#promises-and-asyncawait).

**Remaining awareness points (documented, inherent to promises):**
- Promise wrappers can hide resource-leak bugs if callers forget `finally`; the `withConnection` / `withTransaction` helpers mitigate this.
- Mixing callbacks and promises in the same codebase increases the surface for subtle bugs; the docs recommend one style per project.
- Rejected promises that are not caught produce `UnhandledPromiseRejection` warnings — a difference from callback-style errors.

**Follow-up:** ✅ Done — the ServiceManager API (backup/restore/user management/trace/properties) now has `*Async` wrappers for every function, documented in [README.md § Service Manager functions](README.md#service-manager-functions).

### Phase C — Modern TypeScript ergonomics ✅ Done

- **Dual CJS + ESM exports** ✅ — package.json `exports` map with `types`/`import`/`require` conditions. The compiled CJS stays the single source of truth; Node's cjs-module-lexer makes every named export ESM-importable (`import { attach } from 'node-firebird'`), pinned by `test/unit/esm-exports.test.ts` and verified through a packed install. The documented `node-firebird/lib/*` subpaths keep working in both module systems (with and without `.js`). No major bump needed — nothing breaking, no full ESM-source migration required.
- **Generic query helpers** ✅ — `db.query<T>` / `db.execute<T>` (callback API, on databases and transactions), `queryAsync<T>` / `executeAsync<T>` (already shipped, incl. the `withMeta` → `QueryResult<T>` overloads), and the tagged-template `sql<T>`.

**Remaining caveat (inherent):** generic row typing is only as good as the types the user supplies; it does not validate SQL at compile time.

### Modern JavaScript Classes ✅ Done

Shipped as part of the TypeScript migration (v2.4.0): the prototype-based codebase now uses ES `class` syntax throughout `src/`.

---

## 4. Protocol Implementation Status

| Firebird Version | Protocol Versions | Status |
| :--- | :--- | :--- |
| 2.5 | 10, 11, 12, 13 | ✅ Implemented |
| 3.0 | 14, 15 | ✅ Implemented |
| 4.0 | 16, 17 | ✅ Implemented |
| 5.0 | 18, 19 | ✅ Implemented |
| 6.0 | 20 | ✅ Implemented |

### Firebird 3 Support

- **Protocol Versions 14 and 15:** ✅ Implemented.
- **Enhanced Authentication:** ✅ Implemented — Srp256 (SHA-256) alongside Srp (SHA-1) and Legacy_Auth.
- **Wire Protocol Encryption:** ✅ Implemented — Arc4 (RC4) stream cipher using SRP session keys.
- **Wire Protocol Compression:** ✅ Implemented — zlib compression for protocol 13+.
- **Packed (NULL-aware) Row Data:** ✅ Implemented — null bitmap for protocol 13+.
- **op_cond_accept Handling:** ✅ Implemented.
- **UTF-8 User Identification:** ✅ Implemented.
- **Database Encryption Callback:** ✅ Implemented — `op_crypt_key_callback` support; `dbCryptConfig` accepts plain text or base64-encoded keys.

### Firebird 4 Support

- **Protocol Versions 16 and 17:** ✅ Implemented.
- **Statement Timeout:** ✅ Implemented (Protocol 16+).
- **`INT128` Data Type:** ✅ Implemented.
- **Time Zone Support:** ✅ Implemented — `TIME WITH TIME ZONE`, `TIMESTAMP WITH TIME ZONE`, `sessionTimeZone` option (Protocol 16+).
- **`DECFLOAT` Data Type:** ✅ Implemented — `DECFLOAT(16)` and `DECFLOAT(34)` with full IEEE 754-2008 BID (Binary Integer Decimal) encoding/decoding.

### Firebird 5 Support

- **Protocol Version 18:** ✅ Implemented.
- **Bidirectional Cursors:** ✅ Implemented — scrollable cursors for remote database access.
- **`RETURNING` Multiple Rows:** ✅ Implemented — DML returning multiple rows.
- **`SKIP LOCKED`:** ✅ Implemented — `SELECT WITH LOCK`, `UPDATE`, and `DELETE` (pure SQL syntax compatibility).
- **Parallel Workers:** ✅ Implemented — client connection configuration via `parallelWorkers` (`isc_dpb_parallel_workers` DPB tag).
- **Protocol Version 19 (Inline BLOBs):** ✅ Implemented — support for `op_inline_blob` (114) packet decoding/caching, and `maxInlineBlobSize` (`isc_dpb_max_inline_blob_size` DPB tag `93`) connection parameter.

### Firebird 6 and Beyond

- **Protocol Version 20:** ✅ Implemented — the Protocol 20 "prepare hang" was root-caused (the server reads a trailing `p_sqlst_flags` field from `op_prepare_statement` since `PROTOCOL_PREPARE_FLAG`/protocol 20; the client did not send it, leaving the server blocked mid-packet) and fixed: the field is now sent, Protocol 20 is offered by default, and schema metadata (`relationSchema` via `isc_info_sql_relation_schema`) is returned on describe. `maxNegotiatedProtocols` remains as an escape hatch — the offered list is capped oldest-first, so `10` stops at Protocol 19 (the previous behavior). Integration tests in `test/protocol20.js`.
- **Srp384 and Srp512 Authentication Plugins:** ✅ Implemented — support for the SHA-384 and SHA-512 based Secure Remote Password (SRP) authentication plugins, dynamically upgraded during the connection handshake.
- **ChaCha and ChaCha64 Wire Encryption:** ✅ Implemented — support for the `ChaCha` and `ChaCha64` symmetric encryption algorithms in the wire protocol (incorporating SHA-256 session key stretching and IV mapping), providing a modern, secure alternative to the deprecated `Arc4` (RC4) cipher.
- **Creation with Different Owner (Issue #7718):** ✅ Implemented — `options.owner` sends `isc_dpb_owner` (102) on database creation, letting a superuser create a database owned by another user. Landed together with a DPB-tag correctness fix: `parallelWorkers`, `maxInlineBlobSize`, `searchPath` and `defaultSchema` were serialised with the WRONG tags (92–95 are the Firebird 4 replica/bind/decfloat tags — `parallelWorkers` silently switched the database into replica mode, `searchPath` failed the attach). The real values are 100/104/105; `defaultSchema` (which has no DPB tag of its own) is implemented by putting the schema first in the search path, since `CURRENT_SCHEMA` is the first existing schema of it. `isc_arg_warning` status-vector entries (e.g. "parallel workers value capped") are now parsed instead of hanging the connection. Live tests in `test/dpb-options.js`.

---

## 5. In-Flight PRs

These are open pull requests that are close to being merged and represent near-term deliverables.

- **[PR #385](https://github.com/hgourvest/node-firebird/pull/385)** — Use native `BigInt` instead of the `big-integer` library ✅ Merged
- **[PR #383](https://github.com/hgourvest/node-firebird/pull/383)** — `DECFLOAT` data type support ✅ Merged

---

## 6. Feature Parity with Other Node.js SQL Drivers (pg, mysql2, Postgres.js)

A review of what [node-postgres (`pg`)](https://node-postgres.com/), [`mysql2`](https://github.com/sidorares/node-mysql2) and [Postgres.js](https://github.com/porsager/postgres) offer, compared against what this driver already ships. The goal is not to copy every feature, but to adopt the idioms Node.js developers now expect from a database driver.

### Already at parity (no work needed)

- **Row streaming with backpressure** — `sequentially()` with the `(row, index, next)` / Promise form covers what `pg-cursor` / `mysql2`'s `.stream()` provide (a `Readable` wrapper is still proposed below for ecosystem interop).
- **Server push notifications** — Firebird `POST_EVENT` support is the counterpart of PostgreSQL `LISTEN/NOTIFY`.
- **Object and array row formats** — `db.query` (objects) / `db.execute` (arrays) match `rowMode: 'array'` (pg) and `rowsAsArray` (mysql2).
- **Wire compression** — shipped (mysql2 has it; pg does not).
- **Authentication plugins** — Srp/Srp256/384/512 + Legacy, negotiated automatically (mysql2's auth-switch equivalent).
- **Statement timeouts** — shipped for FB 4.0+.
- **BigInt-safe numerics** — native `BigInt` for `INT128`, full IEEE 754 `DECFLOAT` (ahead of both drivers here).
- **Prepared statements** — available via `newStatement()` (manual reuse; transparent reuse via the `statementCacheSize` LRU cache).

### Not applicable to Firebird

- **SSL/TLS transport** — Firebird uses its own wire encryption (Arc4/ChaCha/ChaCha64 via SRP session keys), already shipped; TLS is not part of the Firebird remote protocol.
- **Multiple statements per query string** (mysql2 `multipleStatements`) — not supported by Firebird DSQL; `EXECUTE BLOCK` already covers the use case server-side.

### Gaps worth implementing

Ordered roughly by expected user impact:

1. **Promise/`async`–`await` API** ✅ Implemented — `*Async` wrappers on every API plus `pool.withConnection()` / `db.withTransaction()` helpers ([TypeScript Phase B](#phase-b--dual-api-callbacks--promises--done)), including ServiceManager `*Async` wrappers.
2. **Query cancellation + `AbortSignal`** ✅ Implemented — `{ signal }` in query options (callback and promise APIs, database- and transaction-level) plus manual `db.cancel()` / `db.cancelAsync()`, built on out-of-band `op_cancel` (protocol 12+). Cancelled statements fail with `err.gdscode === GDSCode.CANCELLED`; already-aborted signals reject with `AbortError` without contacting the server. Documented in [README.md § Query Cancellation with AbortSignal](README.md#query-cancellation-with-abortsignal-firebird-25).
3. **Batch/bulk execution (Firebird 4 batch API)** ✅ Implemented — `executeBatch` / `executeBatchAsync` on database (all-or-nothing), transaction (partial success with per-record errors) and statement objects, built on protocol 16 `op_batch_create` / `op_batch_msg` / `op_batch_exec`. Metadata-exact encoding (NUMERIC scale, BigInt, BOOLEAN, TIMESTAMP, DECFLOAT), NULL bitmaps, chunked messages, `multiError` completion state. Neither pg nor mysql2 has protocol-level batching. BLOB/ARRAY batch parameters remain a follow-up. Documented in [README.md § Batch Execution](README.md#batch-execution-firebird-40).
4. **Pool observability and tuning** ✅ Implemented — the pool is now an `EventEmitter` (`connect`, `acquire`, `release`, `remove`, plus an opt-in `error` channel) with live metrics (`totalCount`, `idleCount`, `activeCount`, `waitingCount`) and idle lifecycle tuning: `idleTimeoutMillis` shrinks the pool down to `min` when traffic drops and the same sweep evicts dead idle connections. Resolves [#329](https://github.com/hgourvest/node-firebird/issues/329) (idle connections held forever) and [#343](https://github.com/hgourvest/node-firebird/issues/343) (dead pooled connections handed to callers). Documented in [README.md § Pool events and metrics](README.md#pool-events-and-metrics).
5. **Connection URI strings** ✅ Implemented — `firebird://user:password@host:3050/path/to/db.fdb?encoding=UTF8` accepted everywhere an options object is (attach/create/attachOrCreate/drop/pool and the `*Async` wrappers), with alias vs absolute-path vs Windows-path handling, percent-decoding, typed query-parameter coercion and an exported `parseConnectionUri`. Documented in [README.md § Connection URI strings](README.md#connection-uri-strings).
6. **Named placeholders** ✅ Implemented (2.9.0) — mysql2's `namedPlaceholders: true` (`SELECT * FROM t WHERE id = :id` with `{id: 1}`), rewritten client-side to positional `?` params. Documented in [README.md § Named placeholders](README.md#named-placeholders).
7. **Custom type parsers (`typeCast`)** ✅ Implemented — mysql2-style `typeCast(column, next)` connection option, called for every result column value (including NULLs) with full column metadata (`type`/`typeName`/`subType`/`scale`/`field`/`relation`/`alias`) and `next()` returning the default-decoded value (after `blobAsText`/`jsonAsObject`). Covers the row decode path and `blobAsText`-resolved text; SQL type codes exported as `Firebird.SQL_TYPES`. Subsumes future per-type flag requests (dates as strings, BIGINT as string, etc.). Documented in [README.md § Custom type parsers](README.md#custom-type-parsers-typecast).
13. **Exact numeric results (`numericMode`)** ✅ Implemented (2.15.0) — opt-in connection/URI option for `BIGINT`, `INT128` and the `NUMERIC`/`DECIMAL` types backed by them: `lossy` (default, unchanged behaviour), `safe` (number when the raw coefficient is within `Number.MAX_SAFE_INTEGER`, otherwise an exact scaled string) or `string` (always an exact, scale-preserving string). Fixes precision loss that `typeCast` cannot recover after decoding. Constants `NUMERIC_MODE_LOSSY`/`SAFE`/`STRING` and the `NumericMode` type are exported. Documented in [README.md § Fixed-point numeric results](README.md#fixed-point-numeric-results-numericmode).
8. **Prepared-statement cache** ✅ Implemented — `statementCacheSize` option: a per-connection LRU cache of **idle** prepared statements, transparently reused by `db.query`/`tx.query`/`sequentially`/`executeBatch` with no API changes. Statements leave the cache while in use (concurrent runs of the same SQL never share a cursor), failed statements and DDL are never cached, and LRU entries are dropped over the limit. The legacy `cacheQuery`/`maxCachedQuery` options map onto the same cache (now bounded). Documented in [README.md § Prepared-statement cache](README.md#prepared-statement-cache).
9. **`Readable` stream adapter** ✅ Implemented — `db.queryStream(sql, params, options)` / `transaction.queryStream(...)` returning an object-mode `Readable` built on `sequentially`'s `next()`-based backpressure (fetching pauses while the buffer is full). Early destroy — including a `pipeline()` teardown — aborts the fetch and releases the statement. Composes with `typeCast`/`blobAsText`/`jsonAsObject`. Documented in [README.md § Streaming rows with queryStream](README.md#streaming-rows-with-querystream).
10. **Configurable socket keepalive** ✅ Implemented — `enableKeepAlive` (default true) and `keepAliveInitialDelay` (default 60000 ms) connection options, same names as mysql2, also accepted as URI query parameters. Documented in [README.md § Connection options](README.md#connection-options).
11. **`nestTables` / duplicate-column handling** ✅ Implemented — mysql2's `nestTables` as a connection and per-query option: `true` nests each object row by source table (`row[table][column]`, self-joins nest under their query aliases via `isc_info_sql_relation_alias`, expression columns under `''`), a string separator flattens to `'table<sep>column'` keys. Composes with `typeCast`/`blobAsText`/`queryStream`/`lowercase_keys`; array rows unaffected. The shared key computation also fixed a latent `sequentially` bug: blob materialization aligned `Object.keys(row)` with the column metadata by index, which desyncs on duplicate JOIN column names. Documented in [README.md § Nested result tables](README.md#nested-result-tables-nesttables); tests in `test/nest-tables.js`.
12. **Multi-host pooling (`PoolCluster`)** ✅ Implemented — `Firebird.poolCluster`: named nodes (shared `defaults` + per-node overrides), each backed by a regular pool (health checks, recycling, metrics per node), selected by glob pattern with `rr`/`random`/`order` selectors. Connection failures fail over to the next matching online node; `removeNodeErrorCount` consecutive failures take a node offline (`'offline'` event) with `restoreNodeTimeout` timed restoration or manual `restore()`. `of(pattern)` facades, `withConnection`, `status()` metrics, dynamic `add`/`remove`, `destroy`. Documented in [README.md § Multi-host pooling](README.md#multi-host-pooling-poolcluster); live tests in `test/pool-cluster.js`. This was the LAST open roadmap item.

### Round 2 (July 2026): review vs node-postgres (`pg` 8.16) and [Postgres.js](https://github.com/porsager/postgres)

With items 1–11 above shipped, a second comparison pass against the current PostgreSQL drivers (`pg` 8.12–8.16 added per-query timeouts, ESM exports, SCRAM-SHA-256-PLUS, pool `min`/`maxUses`; Postgres.js is the ergonomics benchmark: tagged templates, savepoints, cursors, COPY streams, env-var config).

**Confirmed at parity** (no work needed): promise API + `withConnection`/`withTransaction` (pg `pool.query`, Postgres.js `sql.begin`); per-query timeouts (`timeout`, FB 4+ server-side — pg 8.13's per-query timeout is client-side only); query cancellation (`AbortSignal` / out-of-band `op_cancel`; Postgres.js cancels mid-execution the same way); cursors with backpressure (`sequentially` / `queryStream` ≈ Postgres.js `.cursor()`/`.forEach()`); connection reservation (`pool.get` ≈ `sql.reserve()`); pool `min` + idle reaping (pg 8.16 `min`, Postgres.js `idle_timeout`); pipelining (the protocol queue pipelines by design; deliberate per-query batching like Postgres.js's is possible today by issuing queries without awaiting); array-row mode (`execute` ≈ `.values()`); automatic prepared-statement reuse (`statementCacheSize` ≈ Postgres.js auto-prepare); LISTEN/NOTIFY counterpart (POST_EVENT); BigInt numerics; generic row typing on the promise API (`queryAsync<T>`).

**Not applicable to Firebird**: SSL/TLS + SCRAM channel binding (Firebird uses SRP + Arc4/ChaCha wire crypt); `queryMode` simple-vs-extended protocol switch (no such split in the Firebird protocol); logical-replication client subscription (Postgres.js `.subscribe()` — Firebird replication is server-to-server, not exposed to wire clients); multiple statements per query string (unchanged from Round 1).

**Gaps worth implementing** (continuing the numbering, ordered by expected impact):

13. **Affected-rows count + result metadata in the promise API** ✅ Implemented — per-query `withMeta: true` (callback and promise APIs) delivers `{ rows, fields, affectedRows, recordCounts, warnings }` without touching the bare-rows default. For DML — including `RETURNING` and `EXECUTE PROCEDURE` — `affectedRows` is the server-reported count (`isc_info_sql_records` via a new `op_info_sql` request, issued while the statement handle is still open) with per-verb `recordCounts`; for SELECT it is `rows.length` (pg's `rowCount` convention, no extra round-trip). `fields` reuses the typeCast column vocabulary plus nullability and relation alias/schema; TypeScript overloads resolve `queryAsync<T>(…, { withMeta: true })` to `QueryResult<T>`. Documented in [README.md § Result metadata and affected rows](README.md#result-metadata-and-affected-rows-withmeta); tests in `test/query-meta.js`.
14. **Tagged-template query API** ✅ Implemented — `db.sql` / `tx.sql` (Postgres.js style): interpolations compile to positional `?` params client-side (injection-safe by construction), queries are lazy thenables executing exactly once on await, embedded queries compose as fragments (text + params spliced in place), `sql('NAME')` produces safely quoted dot-qualified identifiers, arrays expand to `?, ?, ?` lists for `IN`, and `.options()` / `.withMeta()` / `.toQuery()` tie into the existing per-query options, the #13 result shape, and testing/logging. Pure client-side sugar in `src/sql-template.ts` over `queryAsync` — the callback API is untouched. Documented in [README.md § Tagged-template queries](README.md#tagged-template-queries-sql); tests in `test/sql-template.js` + `test/unit/sql-template.test.ts`. (Insert-from-object builders deferred until asked for.)
15. **Surface server warnings** ✅ Implemented — every `isc_arg_warning` on a successful response is now emitted as a `warning` driver event (`{ gdscode, params, message }`, message resolved via firebird.msg with a gdscode+params fallback for codes newer than the bundled file) and included in `withMeta` results. Emission is deferred one tick so a listener registered inside the attach callback still catches attach-time warnings (e.g. "parallel workers value capped"). Documented in [README.md § Driver Events](README.md#driver-events); test in `test/query-meta.js`.
16. **Savepoint helpers** ✅ Implemented — `transaction.savepoint(work)`: SAVEPOINT on entry, RELEASE on resolve, ROLLBACK TO on reject (undoing only work's changes, transaction stays usable, original error rethrown with any rollback failure attached as `err.savepointRollbackError`). Nestable via generated names, mirroring `withTransaction` / Postgres.js `sql.savepoint()`. Documented in [README.md § Savepoints](README.md#savepoints); live tests in `test/savepoints.js`.
17. **Environment-variable configuration defaults** ✅ Implemented — `normalizeOptions` (the single entry point for attach/create/pool/URI strings) falls back to `ISC_USER` / `ISC_PASSWORD` (Firebird's own isql conventions) plus `FIREBIRD_HOST` / `FIREBIRD_PORT` / `FIREBIRD_DATABASE` / `FIREBIRD_ROLE` for settings the caller omitted. Explicit options always win, built-in defaults apply last, caller-owned option objects are never mutated. Documented in [README.md § Connection options](README.md#connection-options); unit tests in `test/unit/env-defaults.test.ts`.
18. **Pool connection recycling** ✅ Implemented — `maxUses` (pg) retires a physical connection after N checkouts, `maxLifetimeMillis` (Postgres.js `max_lifetime`) T ms after creation. Enforced when the connection returns to the pool, and the idle sweep also retires over-lifetime idle connections (even below `min` — recycling is the point; replacements are created on demand). Both default off. Documented in [README.md § Pool events and metrics](README.md#pool-events-and-metrics); live tests in `test/pool-recycling.js`.
19. **Row-key transforms** ✅ Implemented — `transformKeys` (connection-level and per-query): the built-in `'camel'` (`FIRST_NAME` → `firstName`) or a custom `(key) => key` mapper, applied in `computeColumnKeys` after `lowercase_keys` and to both parts of `nestTables` keys, so the decoder and the blob resolver stay in agreement. Custom mappers are guarded like typeCast (a throw falls back to the untransformed key instead of desyncing the decode loop). Column metadata keeps raw aliases. Documented in [README.md § Transforming row keys](README.md#transforming-row-keys-transformkeys); live tests in `test/transform-keys.js`.
20. **Bulk-insert Writable stream** ✅ Implemented — `db.batchStream(sql, { flushRows })` / `transaction.batchStream(...)`: an object-mode Writable flushing parameter rows in chunks through one prepared statement via the Firebird 4 batch API, with Writable backpressure (writes pause while a chunk is in flight). The Database form is all-or-nothing in its own transaction (commit on finish, rollback on error/destroy); totals in `stream.recordCount`/`affectedRows`. The BLOB prerequisite landed with it: `executeBatch` now accepts Buffers/strings/objects on BLOB columns — uploaded as transaction blobs (initiated back-to-back so the deferred blob ops pipeline) and referenced by quad id in the batch messages (default BLOB_NONE policy). ARRAY params remain unsupported. Documented in [README.md § Bulk-insert stream](README.md#bulk-insert-stream-batchstream-firebird-40); tests in `test/batch-stream.js` (protocol-gated).

ESM/CJS dual exports (pg ships both since 8.15) and callback-API generics shipped in 2.13.0 under [TypeScript Phase C](#phase-c--modern-typescript-ergonomics--done), with no major version bump needed.

---

## Suggested Release Buckets

| Target | Items |
| :--- | :--- |
| Shipped in 2.4.0 | TypeScript 7 migration (ES classes, generated typings); Firebird database events (POST_EVENT); Srp256/384/512 auth; ChaCha/ChaCha64 wire encryption; Protocol 18/19 features (scrollable cursors, multi-row RETURNING, parallel workers, inline BLOBs); Firebird 6.0 features (schemas, tablespaces, JSON, ROW type); raw Buffer params; P0 fixes #387, #357 |
| Next minor | Promise/async-await API ✅ done (TS Phase B + `withConnection` / `withTransaction` helpers); pool observability ✅ done (events + metrics + idle reaping, resolves #329/#343); connection URI strings ✅ done; TS strictness hardening (Phase A.1) ✅ done (full `strict: true`); ServiceManager promise wrappers ✅ done; P1 issue #341 (failing RETURNING poisons connection) ✅ done |
| Next minor (cont.) | Query cancellation + `AbortSignal` ✅ done |
| Next minor (cont.) | Firebird 4 batch API (bulk inserts) ✅ done |
| Shipped in 2.9.0 | named placeholders; traditional `host[/port]:database` connection strings; deferred-op response queue fix |
| Shipped in 2.10.0 | `typeCast` hook; statement cache (`statementCacheSize` LRU); `queryStream` Readable adapter; configurable keepalive; ServiceManager promise wrappers; failing `RETURNING` fix (#341); Firebird 2.5 prepare-hang fix (#312); full TS strict mode + wire-core types (Phase A.1/A.2); Protocol 20 (prepare hang fixed — `p_sqlst_flags`; v19 cap lifted); database creation with different owner (#7718, `options.owner`); FB5/FB6 DPB-tag fixes (`parallelWorkers` no longer switches the database into replica mode) + `isc_arg_warning` parsing |
| Shipped in 2.11.0 | `nestTables` (mysql2-style nested / table-qualified object rows); `relationAlias` describe metadata actually requested; `sequentially` blob/key alignment fix |
| Shipped in 2.12.0 | Result metadata + affected rows (`withMeta`, #13); server `warning` events (#15); tagged-template query API (`db.sql`/`tx.sql`, #14); savepoint helpers (#16); env-var config defaults (#17); pool recycling (`maxUses`/`maxLifetimeMillis`, #18); row-key transforms (`transformKeys`, #19); SRP CI flake diagnosed (socket RST, not auth) |
| Shipped in 2.13.0 | Bulk-insert stream + BLOB batch params (#20 — Round 2 complete); ESM/CJS dual exports (no major bump needed); callback-API generics (Phase C); single-byte codepage support (WIN125x/ISO8859_x/KOI8/DOS866 — closed #319/#301/#422); wire-buffer aliasing fix; guarded background 'error' events; issue-tracker triage fixes (#122 booleans, #156 escape, #305 EXECUTE PROCEDURE blobs) — **issue tracker emptied: 47 → 0** |
| Shipped in 2.14.0 | Multi-host pooling (`poolCluster`, #12) — **Rounds 1 & 2 complete** |
| Shipped in 2.15.0–2.19.1 | Exact fixed-point numerics (`numericMode`: `lossy` / `safe` / `string`); Firebird 6.0 enhanced collation metadata (`charSetId` / `collationId`); IPv4/IPv6 `ipFamily` option; iterative `doSynchronousLoop` (prevents call-stack overflow on large synchronous fetches); SRP auth-chain switching fix (#438); deferred socket write accumulation fix (#411) |
| Shipped in 2.20.0 | Truncated statement `describe()` pagination via `isc_info_sql_sqlda_start` for > ~1,800 parameters (#446, ✅ done); Benchmark Suite (`benchmarks/`, ✅ done); Connection `ping()` API (`op_ping`), pool `pingIntervalMillis`, & client-side `socketTimeout` request watchdog (#11, ✅ done) |
| Shipped in 2.21.0 | Optional Native Driver Support (`node-firebird-driver-native`, `{ native: true }`, `Firebird.native`, `Firebird.hasNativeDriver()`, ✅ done); Multi-Driver Benchmark Comparison (`benchmarks/compare.js`, `benchmarks/COMPARISON.md`, CI benchmark workflow step, ✅ done); TypeScript Phase A.2 Wire-Core Strict Typing (267 `: any` → 0 across `connection.ts`, `service.ts`, `xsqlvar.ts`, ✅ done); Zero-Overhead Diagnostics Channel (`node:diagnostics_channel`, #10, ✅ done) |
| Shipped in 2.22.0 | `dateStrings` option + exact wall-time parameter codec (#454); wire-crypt key clumplet parsing + ChaCha64/ChaCha negotiation (#453); `detach()` / `pool.destroy()` settle when the server ended the attachment (#452); `Date` → `TIME/TIMESTAMP WITH TIME ZONE` bound in UTC (#451); DECFLOAT BLR descriptor + IEEE 754 DPD codec fix (#450); status-vector strings decoded with the connection charset (#447); socket closed / no reconnect on failed or dropped attach (#449) |
| Shipped in 2.22.1 | Rows fetched for `SELECT ... FOR UPDATE` (#457) |
| Shipped in 2.23.0 | Optional embedded WebAssembly engine backend (`firebird-wasm`, `{ wasm: true }`, Round 3 #14) |

---

## 7. Round 3: Performance, Speed & Next-Generation Ergonomics (completed items)

Open Round 3 items are tracked in [ROADMAP.md](ROADMAP.md#round-3-performance-speed--next-generation-ergonomics).

1. **Incremental Packet Reassembly in Socket `data` Handler** ✅ Implemented
   - **Was:** a response spanning several TCP chunks was `Buffer.concat`-ed with each new chunk and decoded again from its first byte, so large fetches and BLOB segments cost O(N²), and the `row` event / `nbrowsfetched` fired again for rows decoded by a failed attempt.
   - **Deliverables:** fetch responses (`op_fetch_response` / `op_sql_response`) suspend at a row boundary and resume there on the next chunk, keeping the rows already decoded, so each row is decoded, emitted and counted once. For every packet, a read past the end of the buffer (an opaque's announced length) gives a lower bound on the bytes still needed: chunks below it are only queued and the buffer is flattened once. Mock benchmark, 16 KB chunks: 10,000-row fetch 360 → 8.5 ms, 8 MB `op_response` 339 → 4.5 ms. Offline tests in `test/mock-server.js` ("Packet reassembly").

6. **Benchmark Suite & Multi-Driver Comparison (`benchmarks/`)** ✅ Implemented
   - **Deliverables:** Zero-dependency benchmark suite (`npm run bench` / `npm run bench:live` / `npm run bench:compare` / `--json`) measuring offline wire serialization (`XdrWriter`/`XdrReader`, `BitSet`, `BlrReader.readSegment`, `DECFLOAT`), `decodeResponse` row decode throughput across modes (`asObject`, array, `lowercase_keys` + `camel`, `nestTables`), large `describe()` parsing (1,500 bind params), `Srp256` handshake proof & `Arc4` cipher throughput, live Firebird server benchmarks (`statementCacheSize` speedup, 1k-row `SELECT`, `executeBatchAsync`, 64 KB `BLOB` round-trip), and head-to-head comparisons against `node-firebird-driver-native` and `node-firebird-driver-wire` ([`benchmarks/COMPARISON.md`](benchmarks/COMPARISON.md)).

10. **Zero-Overhead Diagnostics Channel (`node:diagnostics_channel`)** ✅ Implemented
    - **Deliverables:** Publishes structured events on Node's built-in `diagnostics_channel` (`firebird:query:start`, `firebird:query:end`, `firebird:query:error`, `firebird:pool:checkout`, `firebird:transaction`) gated by `channel.hasSubscribers` so OpenTelemetry and APM tools can instrument `node-firebird` (both wire and optional native drivers) with zero overhead when unsubscribed (`src/diagnostics.ts`, `Firebird.DIAGNOSTICS_CHANNELS`, `Firebird.diagnosticsChannels`).

11. **Connection `ping()` API & Client-Side Request Watchdog** ✅ Implemented
    - **Deliverables:**
      - `db.ping([timeout], [callback])` / `db.pingAsync([timeout])` using `op_ping` (Protocol 13+ / Firebird 3.0+) with automatic fallback to `op_info_database` on Protocol 10–12, plus optional pool checkout health verification after idle periods (`pingIntervalMillis` / `pingTimeoutMillis`).
      - Opt-in client-side `socketTimeout` pending-request watchdog so requests on dead/blackholed TCP connections settle deterministically with `ETIMEDOUT` and destroy the dead socket (each arriving TCP data chunk resets the timer).

12. **TypeScript Phase A.2 — Wire-Core Strict Typing** ✅ Implemented
    - **Deliverables:** Replaced all 267 explicit `: any` annotations in `src/wire/connection.ts` (138 → 0), `src/wire/service.ts` (96 → 0), and `src/wire/xsqlvar.ts` (33 → 0) with concrete internal interfaces (`TextEncodingOptions`, `TextState`, `DecodedCellValue`, `SQLParamValue`, `BlobHandle`, `BatchCompletionState`, `ResolvedTextBlobInfo`, `PendingTextBlobResolver`, `AuxSocketInfo`, `DecodedWirePacket`, `PipeableBlobEmitter`, `ServiceBackupOptions`, `ServiceNBackupOptions`, `ServiceRestoreOptions`, `ServiceNRestoreOptions`, `ServiceFixPropertiesOptions`, `ServiceUserMutationOptions`, `ServiceQueryResult`, etc.).

13. **Optional Native Driver Support (`node-firebird-driver-native`)** ✅ Implemented
    - **Deliverables:** Optional `{ native: true }` / `Firebird.native` / `Firebird.hasNativeDriver()` adapter over `node-firebird-driver-native` (`libfbclient.so` / `fbclient.dll` / `libfbclient.dylib`), preserving the `node-firebird` callback + Promise API (`queryAsync`, `executeAsync`, `executeBatchAsync`, `withTransaction`, `savepoint`, `db.sql`, `statementCacheSize`, `pool`, `embedded: true`).

14. **Optional Embedded WebAssembly Engine (`firebird-wasm`)** ✅ Implemented
    - **Deliverables:** an optional `{ wasm: true }` backend, with `Firebird.wasm` and `Firebird.hasWasmDriver()`, over the `firebird-wasm` package. It runs the Firebird engine in-process as WebAssembly, so it needs no server, `libfbclient` or native addon. Supports `memory://` and file-backed `.fdb` databases (`wasmPersist`: `commit` / `detach` / `manual`), and keeps the callback and Promise API, transactions (including retaining), savepoints, `executeBatch`, `withMeta`, `numericMode` and `dateStrings`. Tests are in `test/wasm.js` (no server needed). Benchmarks are in `benchmarks/wasm.js` (`npm run bench:wasm`) and are included in `bench:compare`. The guide, which covers browser use, is [docs/WASM.md](docs/WASM.md).

---

## 8. Round 4: Firebird 6 follow-ups (completed items)

D1. **Server-side named parameters (Firebird 6, [firebird#9204](https://github.com/FirebirdSQL/firebird/pull/9315))** ✅ Implemented
   - **Deliverables:**
     - On Protocol 20, the wire backend asks once per connection for `fb_info_features`.
     - When the server reports `fb_feature_named_parameters`, `namedPlaceholders` sends the SQL unchanged and binds a values-by-name object by the names in the input metadata. The bind section of the describe request now includes `isc_info_sql_field`.
     - `EXECUTE BLOCK` bodies now work with `namedPlaceholders: true`.
     - A repeated name is one server-typed parameter.
     - Unquoted names match keys case-insensitively.
     - Without the option, an object still binds `:name` markers on Firebird 6. A missing name is an error, not a silent `NULL`.
     - Older servers, and the native and WASM backends, keep the client-side rewrite.

D2. **Error messages and `GDSCode` for Firebird 5.0.x/6 codes** ✅ Implemented ([#466](https://github.com/hgourvest/node-firebird/pull/466))
   - **Deliverables:**
     - `scripts/generate-messages.mjs` regenerates `src/firebird.msg.json` (2648 messages) and `GDSCode` (1570 constants) from Firebird's `impl/msg/*.h`.
     - An unknown code reads `Unknown error <gdscode>: <params>`.

D3. **Re-prepare on `isc_old_format`** ✅ Implemented ([#468](https://github.com/hgourvest/node-firebird/pull/468))
   - **Problem (confirmed):** with `statementCacheSize`, any DDL on a table or view, from any connection, made the next run of each affected cached statement fail on Firebird 6 with "Statement format outdated, need to be reprepared".
   - **Deliverables:**
     - `query`/`execute` (streaming included) and `executeBatch` drop the outdated statement and any idle cached copy, then prepare and run it again, once.
     - The server checks the format before anything runs, so DML is never applied twice.

D4. **Unix domain sockets (Firebird 6, [firebird#9033](https://github.com/FirebirdSQL/firebird/pull/9034))** ✅ Implemented
   - **Deliverables:**
     - A `socketPath` option and Firebird's `unix://<socket path>:<database>` connection string, for databases and services.
     - Events use the server's per-channel socket (`fb_event.<pid>.<n>`), resolved in the directory of the client's `socketPath`, so container bind mounts work.
     - Live tests in `test/unix-socket.js` run when `FIREBIRD_SOCKET` is set. Mock-server tests cover attach and event-path resolution.

D5. **Services API: backup, restore and statistics switches** ✅ Implemented
   - **Deliverables:**
     - `backup`/`restore` options for Firebird 6 FAST_PATH, schema data filters and tablespace restore mapping (`tspaths`, `tsmappingfile`, `tsoriginalpaths`).
     - The older switches that were missing: `skipdata`/`includedata`, encrypted backups (`crypt`/`keyholder`/`keyname`), `stats`, `zip`, `directio` and `parallelworkers`.
     - `getStats` takes `table`, `schema` and `tablespace` (gstat `-t`, `-sch`, `-ts`).
   - **Fixed along the way:**
     - `restore({ metadataonly })` set the `fix_fss_metadata` tag value as option bits.
     - `individualcommit: false` and `create: false` were ignored.
     - `nogarbagecollect` was only read under its misspelling `nogarbasecollect`, which still works.
     - A service attach without `database` crashed with an uncaught `TypeError`.
   - **Tests:** `test/service-switches.js` decodes the SPB each option sends and runs the switches against Firebird 3–6.

D6. **Transaction options** ✅ Implemented
   - **Deliverables:**
     - `Firebird.ISOLATION_READ_COMMITTED_READ_CONSISTENCY` (`isc_tpb_read_consistency`, Firebird 4+). The native and WASM backends map it to READ COMMITTED, which Firebird 4+ runs as read consistency by default.
     - `snapshotNumber` (`isc_tpb_at_snapshot_number`, Firebird 4+) shares an active transaction's snapshot. It implies SNAPSHOT isolation.
     - `autoReleaseTempBlobId` (`isc_tpb_auto_release_temp_blobid`, Firebird 5+).
     - `reserving` replaces the commented-out TODO. It sends SQL `RESERVING` as `isc_tpb_lock_read`/`lock_write`, then `isc_tpb_lock_table_schema` on Firebird 6, then the lock type.
     - The native and WASM backends reject the last three options instead of dropping them.
   - **Tests:** `test/transaction-options.js` checks the TPB bytes and runs each option against Firebird 3–6. `test/api-backends.js` covers the rejection.

D7. **Schema and savepoint notes** ✅ Implemented
   - **Deliverables:**
     - `db.dropSchema(name, { cascade, ifExists })` for `DROP SCHEMA [IF EXISTS] … [CASCADE]` (Firebird 6).
     - The README documents that Firebird 6 refuses DDL while a user savepoint is active.
   - **Bug found on the way:** after `work` failed, `transaction.savepoint()` rolled back to the savepoint but never released it. The savepoint stayed active for the rest of the transaction, so on Firebird 6 every later DDL in that transaction failed. All three backends now release it after the rollback.
   - **Tests:** `test/tablespaces.js` (DDL and live `dropSchema`), `test/savepoints.js` (DDL under a savepoint) and `test/api-backends.js` (release after rollback, on all three backends).

### E. Parity with pg 8.23, mysql2 3.26 and Postgres.js 4.3 (completed items)

E1. **Fewer round trips per query** ✅ Implemented
   - **Change:** the wire backend sends a SELECT's first `op_fetch` right behind its `op_execute`, as fbclient does under lazy send. The server answers both in order, and `fetchAll` takes that first batch. An autocommitted SELECT now takes 4 round trips instead of 5: `op_transaction`, `op_prepare`, `op_execute` + `op_fetch`, then `op_free_statement` + `op_commit`. Scrollable cursors are left as they were.
   - **Only on an otherwise idle connection:** the fetch is pipelined only when the execute is the connection's only outstanding request. Otherwise it could overtake requests issued while the execute is in flight, such as another transaction's commit. On Firebird 3 a read-committed fetch waits for an uncommitted row, so a fetch queued ahead of that row's commit on the same connection is never answered. CI caught this with `test/returning-failure.js` on Firebird 3.
   - **Measured** through a proxy adding 10 ms each way (Firebird 6): a 1-row SELECT went from 108 ms to 87 ms, and a 1000-row SELECT from 217 ms to 197 ms.
   - **Failures:** if `op_execute` fails, the server rejects the pipelined fetch too. Only the execute error is reported, and the connection and transaction stay usable. An error in the fetch is reported as before.
   - **Tests:** `test/pipelined-fetch.js`.
   - **`op_execute2` for singleton results:** nothing left to do. The driver already sends `op_execute2` for every statement that returns at most one row (`EXECUTE PROCEDURE`, single-row `INSERT`/`UPDATE … RETURNING`). Sending it for a SELECT would make the server treat the query as a singleton select, which fails with "multiple rows in singleton select" when a second row exists. It would also save no round trip, because the first fetch already travels with the execute.
   - **Where every query shape stands now** (counted on Firebird 6): an autocommitted query takes 4 round trips: `op_transaction`, `op_allocate_statement` + `op_prepare_statement`, `op_execute` (+ `op_fetch`) or `op_execute2`, then `op_free_statement` + `op_commit`. A query inside an open transaction takes 2, plus the deferred `op_free_statement`. The rest is the floor: the prepare needs the transaction handle, and the execute needs the input format that the prepare returns.

E2. **Skip the auth-plugin round trip** ✅ Implemented
   - **Problem:** the client leads with Srp512. A server whose `AuthServer` list starts with another SRP variant (Srp256 by default on Firebird 4+, Srp on Firebird 3) answers with a plugin switch, which cost one extra round trip on every new connection.
   - **Change:** the wire backend remembers, in memory, the SRP plugin each server accepted, keyed by Unix socket path, host, port and user (case-insensitive), and leads with it on the next connection. If the server's configuration has changed since, it switches plugins as before and the new plugin is remembered. An explicit `pluginName` is used as given and not remembered. A failed login is not remembered. Only SRP variants are kept, so a Legacy_Auth fallback never makes the client send the DES hash first. The cache holds at most 256 entries; `Connection.clearAuthPluginCache()` empties it.
   - **Measured** on Firebird 6 (`AuthServer = Srp256`): attaching takes 4 round trips instead of 5 from the second connection on.
   - **Tests:** `test/auth-plugin-cache.js` (Firebird 3, 4, 5 and 6).

E3. **Authentication hardening** ✅ Implemented (default change planned for 3.0)
   - **Change:** a new `authPlugins` option (array or comma-separated string, wire backend) lists the auth plugins the client accepts. Only those are offered in `op_connect` and `op_cont_auth`. A server that asks for any other plugin is refused before a credential for it is sent: in `op_cond_accept` / `op_accept_data`, in a plugin switch or chained step (`op_cont_auth`), and on servers older than protocol 13 (Firebird 2.5 and earlier), whose DPB password is a Legacy_Auth login. Unknown names, an empty list and a `pluginName` outside the list are rejected before connecting.
   - **Default kept in 2.x:** the default list still ends with Legacy_Auth, so Firebird 2.5 servers and legacy-only accounts keep working. A login that falls back to Legacy_Auth without `authPlugins` or `pluginName` emits one `DeprecationWarning` (`FIREBIRD_LEGACY_AUTH`) per process. **3.0:** drop Legacy_Auth from the default list.
   - **Bug fixed on the way:** `op_service_attach` always put the password in clear in its SPB, even on Firebird 3+ where `op_connect` had already authenticated. With wire encryption off, the password crossed the network in clear. It is now sent only before protocol 13, as `attach()` already did.
   - **Not covered:** the native backend follows fbclient's `AuthClient` setting.
   - **Tests:** `test/mock-server.js` (offered list, three refusal paths, option validation, the warning, no password in the service SPB) and `test/auth-plugins.js` (live, Firebird 3–6).

E4. **Session reset when a connection returns to the pool** ✅ Implemented
   - **Problem:** the pool handed the next borrower the session exactly as the last one left it: `USER_SESSION` context variables, rows of `ON COMMIT PRESERVE ROWS` temporary tables, and session settings such as `SET TIME ZONE`, `SET BIND` or `SET DECFLOAT`.
   - **Change:** a new pool option, `resetOnRelease` (default false), runs `ALTER SESSION RESET` on every connection returned to the pool. The connection counts as active until the server answers, so no one can borrow it before the reset is done. If the reset fails, the connection is closed (`error` + `remove` events) and replaced on demand. The common cause is a borrower that released the connection with a transaction still open.
   - **`db.resetSession()` / `resetSessionAsync()`** on every backend. It resolves to false, without sending anything, on a server that does not report `fb_feature_session_reset` (Firebird 3). The wire backend reads the server's `fb_info_features` once per attachment and shares the answer with the named-parameter check. The native and WASM backends send the statement and treat "Token unknown" as unsupported.
   - **Tests:** `test/pool-session-reset.js`.

E5. **Per-checkout pool leases** ✅ Implemented (opt-in)
   - **Problem:** the pool handed the same `Database` object to every borrower. A reference kept after `detach()` could still run queries inside the next borrower's session, and a second `detach()` released the next borrower's checkout.
   - **Change:** with the new pool option `leases: true`, `get()` (and `withConnection`, `getAsync` and `PoolCluster`) returns a lease for each checkout. The lease is a `Proxy` over the pooled Database, so the whole API and `instanceof` work unchanged. After its `detach()`, every method fails with `FIREBIRD_CONNECTION_RELEASED`: `*Async` methods and `withTransaction` reject, callback methods call back with the error, and other calls throw. A repeated `detach()` is a no-op, and `db.sql` is rebuilt per lease so a tag kept from it is refused too. Event-listener methods and `escape()` keep working. Pool events still carry the underlying Database.
   - **Not covered:** transactions, statements and streams already obtained through a lease are not wrapped. Releasing with a transaction still open is better handled with `resetOnRelease` (E4), which closes such a connection.
   - **Tests:** `test/pool-leases.js`, plus a cross-backend check in `test/api-backends.js` (wire, native, WASM).

E6a. **Temporal parameters** ✅ Implemented
   - **Problem:** Node 26 ships `Temporal`. A Temporal parameter for a date or time column failed, because `new Date(value)` throws on Temporal objects.
   - **Change:** `PlainDate`, `PlainTime`, `PlainDateTime`, `ZonedDateTime` and `Instant` are accepted as parameters on the wire, native and WASM backends, and in `executeBatch`.
     - For `DATE` / `TIME` / `TIMESTAMP`, a value is sent as its wall clock. An `Instant` is read in the process time zone, as a `Date` is.
     - For the `WITH TIME ZONE` types, a `ZonedDateTime` keeps its own zone: the wire backend sends it as text with the zone name for the server to resolve. An `Instant` is sent in UTC. A plain value gets the session time zone.
     - A `PlainTime` for a `DATE` or `TIMESTAMP`, or a `PlainDate` for a `TIME`, throws a `TypeError`.
     - Values are recognised by `Symbol.toStringTag`, so a polyfill works too.
   - **Precision:** the wire and WASM backends keep 100 µs. The native backend binds through node-firebird-driver, which takes a `Date`, so it keeps 1 ms.
   - **Limits:** the batch message and the native binding are binary. For a `WITH TIME ZONE` column they need a `ZonedDateTime` or an `Instant`, because only the server knows the session time zone. In a batch the value is stored in UTC.
   - **Also:** `db.escape()` writes Temporal values as Firebird literals, and `jsonAsObject` no longer turns them into JSON.
   - **Tests:** `test/temporal-params.js` (wire, skipped below Node 26), plus a cross-backend check in `test/api-backends.js`.

E6b. **Temporal results** ✅ Implemented
   - **Problem:** results were `Date` objects, which hold milliseconds and a local wall clock. Firebird keeps 100 µs, and a `WITH TIME ZONE` value keeps its zone, which the driver discarded.
   - **Change:** a `temporal` option (connection, URI and per query) returns `DATE` as `PlainDate`, `TIME` as `PlainTime`, `TIMESTAMP` as `PlainDateTime` and `TIMESTAMP WITH TIME ZONE` as a `ZonedDateTime` in its own zone. This works on the wire, native and WASM backends.
     - `TIME WITH TIME ZONE` comes back as Firebird's own text (`'12:34:56.7890 Europe/Bucharest'`), because Temporal has no zoned time of day.
     - A type listed in `dateStrings` stays a string.
   - **Zone IDs:** the wire protocol sends a zone as a 16-bit ID. `src/time-zones.ts` maps it to a name with Firebird 6's `RDB$TIME_ZONES` list, which Firebird only appends to. A test checks it against the server's table. The ID arrives sign-extended (Europe/Bucharest, 65088, reads as -448), so it is masked.
   - **Failing early:** the fetch loop reads any decoder exception as a short packet and waits for more data. A missing `Temporal` global is therefore reported at attach and before a query executes, never while rows are decoded.
   - **Tests:** `test/temporal-results.js` (wire, skipped below Node 26), plus a cross-backend check in `test/api-backends.js`.

E7. **Credentials as functions** ✅ Implemented
   - **Problem:** with rotating credentials (a secrets manager, short-lived tokens), a pool kept the password it was created with, so a rotation meant rebuilding the pool.
   - **Change:** `user` and `password` may be sync or async functions, called for each new connection. That covers every attach, every connection a pool opens and every automatic reconnect, on the wire, native and WASM backends.
     - The attach entry points resolve the functions into a copy of the options, so the protocol code still sees strings. The copy keeps the functions, under a symbol, so the wire backend's reconnect calls them again.
     - A throwing or rejecting function fails the attach or the checkout with its own error. A result that is not a string fails with a `TypeError`.
   - **Tests:** `test/credentials.js` (wire, including a dropped-socket reconnect and pool rotation), plus a cross-backend check in `test/api-backends.js`.

E8. **Pool hooks and limits** ✅ Implemented
   - **`onConnect(db)` init hook** (`pg` 8.20): sync or async function called once per new physical connection opened by the pool (and `PoolCluster`, across the wire, native and WASM backends) and awaited before its first checkout and before `'connect'` / `'acquire'` fire. Receives the underlying `Database` even with `leases: true`, holds the pool creation slot while running so `max` is respected, and if it throws or rejects, fails the checkout with that error, physically closes the connection and wakes the next queued waiter.
   - **`queueTimeoutMillis`** (Postgres.js `queue_timeout`): bounds how long a checkout may wait in the queue for a free connection slot; expires with `err.code === 'FIREBIRD_QUEUE_TIMEOUT'` without disturbing active connection creation once a slot is granted.
   - **`allowExitOnIdle`** (`pg` `allowExitOnIdle`): `unref()`s pooled sockets (including any idle shared auxiliary event socket) while connections sit idle in the pool and `ref()`s them again on checkout (before checkout `ping()`) and during `pool.destroy()`, allowing Node.js processes to exit naturally when idle.
   - **Tests:** `test/unit/pool-hooks.test.ts` (unit + real TCP subprocess exit checks), `test/pool-hooks.js` (live Firebird server + subprocess check), `test/api-backends.js` (wire, native, WASM) and `test/uri.js`.
