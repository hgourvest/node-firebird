'use strict';

/**
 * Live tests for roadmap E2: a new connection leads with the SRP plugin the
 * server accepted last time, saving the plugin-switch round trip.
 */

const assert = require('assert');
const path = require('path');
const crypto = require('crypto');

const Firebird = require('../lib');
const Connection = require('../lib/wire/connection');
const Config = require('./config');

const options = Config.extends(Config.default, {
    database: path.join(
        process.env.FIREBIRD_DATA || Config.testDir,
        'test-auth-plugin-cache-' + Date.now() + '-' + crypto.randomBytes(4).toString('hex') + '.fdb'
    ),
});

function attach(opts) {
    return new Promise((resolve, reject) => {
        Firebird.attach(opts, (err, db) => err ? reject(err) : resolve(db));
    });
}

function detach(db) {
    return new Promise(resolve => db.detach(() => resolve()));
}

/** Attach, return [plugin offered in op_connect, plugin the server accepted]. */
async function handshake(opts) {
    const db = await attach(opts);
    try {
        return [db.connection._offeredAuthPlugin, db.connection.accept.pluginName];
    } finally {
        await detach(db);
    }
}

const SRP_PLUGINS = ['Srp512', 'Srp384', 'Srp256', 'Srp'];

describe('auth plugin cache (E2)', function () {
    let accepted;
    // The plugin a second connection leads with: the accepted one if it is an
    // SRP variant, else the default (Legacy_Auth is never remembered; the CI
    // servers list it first in AuthServer).
    let remembered;

    beforeAll(async function () {
        const db = await new Promise((resolve, reject) =>
            Firebird.attachOrCreate(options, (err, d) => err ? reject(err) : resolve(d)));
        accepted = db.connection.accept.pluginName;
        remembered = SRP_PLUGINS.includes(accepted) ? accepted : 'Srp512';
        await detach(db);
    });

    afterAll(async function () {
        Connection.clearAuthPluginCache();
        const db = await attach(options);
        await new Promise(resolve => db.drop(() => resolve()));
    });

    beforeEach(function () {
        Connection.clearAuthPluginCache();
    });

    it('leads with Srp512 and then with the plugin the server accepted', async function () {
        const [firstOffered, firstAccepted] = await handshake(options);
        assert.equal(firstOffered, 'Srp512');
        assert.equal(firstAccepted, accepted);

        const [secondOffered, secondAccepted] = await handshake(options);
        assert.equal(secondOffered, remembered);
        assert.equal(secondAccepted, accepted);
    });

    it('keeps one entry per user', async function () {
        await handshake(options);
        const [offered] = await handshake(Config.extends(options, { user: 'sysdba' }));
        assert.equal(offered, remembered, 'user names are case-insensitive');
        await assert.rejects(attach(Config.extends(options, { user: 'NO_SUCH_USER_E2' })));
        const [stillOffered] = await handshake(options);
        assert.equal(stillOffered, remembered);
    });

    it('does not remember a failed login', async function () {
        await assert.rejects(attach(Config.extends(options, { password: 'wrong-password' })));
        const [offered] = await handshake(options);
        assert.equal(offered, 'Srp512');
    });

    it('does not remember an explicit pluginName', async function () {
        const [offered] = await handshake(Config.extends(options, { pluginName: accepted }));
        assert.equal(offered, accepted);
        const [next] = await handshake(options);
        assert.equal(next, 'Srp512');
    });
});
