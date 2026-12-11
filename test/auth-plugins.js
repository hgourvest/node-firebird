'use strict';

/**
 * Live tests for roadmap E3: the authPlugins allowlist. The refusal paths
 * (a server asking for a plugin outside the list) are covered offline in
 * test/mock-server.js; a real server only picks from the list it is sent.
 */

const assert = require('assert');
const path = require('path');
const crypto = require('crypto');

const Firebird = require('../lib');
const Config = require('./config');

const options = Config.extends(Config.default, {
    database: path.join(
        process.env.FIREBIRD_DATA || Config.testDir,
        'test-auth-plugins-' + Date.now() + '-' + crypto.randomBytes(4).toString('hex') + '.fdb'
    ),
});

const SRP_ONLY = ['Srp512', 'Srp384', 'Srp256', 'Srp'];

function attach(opts) {
    return new Promise((resolve, reject) =>
        Firebird.attach(opts, (err, db) => err ? reject(err) : resolve(db)));
}

describe('authPlugins allowlist (E3)', function () {
    beforeAll(async function () {
        const db = await new Promise((resolve, reject) =>
            Firebird.attachOrCreate(options, (err, d) => err ? reject(err) : resolve(d)));
        await new Promise(resolve => db.detach(() => resolve()));
    });

    afterAll(async function () {
        const db = await attach(options);
        await new Promise(resolve => db.drop(() => resolve()));
    });

    it('logs in with SRP only and the accepted plugin is one it allowed', async function () {
        const db = await attach(Config.extends(options, { authPlugins: SRP_ONLY }));
        try {
            assert.ok(SRP_ONLY.includes(db.connection.accept.pluginName), db.connection.accept.pluginName);
            const rows = await db.queryAsync('SELECT 1 AS X FROM RDB$DATABASE');
            assert.equal(rows[0].x, 1);
        } finally {
            await new Promise(resolve => db.detach(() => resolve()));
        }
    });

    it('accepts the list as a comma-separated string', async function () {
        const db = await attach(Config.extends(options, { authPlugins: SRP_ONLY.join(',') }));
        assert.ok(SRP_ONLY.includes(db.connection.accept.pluginName));
        await new Promise(resolve => db.detach(() => resolve()));
    });

    it('opens a service manager with SRP only (no password in the SPB)', async function () {
        const svc = await new Promise((resolve, reject) =>
            Firebird.attach(Config.extends(options, { manager: true, authPlugins: SRP_ONLY }),
                (err, s) => err ? reject(err) : resolve(s)));
        try {
            const info = await svc.getFbserverInfosAsync({}, {});
            assert.ok(info);
        } finally {
            await new Promise(resolve => svc.detach(() => resolve()));
        }
    });
});
