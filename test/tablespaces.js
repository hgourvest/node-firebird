'use strict';

const assert = require('assert');
const Database = require('../lib/wire/database');

describe('Tablespaces and Schema Partitioning Support', function () {
    let capturedSql = null;
    let capturedParams = null;

    // A mock connection object to pass to Database constructor
    const mockConnection = {
        accept: {
            protocolVersion: 0x8014 // Protocol 20 (Firebird 6.0)
        },
        _pending: []
    };

    // Instantiate Database
    const db = new Database(mockConnection);

    // Mock execute method to capture inputs
    db.execute = function (sql, params, callback) {
        capturedSql = sql;
        capturedParams = params;
        if (callback) {
            callback(null, 'OK');
        }
        return this;
    };

    beforeEach(function () {
        capturedSql = null;
        capturedParams = null;
    });

    describe('Physical Tablespace Controls', function () {
        it('should generate correct DDL for createTablespace', function () {
            db.createTablespace('FAST_TS', '/ssd/fast_data.ts', function (err, result) {
                assert.strictEqual(err, null);
                assert.strictEqual(result, 'OK');
            });
            assert.strictEqual(capturedSql, "CREATE TABLESPACE FAST_TS FILE '/ssd/fast_data.ts'");
            assert.deepStrictEqual(capturedParams, []);
        });

        it('should generate correct DDL for alterTablespace', function () {
            db.alterTablespace('FAST_TS', '/ssd/new_fast_data.ts', function (err, result) {
                assert.strictEqual(err, null);
                assert.strictEqual(result, 'OK');
            });
            assert.strictEqual(capturedSql, "ALTER TABLESPACE FAST_TS SET FILE TO '/ssd/new_fast_data.ts'");
            assert.deepStrictEqual(capturedParams, []);
        });

        it('should generate correct DDL for dropTablespace', function () {
            db.dropTablespace('FAST_TS', function (err, result) {
                assert.strictEqual(err, null);
                assert.strictEqual(result, 'OK');
            });
            assert.strictEqual(capturedSql, "DROP TABLESPACE FAST_TS");
            assert.deepStrictEqual(capturedParams, []);
        });
    });

    describe('Schema Partitioning Namespaces', function () {
        it('should generate correct DDL for createSchema without tablespace', function () {
            db.createSchema('MYSCHEMA', function (err, result) {
                assert.strictEqual(err, null);
                assert.strictEqual(result, 'OK');
            });
            assert.strictEqual(capturedSql, "CREATE SCHEMA MYSCHEMA");
            assert.deepStrictEqual(capturedParams, []);
        });

        it('should generate correct DDL for createSchema with tablespace mapping', function () {
            db.createSchema('MYSCHEMA', 'FAST_TS', function (err, result) {
                assert.strictEqual(err, null);
                assert.strictEqual(result, 'OK');
            });
            assert.strictEqual(capturedSql, "CREATE SCHEMA MYSCHEMA TABLESPACE FAST_TS");
            assert.deepStrictEqual(capturedParams, []);
        });

        it('should generate correct DDL for dropSchema', function () {
            let called = false;
            db.dropSchema('MYSCHEMA', function (err) {
                assert.strictEqual(err, null);
                called = true;
            });
            assert.ok(called);
            assert.strictEqual(capturedSql, "DROP SCHEMA MYSCHEMA");
            assert.deepStrictEqual(capturedParams, []);
        });

        it('should generate correct DDL for dropSchema with cascade and ifExists', function () {
            db.dropSchema('MYSCHEMA', { cascade: true });
            assert.strictEqual(capturedSql, "DROP SCHEMA MYSCHEMA CASCADE");
            db.dropSchema('MYSCHEMA', { ifExists: true });
            assert.strictEqual(capturedSql, "DROP SCHEMA IF EXISTS MYSCHEMA");
            db.dropSchema('MYSCHEMA', { cascade: true, ifExists: true }, function () {});
            assert.strictEqual(capturedSql, "DROP SCHEMA IF EXISTS MYSCHEMA CASCADE");
        });
    });
});

describe('dropSchema (live, Firebird 6)', function () {
    const path = require('path');
    const crypto = require('crypto');
    const Firebird = require('../lib');
    const Config = require('./config');
    const options = Config.extends(Config.default, {
        database: path.join(process.env.FIREBIRD_DATA || Config.testDir,
            'test-dropschema-' + Date.now() + '-' + crypto.randomBytes(4).toString('hex') + '.fdb'),
        lowercase_keys: false,
    });
    let live;
    let major = 0;
    const dropSchema = (name, opts) => new Promise((resolve, reject) =>
        live.dropSchema(name, opts, err => err ? reject(err) : resolve()));
    const schemas = async () => (await live.queryAsync(
        "SELECT TRIM(RDB$SCHEMA_NAME) AS N FROM RDB$SCHEMAS WHERE RDB$SCHEMA_NAME LIKE 'DS\\_%' ESCAPE '\\' ORDER BY 1"
    )).map(r => r.N);

    beforeAll(async function () {
        live = await Firebird.attachOrCreateAsync(options);
        const [{ V }] = await live.queryAsync("SELECT RDB$GET_CONTEXT('SYSTEM', 'ENGINE_VERSION') AS V FROM RDB$DATABASE");
        major = parseInt(V, 10);
    });

    afterAll(async function () {
        if (live) await live.detachAsync();
    });

    it('refuses a schema with objects unless cascade is given', async function (ctx) {
        if (major < 6) return ctx.skip();
        await live.queryAsync('CREATE SCHEMA DS_ONE');
        await live.queryAsync('CREATE TABLE DS_ONE.T (ID INTEGER)');
        await assert.rejects(dropSchema('DS_ONE'), /has objects/);
        assert.deepStrictEqual(await schemas(), ['DS_ONE']);
        await dropSchema('DS_ONE', { cascade: true });
        assert.deepStrictEqual(await schemas(), []);
    });

    it('ifExists makes dropping a missing schema succeed', async function (ctx) {
        if (major < 6) return ctx.skip();
        await assert.rejects(dropSchema('DS_MISSING'), /not found/);
        await dropSchema('DS_MISSING', { ifExists: true });
    });
});
