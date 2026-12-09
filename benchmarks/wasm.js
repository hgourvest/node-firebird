'use strict';

/**
 * Embedded WebAssembly benchmarks: the Firebird engine running in-process
 * via the optional `firebird-wasm` package. No Firebird server is needed.
 *
 * Runs the same workloads as `compare.js` through:
 *   1. `node-firebird ({ wasm: true })` — this library's API over firebird-wasm
 *   2. `firebird-wasm` — the package's own API (`FirebirdBrowser`), as a baseline
 *      for the overhead of the node-firebird adapter
 */

const Firebird = require('../lib');
const { benchAsync, printTable } = require('./harness');
const {
    WORKLOADS,
    SQL,
    BATCH_ROWS_200,
    BLOB_PAYLOAD_64K,
    seedBenchmarkDatabase,
    benchmarkNodeFirebird,
} = require('./compare');

const WASM_DB = 'memory://node-firebird-bench';

/** The same workloads through firebird-wasm's own API. */
async function benchmarkFirebirdWasm(label, mod, image, options) {
    const results = [];
    const db = new mod.FirebirdBrowser('memory://firebird-wasm-bench', {
        loadDataDir: image,
        types: { binary: true },
    });
    const blob = new Uint8Array(BLOB_PAYLOAD_64K);
    try {
        await db.query('SELECT 1 FROM RDB$DATABASE');

        const stmt = await db.prepare(SQL.point);
        try {
            let id = 1;
            const r = await benchAsync(
                WORKLOADS[0].label,
                async () => {
                    id = (id % 1000) + 1;
                    await stmt.query([id]);
                },
                { warmupIterations: 5, iterations: 40 * 5, itemsPerOp: 1, unit: 'queries/s' }
            );
            r.workloadKey = 'point_cached';
            results.push(r);
        } finally {
            if (typeof stmt.close === 'function') await stmt.close();
        }

        let id = 1;
        const rUncached = await benchAsync(
            WORKLOADS[1].label,
            async () => {
                id = (id % 1000) + 1;
                await db.query(SQL.point, [id]);
            },
            { warmupIterations: 5, iterations: 40 * 5, itemsPerOp: 1, unit: 'queries/s' }
        );
        rUncached.workloadKey = 'point_uncached';
        results.push(rUncached);

        const rObj = await benchAsync(
            WORKLOADS[2].label,
            async () => {
                await db.query(SQL.select1000);
            },
            { warmupIterations: 3, iterations: 15 * 5, itemsPerOp: 1000, unit: 'rows/s' }
        );
        rObj.workloadKey = 'select_1000_obj';
        results.push(rObj);

        const rArr = await benchAsync(
            WORKLOADS[3].label,
            async () => {
                await db.query(SQL.select1000, [], { rowMode: 'array' });
            },
            { warmupIterations: 3, iterations: 15 * 5, itemsPerOp: 1000, unit: 'rows/s' }
        );
        rArr.workloadKey = 'select_1000_arr';
        results.push(rArr);

        const rBatch = await benchAsync(
            WORKLOADS[4].label,
            async () => {
                await db.transaction((tx) => tx.execBatch(SQL.insertBatch, BATCH_ROWS_200));
            },
            { warmupIterations: 2, iterations: 10 * 5, itemsPerOp: 200, unit: 'rows/s' }
        );
        rBatch.workloadKey = 'insert_200_batch';
        results.push(rBatch);

        const rBlob = await benchAsync(
            WORKLOADS[5].label,
            async () => {
                await db.query(SQL.updateBlob, [blob]);
            },
            { warmupIterations: 2, iterations: 10 * 5, itemsPerOp: 64 / 1024, unit: 'MB/s' }
        );
        rBlob.workloadKey = 'blob_64k_write';
        results.push(rBlob);
    } finally {
        await db.close();
    }

    if (!options.json) {
        printTable(`Driver: ${label}`, results);
    }
    return results;
}

/**
 * Benchmark the embedded WASM engine. Returns `[{ driver, results }]`, or
 * `[]` when `firebird-wasm` is not installed.
 */
async function runWasmBenchmarks(options = {}) {
    const mod = Firebird.loadWasmDriver();
    if (!mod) {
        if (!options.json) {
            console.log('\n[WASM Benchmarks] Skipped — optional package "firebird-wasm" is not installed (npm install firebird-wasm).');
        }
        return [];
    }

    const coldStart = process.hrtime.bigint();
    const db = await Firebird.attachAsync({ wasm: true, database: WASM_DB });
    const coldMs = Number(process.hrtime.bigint() - coldStart) / 1e6;
    const suites = [];
    try {
        await seedBenchmarkDatabase(db);
        const image = await db.wasmDatabase.dumpDataDir();

        if (!options.json) {
            console.log(`\n[WASM Benchmarks] Engine cold start (load .wasm + create memory:// database): ${coldMs.toFixed(1)} ms`);
        }

        // node-firebird attachments share the engine opened above
        const nfLabel = 'node-firebird (wasm)';
        suites.push({
            driver: nfLabel,
            results: await benchmarkNodeFirebird(nfLabel, { wasm: true, database: WASM_DB }, {
                ...options,
                iterationsScale: 5,
            }),
        });

        const rawLabel = 'firebird-wasm';
        suites.push({ driver: rawLabel, results: await benchmarkFirebirdWasm(rawLabel, mod, image, options) });
    } finally {
        await db.detachAsync();
    }
    return suites;
}

if (require.main === module) {
    runWasmBenchmarks().catch((err) => {
        console.error(err);
        process.exitCode = 1;
    });
}

module.exports = {
    runWasmBenchmarks,
};
