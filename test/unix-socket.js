const Firebird = require('../lib');
const Config = require('./config');

const assert = require('assert');

// Live test against a Firebird 6 server listening on a Unix domain socket
// (RemoteServiceUnixSocket). Set FIREBIRD_SOCKET to the socket path as this
// process sees it, e.g. a bind-mounted container directory:
//
//   docker run -e FIREBIRD_CONF_RemoteServiceUnixSocket=/run/fbsock/firebird.sock \
//              -v /tmp/fbsock:/run/fbsock firebirdsql/firebird:6-snapshot
//   FIREBIRD_SOCKET=/tmp/fbsock/firebird.sock npx vitest run test/unix-socket.js
//
// The event test also needs permission to connect to the event sockets the
// server creates next to the main one (fb_event.<pid>.<n>).
const SOCKET = process.env.FIREBIRD_SOCKET;

describe.skipIf(!SOCKET)('Unix domain socket connections (FIREBIRD_SOCKET)', function () {
    const config = Config.extends(Config.default, {
        socketPath: SOCKET,
        database: Config.default.database.replace(/\.fdb$/, '-unix.fdb'),
    });

    let db;

    beforeAll(async function () {
        db = await Firebird.attachOrCreateAsync(config);
    });

    afterAll(async function () {
        if (db) await db.dropAsync();
    });

    it('runs queries over the socket', async function () {
        const rows = await db.queryAsync(
            "SELECT RDB$GET_CONTEXT('SYSTEM', 'NETWORK_PROTOCOL') AS P FROM RDB$DATABASE");
        assert.strictEqual(rows[0].p || rows[0].P, 'UNIX');
    });

    it('accepts a unix://<socket>:<database> connection string', async function () {
        const other = await Firebird.attachAsync(
            'unix://' + SOCKET + ':' + config.database);
        try {
            const rows = await other.queryAsync('SELECT 1 AS N FROM RDB$DATABASE');
            assert.strictEqual(rows[0].n || rows[0].N, 1);
        } finally {
            await other.detachAsync();
        }
    });

    it('delivers POST_EVENT through the event socket', async function () {
        const evt = await new Promise((resolve, reject) =>
            db.attachEvent((err, e) => (err ? reject(err) : resolve(e))));
        try {
            const received = new Promise((resolve) => evt.on('post_event', (name, count) => resolve([name, count])));
            await new Promise((resolve, reject) =>
                evt.registerEvent(['unix_socket_evt'], (err) => (err ? reject(err) : resolve())));
            await db.queryAsync("EXECUTE BLOCK AS BEGIN POST_EVENT 'unix_socket_evt'; END");
            assert.deepStrictEqual(await received, ['unix_socket_evt', 1]);
        } finally {
            evt.close();
        }
    });
});
