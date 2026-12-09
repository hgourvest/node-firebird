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

Round 3 focuses on **wire-protocol throughput**, **reducing GC/allocation pressure in hot paths**, and **modern JavaScript/TypeScript ergonomics**. Completed Round 3 items (#6 benchmark suite, #10 diagnostics channel, #11 `ping()` + watchdog, #12 wire-core strict typing, #13 native driver, #14 WebAssembly engine) are in [ROADMAP_DONE.md](ROADMAP_DONE.md#7-round-3-performance-speed--next-generation-ergonomics-completed-items). The numbering below is kept so links and references stay stable.

Use the benchmark suite (`npm run bench` / `bench:live` / `bench:compare`) to measure each performance item before and after the change.

### A. Speed & Wire-Protocol Performance

1. **Zero-Copy / Incremental Packet Reassembly in Socket `data` Handler**
   - **Bottleneck:** When a large server response (`op_fetch_response` or `op_get_segment`) spans multiple TCP segments, `src/wire/connection.ts` runs `Buffer.concat([self._xdr.buffer, data])` and re-decodes the packet from the beginning on every arriving TCP chunk (O(N²) copying and re-parsing for large result sets).
   - **Deliverables:** Preserve decoded row state across TCP chunk boundaries or accumulate chunk lists and flatten once, eliminating repeated buffer concatenation and redundant row re-decoding.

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

Contributions are welcome. Please check the [open issues](https://github.com/hgourvest/node-firebird/issues) and the [contributing guide](README.md#contributing) for details.
