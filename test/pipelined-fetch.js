'use strict';

/**
 * Live tests for roadmap E1: a SELECT's first op_fetch is sent together with
 * its op_execute (one round trip fewer), and both ways a pipelined query can
 * fail leave the connection and the transaction usable.
 */

const assert = require('assert');
const path = require('path');
const crypto = require('crypto');

const Firebird = require('../lib');
const Config = require('./config');

const options = Config.extends(Config.default, {
    database: path.join(
        process.env.FIREBIRD_DATA || Config.testDir,
        'test-pipelined-fetch-' + Date.now() + '-' + crypto.randomBytes(4).toString('hex') + '.fdb'
    ),
    lowercase_keys: false,
});

function fromCallback(executor) {
    return new Promise((resolve, reject) => {
        executor((err, result) => err ? reject(err) : resolve(result));
    });
}

describe('pipelined first fetch (E1)', function () {
    let db;

    beforeAll(async function () {
        db = await fromCallback(cb => Firebird.attachOrCreate(options, cb));
        await db.queryAsync('CREATE TABLE PF (ID INT NOT NULL PRIMARY KEY)');
        await db.queryAsync('INSERT INTO PF SELECT FIRST 2500 ROW_NUMBER() OVER () FROM RDB$FIELDS A CROSS JOIN RDB$FIELDS B');
    });

    afterAll(async function () {
        if (db) await fromCallback(cb => db.drop(cb));
    });

    /** Record, for each op_fetch, whether its op_execute was still unanswered. */
    function traceFetches(connection) {
        const fetches = [];
        let executePending = false;
        const sendExecute = connection.sendExecute;
        const fetch = connection.fetch;
        connection.sendExecute = function (op, statement, transaction, callback, params) {
            executePending = true;
            const wrapped = function (err, ret) {
                executePending = false;
                return callback(err, ret);
            };
            return sendExecute.call(this, op, statement, transaction, wrapped, params);
        };
        connection.fetch = function (...args) {
            fetches.push({ beforeExecuteResponse: executePending });
            return fetch.apply(this, args);
        };
        return {
            fetches,
            restore() {
                connection.sendExecute = sendExecute;
                connection.fetch = fetch;
            },
        };
    }

    it('sends the first op_fetch before the op_execute response', async function () {
        const trace = traceFetches(db.connection);
        try {
            const rows = await db.queryAsync('SELECT ID FROM PF ORDER BY ID');
            assert.equal(rows.length, 2500);
            assert.equal(rows[0].ID, 1);
            assert.equal(rows[2499].ID, 2500);
            assert.ok(trace.fetches.length > 1, 'needs more than one batch');
            assert.equal(trace.fetches[0].beforeExecuteResponse, true);
            assert.ok(trace.fetches.slice(1).every(f => !f.beforeExecuteResponse));
        } finally {
            trace.restore();
        }
    });

    it('does not prefetch for statements without a cursor', async function () {
        const trace = traceFetches(db.connection);
        try {
            await db.queryAsync('UPDATE PF SET ID = ID WHERE ID = 1');
            assert.deepStrictEqual(trace.fetches, []);
        } finally {
            trace.restore();
        }
    });

    it('reports an execute error once and drops the pipelined fetch', async function () {
        await assert.rejects(
            db.queryAsync('SELECT FIRST ? ID FROM PF', [-1]),
            /Invalid parameter to FETCH or FIRST/);
        const rows = await db.queryAsync('SELECT COUNT(*) AS N FROM PF');
        assert.equal(rows[0].N, 2500);
    });

    it('reports an error in the pipelined fetch', async function () {
        await assert.rejects(db.queryAsync('SELECT 1 / (ID - ID) FROM PF'), /divide by zero/i);
        const rows = await db.queryAsync('SELECT FIRST 1 ID FROM PF ORDER BY ID');
        assert.equal(rows[0].ID, 1);
    });

    it('keeps an explicit transaction usable after either failure', async function () {
        const tx = await db.transactionAsync();
        try {
            await assert.rejects(tx.queryAsync('SELECT FIRST ? ID FROM PF', [-1]));
            await assert.rejects(tx.queryAsync('SELECT 1 / (ID - ID) FROM PF'));
            const rows = await tx.queryAsync('SELECT FIRST 3 ID FROM PF ORDER BY ID');
            assert.deepStrictEqual(rows.map(r => r.ID), [1, 2, 3]);
        } finally {
            await tx.commitAsync();
        }
    });

    it('runs concurrent pipelined queries on one connection in order', async function () {
        const results = await Promise.all([1, 2, 3, 4, 5].map(n =>
            db.queryAsync('SELECT ID FROM PF WHERE ID <= ? ORDER BY ID', [n * 300])));
        results.forEach((rows, i) => assert.equal(rows.length, (i + 1) * 300));
    });
});
