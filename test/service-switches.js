'use strict';

/*
 * gbak / gstat switches of the Services API: the SPB items the service
 * manager sends (decoded from a fake connection), then backup, restore and
 * statistics runs against the configured server, gated on its version.
 */

const assert = require('assert');
const Firebird = require('../lib/index.js');
const ServiceManager = require('../lib/wire/service.js');
const { BlrWriter } = require('../lib/wire/serialize.js');
const Const = require('../lib/wire/const.js');
const Config = require('./config');

// SPB clump layout per service action: tag -> 'string' (2-byte length),
// 'int' (4 bytes), 'byte' (1 byte) or 'flag' (no data).
const LAYOUT = {
    [Const.isc_action_svc_backup]: {
        string: [106, 5, 7, 8, 15, 16, 17, 18, 19, 22, 23],
        int: [6, 21, 108],
        flag: [107],
    },
    [Const.isc_action_svc_restore]: {
        string: [5, 106, 13, 14, 8, 15, 16, 17, 18, 19, 22, 23, 24, 25],
        int: [9, 10, 21, 108],
        byte: [12],
        flag: [107],
    },
    [Const.isc_action_svc_db_stats]: {
        string: [106, 64, 65, 66, 105],
        int: [108],
    },
};

function decode(buffer) {
    const action = buffer[0];
    const layout = LAYOUT[action];
    const kind = tag => ['string', 'int', 'byte', 'flag'].find(k => (layout[k] || []).includes(tag));
    const items = [];
    let pos = 1;
    while (pos < buffer.length) {
        const tag = buffer[pos++];
        switch (kind(tag)) {
            case 'string': {
                const len = buffer.readUInt16LE(pos);
                items.push([tag, buffer.toString('utf8', pos + 2, pos + 2 + len)]);
                pos += 2 + len;
                break;
            }
            case 'int':
                items.push([tag, buffer.readUInt32LE(pos)]);
                pos += 4;
                break;
            case 'byte':
                items.push([tag, buffer[pos++]]);
                break;
            case 'flag':
                items.push([tag, true]);
                break;
            default:
                throw new Error('unexpected SPB tag ' + tag + ' at ' + (pos - 1));
        }
    }
    return { action, items };
}

/** Run one service call against a fake connection and return the decoded SPB. */
function capture(method, options) {
    let sent = null;
    const connection = {
        _blr: new BlrWriter(32),
        options: {},
        svcstart(blr) { sent = Buffer.from(blr.buffer.subarray(0, blr.pos)); },
    };
    new ServiceManager(connection)[method](options, () => {});
    assert.ok(sent, method + ' did not start the service');
    return decode(sent);
}

const values = (items, tag) => items.filter(i => i[0] === tag).map(i => i[1]);
const optionBits = items => values(items, Const.isc_spb_options)[0] || 0;

describe('Services API switches (SPB encoding)', () => {
    it('backup sends the data filters, encryption, statistics and parallel items', () => {
        const { action, items } = capture('backup', {
            database: '/db/a.fdb',
            files: '/db/a.fbk',
            skipdata: 'LOG%',
            includedata: 'T(1|2)',
            skipschemadata: 'AUDIT',
            includeschemadata: 'PUBLIC',
            crypt: 'Arc4',
            keyholder: 'KeyHolder',
            keyname: 'Red',
            stats: 'TDRW',
            parallelworkers: 4,
        });
        assert.strictEqual(action, Const.isc_action_svc_backup);
        assert.deepStrictEqual(values(items, Const.isc_spb_bkp_skip_data), ['LOG%']);
        assert.deepStrictEqual(values(items, Const.isc_spb_bkp_include_data), ['T(1|2)']);
        assert.deepStrictEqual(values(items, Const.isc_spb_bkp_skip_schema_data), ['AUDIT']);
        assert.deepStrictEqual(values(items, Const.isc_spb_bkp_include_schema_data), ['PUBLIC']);
        assert.deepStrictEqual(values(items, Const.isc_spb_bkp_crypt), ['Arc4']);
        assert.deepStrictEqual(values(items, Const.isc_spb_bkp_keyholder), ['KeyHolder']);
        assert.deepStrictEqual(values(items, Const.isc_spb_bkp_keyname), ['Red']);
        assert.deepStrictEqual(values(items, Const.isc_spb_bkp_stat), ['TDRW']);
        assert.deepStrictEqual(values(items, Const.isc_spb_bkp_parallel_workers), [4]);
        assert.strictEqual(optionBits(items), 0, 'no option bits requested');
    });

    it('backup sets the zip, direct I/O, fast-path and garbage-collection bits', () => {
        const { items } = capture('backup', {
            database: '/db/a.fdb', files: '/db/a.fbk',
            zip: true, directio: true, fastpath: true, nogarbagecollect: true,
        });
        assert.strictEqual(optionBits(items),
            Const.isc_spb_bkp_zip | Const.isc_spb_bkp_direct_io |
            Const.isc_spb_bkp_fast_path | Const.isc_spb_bkp_no_garbage_collect);
        assert.strictEqual(Const.isc_spb_bkp_fast_path, 0x040000);
    });

    it('backup still accepts the misspelled nogarbasecollect option', () => {
        const { items } = capture('backup', { database: '/db/a.fdb', files: '/db/a.fbk', nogarbasecollect: true });
        assert.strictEqual(optionBits(items), Const.isc_spb_bkp_no_garbage_collect);
    });

    it('backup sends nothing new when no new switch is given', () => {
        const { items } = capture('backup', { database: '/db/a.fdb', files: '/db/a.fbk' });
        assert.deepStrictEqual(items.map(i => i[0]), [Const.isc_spb_dbname, Const.isc_spb_bkp_file]);
    });

    it('restore sends tablespace mapping items, with each -ts path as two clumps', () => {
        const { action, items } = capture('restore', {
            database: '/db/b.fdb',
            files: '/db/a.fbk',
            tsmappingfile: '/db/ts.map',
            tspaths: { TS1: '/ssd/ts1.dat', TS2: '/hdd/ts2.dat' },
            tsoriginalpaths: true,
            fastpath: true,
            skipdata: 'LOG%',
        });
        assert.strictEqual(action, Const.isc_action_svc_restore);
        assert.deepStrictEqual(values(items, Const.isc_spb_res_ts_mapping_file), ['/db/ts.map']);
        assert.deepStrictEqual(values(items, Const.isc_spb_res_ts_path),
            ['TS1', '/ssd/ts1.dat', 'TS2', '/hdd/ts2.dat']);
        assert.deepStrictEqual(values(items, Const.isc_spb_res_skip_data), ['LOG%']);
        const bits = optionBits(items);
        assert.ok(bits & Const.isc_spb_res_ts_org_paths, 'ts_original_paths bit');
        assert.ok(bits & Const.isc_spb_res_fast_path, 'fast_path bit');
    });

    it('restore metadataonly sets the metadata-only bit, not fix_fss_metadata', () => {
        const { items } = capture('restore', { database: '/db/b.fdb', files: '/db/a.fbk', metadataonly: true });
        // It used to OR in isc_spb_res_fix_fss_metadata (14 = 0x0E), which adds
        // two unrelated bits next to metadata-only (0x04).
        assert.strictEqual(optionBits(items),
            Const.isc_spb_res_metadata_only | Const.isc_spb_res_one_at_a_time | Const.isc_spb_res_create);
    });

    it('restore individualcommit and create can be turned off', () => {
        const defaults = optionBits(capture('restore', { database: '/db/b.fdb', files: '/db/a.fbk' }).items);
        assert.ok(defaults & Const.isc_spb_res_one_at_a_time);
        assert.ok(defaults & Const.isc_spb_res_create);

        const off = optionBits(capture('restore', {
            database: '/db/b.fdb', files: '/db/a.fbk', individualcommit: false, create: false, replace: true,
        }).items);
        assert.strictEqual(off & Const.isc_spb_res_one_at_a_time, 0);
        assert.strictEqual(off & Const.isc_spb_res_create, 0);
        assert.ok(off & Const.isc_spb_res_replace);
    });

    it('getStats sends table, schema and tablespace names as repeated string items', () => {
        const { action, items } = capture('getStats', {
            database: '/db/a.fdb',
            table: ['T1', 'T2'],
            schema: 'PUBLIC',
            tablespace: ['TS1'],
        });
        assert.strictEqual(action, Const.isc_action_svc_db_stats);
        assert.deepStrictEqual(values(items, Const.isc_spb_sts_table_name), ['T1', 'T2']);
        assert.deepStrictEqual(values(items, Const.isc_spb_sts_schema), ['PUBLIC']);
        assert.deepStrictEqual(values(items, Const.isc_spb_sts_tablespace), ['TS1']);
        assert.strictEqual(optionBits(items), 0);
    });

    it('getStats tablespace: true sets the user-tablespaces bit', () => {
        const { items } = capture('getStats', { database: '/db/a.fdb', tablespace: true });
        assert.strictEqual(optionBits(items), Const.isc_spb_sts_user_tablespaces);
        assert.deepStrictEqual(values(items, Const.isc_spb_sts_tablespace), []);
    });
});

// --- live ---------------------------------------------------------------

const DB = Config.default;
const SOURCE = DB.database.replace('.fdb', '-switches.fdb');
const manager = Object.assign({}, DB, { manager: true });

function readAll(s) {
    return new Promise((resolve, reject) => {
        let out = '';
        s.on('data', chunk => { out += chunk.toString() + '\n'; });
        s.on('end', () => resolve(out));
        s.on('error', reject);
    });
}

async function service(method, options) {
    const srv = await Firebird.attachAsync(manager);
    try {
        const out = await new Promise((resolve, reject) =>
            srv[method](options, (err, s) => err ? reject(err) : resolve(readAll(s))));
        return out;
    } finally {
        await srv.detachAsync();
    }
}

async function withDb(database, fn) {
    const db = await Firebird.attachAsync(Object.assign({}, DB, { database }));
    try {
        return await fn(db);
    } finally {
        await db.detachAsync();
    }
}

async function counts(database) {
    return withDb(database, async db => {
        const keep = await db.queryAsync('SELECT COUNT(*) AS n FROM KEEP_ME');
        const skip = await db.queryAsync('SELECT COUNT(*) AS n FROM SKIP_ME');
        return { keep: keep[0].n, skip: skip[0].n };
    });
}

describe('Services API switches (live)', () => {
    let major = 0;

    beforeAll(async () => {
        const db = await Firebird.attachOrCreateAsync(Object.assign({}, DB, { database: SOURCE }));
        try {
            const rows = await db.queryAsync(
                "SELECT rdb$get_context('SYSTEM', 'ENGINE_VERSION') AS v FROM rdb$database");
            major = parseInt(String(rows[0].v), 10);
            await db.queryAsync('CREATE TABLE KEEP_ME (ID INTEGER)');
            await db.queryAsync('CREATE TABLE SKIP_ME (ID INTEGER)');
            await db.queryAsync('INSERT INTO KEEP_ME VALUES (1)');
            await db.queryAsync('INSERT INTO KEEP_ME VALUES (2)');
            await db.queryAsync('INSERT INTO SKIP_ME VALUES (1)');
        } finally {
            await db.detachAsync();
        }
    });

    it('backup skipdata leaves out the matching table\'s rows', async () => {
        const fbk = SOURCE.replace('.fdb', '-skip.fbk');
        const restored = SOURCE.replace('.fdb', '-skip-rest.fdb');
        await service('backup', { database: SOURCE, files: fbk, skipdata: 'SKIP_ME' });
        await service('restore', { database: restored, files: fbk, replace: true });
        assert.deepStrictEqual(await counts(restored), { keep: 2, skip: 0 });
    });

    it('restore metadataonly restores the tables without rows', async () => {
        const fbk = SOURCE.replace('.fdb', '-meta.fbk');
        const restored = SOURCE.replace('.fdb', '-meta-rest.fdb');
        await service('backup', { database: SOURCE, files: fbk });
        await service('restore', { database: restored, files: fbk, replace: true, metadataonly: true });
        assert.deepStrictEqual(await counts(restored), { keep: 0, skip: 0 });
    });

    it('backup stats adds gbak statistics columns (Firebird 4+)', async (ctx) => {
        if (major < 4) return ctx.skip();
        const out = await service('backup', {
            database: SOURCE, files: SOURCE.replace('.fdb', '-stat.fbk'), verbose: true, stats: 'TD',
        });
        assert.match(out, /time\s+delta/i);
    });

    it('backup and restore with fastpath (Firebird 6+)', async (ctx) => {
        if (major < 6) return ctx.skip();
        const fbk = SOURCE.replace('.fdb', '-fast.fbk');
        const restored = SOURCE.replace('.fdb', '-fast-rest.fdb');
        await service('backup', { database: SOURCE, files: fbk, fastpath: true });
        await service('restore', { database: restored, files: fbk, replace: true, fastpath: true });
        assert.deepStrictEqual(await counts(restored), { keep: 2, skip: 1 });
    });

    it('getStats table limits the analysis to the named tables', async () => {
        const out = await service('getStats', { database: SOURCE, pages: true, table: 'SKIP_ME' });
        assert.match(out, /SKIP_ME/);
        assert.doesNotMatch(out, /KEEP_ME/);
    });

    it('restore tspaths moves a tablespace to a new file (Firebird 6+)', async (ctx) => {
        if (major < 6) return ctx.skip();
        const src = SOURCE.replace('.fdb', '-ts.fdb');
        const fbk = src.replace('.fdb', '.fbk');
        const restored = src.replace('.fdb', '-rest.fdb');
        const moved = restored + '.ts1';
        const db = await Firebird.attachOrCreateAsync(Object.assign({}, DB, { database: src }));
        try {
            await db.queryAsync(`CREATE TABLESPACE TS1 FILE '${src}.ts1'`);
            await db.queryAsync('CREATE TABLE IN_TS (ID INTEGER) TABLESPACE TS1');
            await db.queryAsync('INSERT INTO IN_TS VALUES (7)');
        } finally {
            await db.detachAsync();
        }
        const stats = await service('getStats', { database: src, pages: true, tablespace: 'TS1' });
        assert.match(stats, /IN_TS/);
        await service('backup', { database: src, files: fbk });
        await service('restore', { database: restored, files: fbk, replace: true, tspaths: { TS1: moved } });
        await withDb(restored, async db => {
            const file = await db.queryAsync(
                "SELECT TRIM(rdb$file_name) AS f FROM rdb$tablespaces WHERE rdb$tablespace_name = 'TS1'");
            assert.strictEqual(file[0].f, moved);
            const rows = await db.queryAsync('SELECT ID FROM IN_TS');
            assert.deepStrictEqual(rows.map(r => r.id), [7]);
        });
    });

    it('a service attach without a database works', async () => {
        const options = Object.assign({}, manager);
        delete options.database;
        const srv = await Firebird.attachAsync(options);
        try {
            const info = await new Promise((resolve, reject) =>
                srv.getFbserverInfos({ fbversion: true }, {}, (err, r) => err ? reject(err) : resolve(r)));
            assert.ok(info.fbversion);
        } finally {
            await srv.detachAsync();
        }
    });

    it('getStats schema and tablespace (Firebird 6+)', async (ctx) => {
        if (major < 6) return ctx.skip();
        const bySchema = await service('getStats', { database: SOURCE, pages: true, schema: 'PUBLIC' });
        assert.match(bySchema, /KEEP_ME/);
        assert.match(bySchema, /SKIP_ME/);
        await service('getStats', { database: SOURCE, tablespace: true });
    });
});
