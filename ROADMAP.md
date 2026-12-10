# Node-Firebird Roadmap

This document lists the **open** development work for `node-firebird`. Everything that has already shipped — Rounds 1 & 2 (feature parity with pg / mysql2 / Postgres.js), the TypeScript 7 migration, Firebird 3–6 protocol support, the resolved issue backlog, release history and the completed Round 3 items — is archived in [ROADMAP_DONE.md](ROADMAP_DONE.md).

> **Note:** Please check the [GitHub issues page](https://github.com/hgourvest/node-firebird/issues) for the most up-to-date list of open items, and feel free to open new issues or add a 👍 to existing ones to help prioritize.

---

## Guiding Principles

- **Stability first:** fix hangs, leaks, and "callback never called" scenarios before adding new API surface.
- **Compatibility:** keep the current callback API stable while adding promise/TypeScript improvements.
- **Framework-friendly:** make it straightforward to use in web frameworks (Express, Fastify, etc.) without connection leaks.
- **Incremental delivery:** ship small, reviewable changes rather than large rewrites.

---

## Round 3: Performance, Speed & Next-Generation Ergonomics

Round 3 focuses on **wire-protocol throughput**, **reducing GC/allocation pressure in hot paths**, and **modern JavaScript/TypeScript ergonomics**. Completed Round 3 items (#1 packet reassembly, #6 benchmark suite, #10 diagnostics channel, #11 `ping()` + watchdog, #12 wire-core strict typing, #13 native driver, #14 WebAssembly engine) are in [ROADMAP_DONE.md](ROADMAP_DONE.md#7-round-3-performance-speed--next-generation-ergonomics-completed-items). The numbering below is kept so links and references stay stable.

Use the benchmark suite (`npm run bench` / `bench:live` / `bench:compare`) to measure each performance item before and after the change.

### A. Speed & Wire-Protocol Performance

2. **Buffer-Backed Null Bitmaps (Eliminate Per-Row `BitSet` Allocations)**
   - **Bottleneck:** `new BitSet(buffer)` (`src/wire/serialize.ts`) allocates a JS array and runs a nested bit-unpacking loop for every row decoded in `op_fetch_response` and every row encoded in `executeBatch` / `sendExecute`.
   - **Deliverables:** Read and write null indicator bits directly on a `Buffer` / `Uint8Array` (`(buf[col >>> 3] & (1 << (col & 7))) !== 0`), removing thousands of temporary objects and array allocations per fetch batch.

3. **Precomputed Statement Output BLR & Column Keys**
   - **Bottleneck:** `CalcBlr(blr, statement.output)` is rebuilt on every `op_fetch` call even though `statement.output` is immutable after `prepare()`, and `computeColumnKeys()` / `resolveNestTables()` / `resolveKeyTransform()` are recomputed on every `op_fetch_response` packet.
   - **Deliverables:** Precompute and cache the output BLR buffer on the `Statement` during `describe()`, and cache the resolved column keys per statement execution.

4. **O(N) BLOB Segment Assembly & `Buffer.allocUnsafe` in Hot Writers**
   - **Bottleneck:** `BlrReader.readSegment()` reallocates and copies `Buffer.alloc(tmp.length + len)` inside a `while` loop (O(S²) for multi-segment BLOB chunks), and `XdrWriter.ensure()` / `Arc4.transform()` zero-fill freshly allocated buffers immediately before overwriting every byte.
   - **Deliverables:** Collect segments and concatenate once (or pre-calculate total segment bytes in a first pass), and use `Buffer.allocUnsafe()` where all bytes are unconditionally written before exposure.

5. **Pipelined Multi-BLOB Uploads in `executeStatement`**
   - **Bottleneck:** `PrepareParams` in `executeStatement` uploads BLOB parameters strictly sequentially (`createBlob2` → `batchSegments` → `closeBlob` for parameter 1 before starting parameter 2), paying 3 network round-trips per BLOB parameter.
   - **Deliverables:** Pipeline BLOB parameter uploads back-to-back (matching `executeBatch`'s `uploadBlob` pre-pass) so multiple BLOB parameters in a single `query`/`execute` share a single network round-trip.

### B. Developer Experience & Remaining Polish

7. **Explicit Resource Management (`using` / `await using` — `Symbol.asyncDispose`)**
   - **Deliverables:** Implement `[Symbol.asyncDispose]()` on `Database` (pooled release / detach), `Transaction` (auto-rollback if uncommitted), `Statement` (`releaseAsync()`), and `Pool` / `PoolCluster` (`destroyAsync()`), enabling TypeScript 5.2+ / Node.js `await using db = await pool.getAsync()`.

8. **Batched `AsyncIterable` Cursor (`db.cursor` / `tx.cursor`)**
   - **Deliverables:** Lightweight `AsyncIterable` cursor yielding rows or fixed-size row batches (`for await (const row of db.cursor(sql, params))`) directly over `fetch()` without Node `Readable` stream wrapper overhead.

9. **Tagged-Template Object Builders (`db.sql` Insert / Update Helpers)**
   - **Deliverables:** Complete the deferred item from Round 2 #14 — allow `db.sql(obj, 'col1', 'col2')` and `db.sql(rowsArray, 'col1', 'col2')` inside `db.sql` templates to generate parameterized `("COL1", "COL2") VALUES (?, ?)` and `SET "COL1" = ?, "COL2" = ?` fragments safely.

### C. Known Follow-ups

- **ARRAY parameters in `executeBatch` / `batchStream`** — BLOB batch parameters shipped in 2.13.0; ARRAY-typed columns are still rejected in the batch path.

---

## Round 4: Firebird 6 follow-ups and parity review (December 2026)

A review of what changed in Firebird `master` (Firebird 6, June–December 2026) and in the drivers we compare against: [`pg`](https://github.com/brianc/node-postgres) 8.17–8.23.1, [`mysql2`](https://github.com/sidorares/node-mysql2) 3.19–3.26.5 and [Postgres.js](https://github.com/porsager/postgres) 4.0–4.3. Items marked "confirmed" were reproduced against Firebird 3/5/6-snapshot servers (6.0 snapshot of 2026-12-09).

**Already handled:**
- The Firebird 6 security fixes that tighten server-side packet validation (batch message size, batch BLOB streams before `op_batch_create`, `op_batch_segments` segment lengths, slice buffers) need no driver change. The `6-snapshot` CI cell exercises them on every run.
- `pg`'s client-side query pipelining has a partial counterpart: node-firebird writes each operation immediately and queues the callbacks, so concurrent queries share the socket. What it doesn't do is cut round trips within one query (E1).
- `mysql2` 3.25 now rejects excess bind parameters; node-firebird already rejects both excess and missing ones.
- Two bugs found by the review are fixed in [PR #464](https://github.com/hgourvest/node-firebird/pull/464): a parameter whose conversion throws (e.g. a Node 26 `Temporal` value) crashed the process, and a column named `__proto__` replaced the row's prototype (the Postgres.js 4.0 security fix).

### D. Firebird 6 follow-ups

1. **Server-side named parameters ([firebird#9204](https://github.com/FirebirdSQL/firebird/pull/9315), merged 2026-12-05)**
   - **Firebird 6 behaviour:** DSQL now parses `:name` itself. Values are still bound by position, in order of each name's first appearance. A repeated name is a single parameter, with its type merged across uses (as for `UNION`). Names come back in the input metadata. `:name` and `?` can't be mixed. Support is reported as `fb_feature_named_parameters` (`fb_info_features`).
   - **Confirmed:**
     - `SELECT … WHERE name = :n OR full_name = :n` with `['ann']` already works through the driver unchanged, including `EXECUTE BLOCK (x INTEGER = :p)`.
     - With `namedPlaceholders: true`, the client-side rewrite still turns PSQL variables inside an `EXECUTE BLOCK` body into `?`, so the statement fails ("Invalid command").
     - The two paths disagree when a name is reused with incompatible types: the server rejects it, the rewrite accepts it.
   - **Deliverables:**
     - When the server reports the feature, `namedPlaceholders` sends the SQL unchanged and binds object values by the input metadata names. On Protocol 20, add `isc_info_sql_field` / `isc_info_sql_alias` to the bind section of the describe request.
     - Older servers keep the client-side rewrite.
     - Document the type-merging difference.

2. **Error messages and `GDSCode` for Firebird 5.0.x/6 codes (confirmed)**
   - **Problem:** the bundled message table (`src/firebird.msg.json`, last regenerated July 2026) lacks 74 JRD and 6 DSQL codes, so they render as `Unknow error`. Examples:
     - `isc_dsql_mixed_named_positional_params`
     - `isc_dsql_param_datatype_unknown`
     - `isc_user_savepoint`
     - `isc_old_format`
     - the tablespace errors
     - the date-format pattern errors
   - **Deliverables:**
     - Regenerate the table and `GDSCode` from `src/include/firebird/impl/msg/*.h`.
     - Fix the fallback's spelling (`Unknown error …`) and include the gdscode in it.

3. **Re-prepare on `isc_old_format`**
   - **Problem:** Firebird 6's shared metadata cache raises "Statement format outdated, need to be reprepared" when an object changes under a prepared statement. The server retries internally a few times, but the error can still reach the client.
   - **Deliverable:** the statement cache (`statementCacheSize`) evicts the statement and re-prepares it once.

4. **Unix domain sockets ([firebird#9033](https://github.com/FirebirdSQL/firebird/pull/9034))**
   - **Firebird 6 behaviour:** the server can listen on `RemoteServiceUnixSocket` with the same wire protocol (`unix:///run/firebird/firebird.sock:/db/mydb.fdb`). Event connections use a second socket in the same directory.
   - **Deliverables:** a `socketPath` option and a `unix://` URI form, via `net.connect({ path })`. This is the counterpart of `mysql2`'s `socketPath` and `pg`'s socket-directory `host`.

5. **Services API: backup and restore switches**
   - **Firebird 6 additions:**
     - gbak FAST_PATH (`isc_spb_bkp_fast_path` / `isc_spb_res_fast_path`, `0x040000`);
     - tablespace restore mapping (`isc_spb_res_ts_mapping_file` 24, `isc_spb_res_ts_path` 25, `isc_spb_res_ts_org_paths` `0x080000`);
     - gstat per tablespace (`isc_spb_sts_tablespace` 66, `isc_spb_sts_user_tablespaces` `0x200`).
   - **Older switches also still missing:**
     - skip/include data;
     - encrypted backups (`crypt` / `keyholder` / `keyname`);
     - skip/include schema data.

6. **Transaction options**
   - **Missing today:**
     - `READ COMMITTED READ CONSISTENCY` isolation (`isc_tpb_read_consistency`, Firebird 4+);
     - `SNAPSHOT AT NUMBER` (`isc_tpb_at_snapshot_number`; Firebird 6 fixed it seeing later commits, [#9227](https://github.com/FirebirdSQL/firebird/issues/9227));
     - `isc_tpb_auto_release_temp_blobid`.
   - **Table reservation (`RESERVING`):** still a commented-out TODO in `startTransaction`. With schemas it needs `isc_tpb_lock_table_schema` (Firebird 6).

7. **Schema and savepoint notes**
   - **No DDL under savepoints:** Firebird 6 forbids DDL while a user savepoint is active (`isc_user_savepoint`), so DDL inside `transaction.savepoint()` fails there. Document it.
   - **`dropSchema(name, { cascade })` helper:** add one for `DROP SCHEMA … CASCADE`.

### E. Parity with pg 8.23, mysql2 3.26 and Postgres.js 4.3

1. **Fewer round trips per query** (`pg` 8.23 pipelining, Postgres.js `sql.batch`)
   - **Measured:** an autocommitted SELECT takes **5 round trips**: `op_transaction`, `op_prepare`, `op_execute`, `op_fetch`, then `op_free_statement` + `op_commit` sent together. With a cached statement it takes 4.
   - **Deliverables:**
     - Under lazy send, defer `op_execute` and send it with the first `op_fetch`, as `fbclient` does. That saves one round trip per SELECT.
     - Look at `op_execute2` for singleton results.

2. **Skip the auth-plugin round trip** (`mysql2` 3.19)
   - **Problem:** node-firebird leads with Srp512. A server configured for Srp256 answers with a plugin switch, which costs an extra round trip on every new connection (seen in the debug trace).
   - **Deliverable:** remember the plugin each server accepted, per host, and lead with it next time.

3. **Authentication hardening** (`mysql2` 3.22 disables `mysql_clear_password` by default; Postgres.js 4.2 `require_auth`)
   - **Problem:** `Legacy_Auth` (DES-based) is in the default plugin list.
   - **Deliverables:** make it opt-in, and add an option that limits the plugins the client will accept.

4. **Session reset when a connection returns to the pool** (`mysql2` 3.22 `COM_RESET_CONNECTION`)
   - **Deliverable:** opt-in `ALTER SESSION RESET` (Firebird 4+, `fb_feature_session_reset`) on release. It clears context variables, `ON COMMIT PRESERVE` GTT rows and session settings left behind by the previous borrower.

5. **Per-checkout pool leases** (Postgres.js 4.0 "a released connection stays released")
   - **Confirmed:** the pool hands the same `Database` object to the next borrower. A reference kept after `detach()` can still run queries inside the next borrower's session.
   - **Deliverable:** a lease object per checkout that rejects use after release, as an opt-in first.

6. **Temporal support** (Postgres.js 4.2, `mysql2` 3.23)
   - **Context:** Node 26 ships `Temporal` as a global.
   - **Deliverables:**
     - Accept `Temporal.PlainDate` / `PlainTime` / `PlainDateTime` / `Instant` / `ZonedDateTime` as parameters for the matching Firebird types (`TIME` / `TIMESTAMP WITH TIME ZONE` included).
     - Add an opt-in result mode that returns Temporal values.

7. **Credentials as functions** (`pg` 8.19, Postgres.js 4.0)
   - **Deliverable:** `password` (and `user`) may be a sync or async function, called for each new connection, for rotating credentials.

8. **Pool hooks and limits**
   - **Async `onConnect(db)` init hook** (`pg` 8.20): awaited before the first checkout. If it rejects, the checkout fails and the connection is discarded. Today `connect` is a plain event.
   - **`queueTimeoutMillis`** (Postgres.js `queue_timeout`): limits how long a checkout may wait for a connection.
   - **`allowExitOnIdle`:** unref idle sockets so the process can exit.

9. **`TracingChannel` diagnostics** (`mysql2` 3.20)
   - **Deliverable:** publish queries through `diagnostics_channel.tracingChannel()` (start / end / asyncStart / asyncEnd / error) alongside the current channels, so OpenTelemetry-style auto-instrumentation works without wrapping the driver.

10. **Caller stack traces on promise-API errors** (Postgres.js 4.2)
    - **Problem:** errors from `*Async` methods carry only driver-internal frames (socket handler, `doCallback`).
    - **Deliverable:** attach the caller's async stack.

---

Contributions are welcome. Please check the [open issues](https://github.com/hgourvest/node-firebird/issues) and the [contributing guide](README.md#contributing) for details.
