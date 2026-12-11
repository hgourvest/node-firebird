'use strict';

/**
 * Offline wire-protocol tests using an in-process mock Firebird server.
 *
 * These tests do NOT require a real Firebird server.  A minimal TCP server is
 * started on a random loopback port; it speaks enough of the Firebird wire
 * protocol to exercise the Connection class end-to-end:
 *
 *  Client                              Mock Server
 *  ------                              -----------
 *  op_connect ──────────────────────▶
 *             ◀────────────────────── op_accept_data (is_authenticated=1)
 *  op_attach  ──────────────────────▶
 *             ◀────────────────────── op_response  (handle=42)
 *  op_detach  ──────────────────────▶
 *             ◀────────────────────── op_response  (success)
 *             ◀────────────────────── socket.end()
 *
 * SRP auth protocol sequence (FB3/FB4/FB5, wireCrypt disabled):
 *
 *  Client                              Mock Server (SRP)
 *  ------                              -----------------
 *  op_connect (plugin=Srp, A=clientPublicKey)
 *             ──────────────────────▶
 *             ◀────────────────────── op_cond_accept (salt, B=serverPublicKey)
 *  srp.clientProof → M1
 *  op_cont_auth (M1)
 *             ──────────────────────▶
 *             ◀────────────────────── op_cont_auth (M2, server proof) ──┐
 *             ◀────────────────────── op_accept (protocolVersion)       │
 *  [wireCrypt=DISABLE → no op_crypt]                                     │
 *  op_attach  ──────────────────────▶                                   │
 *             ◀────────────────────── op_response  (handle=42)          │
 *  op_detach  ──────────────────────▶                                   │
 *             ◀────────────────────── op_response  (success)            │
 *             ◀────────────────────── socket.end()                      │
 *                                                                        │
 * NOTE: client does not validate M2 content; any bytes are accepted ◀───┘
 *
 * Protocol version support (Firebird compatibility):
 *  FB3 → PROTOCOL_VERSION14  (0x800E = 32782)
 *  FB4 → PROTOCOL_VERSION16  (0x8010 = 32784)
 *  FB5 → PROTOCOL_VERSION17  (0x8011 = 32785) / PROTOCOL_VERSION18 (0x8012 = 32786)
 *
 * Additional tests inject op_event and op_response_piggyback frames between
 * real responses to verify that these unsolicited frames are consumed without
 * corrupting the response queue.
 *
 * XDR round-trip tests exercise XdrWriter / XdrReader encode/decode cycles
 * without any network involvement.
 */

const net    = require('net');
const assert = require('assert');

const Const    = require('../lib/wire/const');
const {XdrWriter, XdrReader, BlrWriter} = require('../lib/wire/serialize');
const srp      = require('../lib/srp');
const Firebird = require('../lib');
const Socket   = require('../lib/wire/socket');
const { GDSCode } = require('../lib/gdscodes');

// ---------------------------------------------------------------------------
// Wire-protocol response builders
// ---------------------------------------------------------------------------

/**
 * Build an op_accept_data frame (opcode 94).
 * is_authenticated=1 means no SRP exchange is needed – the connection
 * proceeds directly to op_attach.
 */
function buildOpAcceptData(pluginName) {
    const w = new XdrWriter(128);
    w.addInt(Const.op_accept_data);
    w.addInt(Const.PROTOCOL_VERSION14);
    w.addInt(Const.ARCHITECTURE_GENERIC);
    w.addInt(Const.ptype_lazy_send);
    w.addInt(0);                                        // auth data array len=0
    w.addString(pluginName || 'Legacy_Auth', 'utf8');   // plugin name
    w.addInt(1);                                        // is_authenticated=1
    w.addString('', 'utf8');                            // keys=""
    return w.getData();
}

/**
 * Build a minimal op_response frame (opcode 9).
 * handle : database / statement handle returned to the client
 */
function buildOpResponse(handle) {
    const w = new XdrWriter(32);
    w.addInt(Const.op_response);
    w.addInt(handle);
    w.addInt(0); w.addInt(0);       // oid (quad: high + low)
    w.addInt(0);                    // data array length = 0
    w.addInt(Const.isc_arg_end);    // status vector terminator
    return w.getData();
}

/**
 * Build an op_response frame (opcode 9) carrying an error status vector:
 * one gdscode followed by its string arguments.
 */
function buildOpResponseError(gdscode, ...args) {
    const w = new XdrWriter(128);
    w.addInt(Const.op_response);
    w.addInt(0);                    // handle
    w.addInt(0); w.addInt(0);       // oid (quad: high + low)
    w.addInt(0);                    // data array length = 0
    w.addInt(Const.isc_arg_gds);
    w.addInt(gdscode);
    for (const arg of args) {
        w.addInt(Const.isc_arg_string);
        w.addString(arg, 'utf8');
    }
    w.addInt(Const.isc_arg_end);    // status vector terminator
    return w.getData();
}

/**
 * Build a stray op_event frame (opcode 52).
 * When this arrives on the main connection the driver must consume it
 * without touching the response queue.
 */
function buildOpEvent(dbHandle, eventRid) {
    const w = new XdrWriter(64);
    w.addInt(Const.op_event);
    w.addInt(dbHandle);
    w.addInt(0);                    // EPB array length = 0
    w.addInt64(0);                  // AST pointer = 0
    w.addInt(eventRid || 1);
    return w.getData();
}

/**
 * Build an op_response_piggyback frame (opcode 72).
 * Firebird 5 sends this as an unsolicited cleanup notification.
 */
function buildOpResponsePiggyback() {
    const w = new XdrWriter(32);
    w.addInt(Const.op_response_piggyback);
    w.addInt(0);                    // handle
    w.addInt(0); w.addInt(0);       // oid
    w.addInt(0);                    // data array length = 0
    w.addInt(Const.isc_arg_end);    // status vector terminator
    return w.getData();
}

// ---------------------------------------------------------------------------
// SRP wire-protocol frame builders
// ---------------------------------------------------------------------------

/**
 * Build an op_cond_accept frame with SRP challenge data (opcode 98).
 *
 * Wire format:
 *   int opcode(98)
 *   int protocolVersion
 *   int architecture
 *   int minType
 *   XDR array: BLR auth-data = [uint16LE saltLen][salt hex bytes]
 *                               [uint16LE keyLen][serverB hex bytes]
 *   XDR string: "Srp"
 *   int: is_authenticated = 0
 *   XDR string: "" (keys)
 *
 * @param {number} protocolVersion  e.g. Const.PROTOCOL_VERSION14/16/17
 * @param {string} salt             Hex-encoded salt string (e.g. 64 hex chars)
 * @param {object} serverB          BigInt server public key B
 */
function buildOpCondAcceptSRP(protocolVersion, salt, serverB) {
    const bHex    = srp.hexPad(serverB.toString(16));
    const saltHex = salt;

    // Build the BLR auth-data buffer: [u16LE saltLen][salt][u16LE keyLen][B]
    const authBlr = new BlrWriter(4 + saltHex.length + 4 + bHex.length);
    authBlr.addWord(saltHex.length);
    authBlr.ensure(saltHex.length);
    authBlr.buffer.write(saltHex, authBlr.pos, 'utf8');
    authBlr.pos += saltHex.length;
    authBlr.addWord(bHex.length);
    authBlr.ensure(bHex.length);
    authBlr.buffer.write(bHex, authBlr.pos, 'utf8');
    authBlr.pos += bHex.length;

    const w = new XdrWriter(256 + authBlr.pos);
    w.addInt(Const.op_cond_accept);
    w.addInt(protocolVersion);
    w.addInt(Const.ARCHITECTURE_GENERIC);
    w.addInt(Const.ptype_lazy_send);
    w.addBlr(authBlr);              // XDR array: BLR auth data
    w.addString('Srp', 'utf8');     // plugin name
    w.addInt(0);                    // is_authenticated = 0
    w.addString('', 'utf8');        // keys = ""
    return w.getData();
}

/**
 * Build the server-side op_cont_auth frame (opcode 92) carrying server proof M2.
 *
 * Wire format:
 *   int opcode(92)
 *   XDR array: M2 auth data bytes (may be empty for mock purposes)
 *   XDR string: plugin name "Srp"
 *   XDR string: plist ""
 *   XDR string: pkey  ""
 *
 * NOTE: The node-firebird client does NOT validate M2 content; it just waits
 * for the subsequent op_accept.  An empty array is therefore sufficient for
 * offline testing.
 *
 * @param {string} [m2Data]  Optional UTF-8 string payload for the M2 field.
 *                           Omit (or pass undefined) for an empty array.
 */
function buildOpContAuthServer(m2Data, pluginName) {
    const w = new XdrWriter(128);
    w.addInt(Const.op_cont_auth);
    if (m2Data) {
        // Write M2 as a length-prefixed XDR array (UTF-8 encoded)
        const m2Buf = Buffer.from(m2Data, 'utf8');
        const authBlr = new BlrWriter(m2Buf.length + 4);
        authBlr.ensure(m2Buf.length);
        m2Buf.copy(authBlr.buffer, authBlr.pos);
        authBlr.pos += m2Buf.length;
        w.addBlr(authBlr);
    } else {
        w.addInt(0);                // empty M2 array (length = 0)
    }
    w.addString(pluginName || 'Srp', 'utf8'); // plugin name
    w.addString('', 'utf8');        // plist
    w.addString('', 'utf8');        // pkey
    return w.getData();
}

/**
 * Build an op_cond_accept frame (opcode 98) with no auth data, naming a plugin
 * the client must start (e.g. Legacy_Auth when it is first in AuthServer).
 */
function buildOpCondAcceptEmpty(protocolVersion, pluginName) {
    const w = new XdrWriter(128);
    w.addInt(Const.op_cond_accept);
    w.addInt(protocolVersion);
    w.addInt(Const.ARCHITECTURE_GENERIC);
    w.addInt(Const.ptype_lazy_send);
    w.addInt(0);                    // auth data array len=0
    w.addString(pluginName, 'utf8');
    w.addInt(0);                    // is_authenticated = 0
    w.addString('', 'utf8');        // keys = ""
    return w.getData();
}

/**
 * Build a server op_cont_auth frame (opcode 92) carrying an SRP challenge
 * (salt + B), sent after the client started the plugin with its key A.
 */
function buildOpContAuthSrpChallenge(salt, serverB, pluginName) {
    const bHex = srp.hexPad(serverB.toString(16));
    const authBlr = new BlrWriter(4 + salt.length + 4 + bHex.length);
    authBlr.addWord(salt.length);
    authBlr.ensure(salt.length);
    authBlr.buffer.write(salt, authBlr.pos, 'utf8');
    authBlr.pos += salt.length;
    authBlr.addWord(bHex.length);
    authBlr.ensure(bHex.length);
    authBlr.buffer.write(bHex, authBlr.pos, 'utf8');
    authBlr.pos += bHex.length;

    const w = new XdrWriter(256 + authBlr.pos);
    w.addInt(Const.op_cont_auth);
    w.addBlr(authBlr);
    w.addString(pluginName, 'utf8');
    w.addString('', 'utf8');        // plist
    w.addString('', 'utf8');        // pkey
    return w.getData();
}

/**
 * Build an op_accept frame (opcode 3) – sent after SRP mutual auth completes.
 *
 * Wire format:
 *   int opcode(3)
 *   int protocolVersion
 *   int architecture
 *   int minType
 */
function buildOpAccept(protocolVersion) {
    const w = new XdrWriter(16);
    w.addInt(Const.op_accept);
    w.addInt(protocolVersion || Const.PROTOCOL_VERSION14);
    w.addInt(Const.ARCHITECTURE_GENERIC);
    w.addInt(Const.ptype_lazy_send);
    return w.getData();
}

// ---------------------------------------------------------------------------
// Wire-protocol parsers (used by mock server to inspect client messages)
// ---------------------------------------------------------------------------

/**
 * Parse an op_connect message to extract the auth plugin name and the client's
 * SRP public key A (CNCT_specific_data BLR tag).
 *
 * op_connect XDR layout:
 *   int op_connect (1)
 *   int op_attach  (19)
 *   int CONNECT_VERSION3
 *   int ARCHITECTURE_GENERIC
 *   XDR string: database path
 *   int: protocol count
 *   XDR array: BLR data  ← parsed here
 *   [protocol entries: 5 ints each]
 *
 * BLR tag format:
 *   CNCT_login(9), CNCT_plugin_name(8), CNCT_plugin_list(10):
 *     byte tag, byte len, <len bytes>
 *   CNCT_specific_data(7)  – may be multi-chunk:
 *     byte tag, byte totalLen, byte step, <totalLen-1 bytes of chunk data>
 *   CNCT_client_crypt(11), CNCT_user(1), CNCT_host(4), CNCT_user_verification(6):
 *     byte tag, byte len, <len bytes>
 *
 * @param {Buffer} buf  Raw TCP bytes starting at the op_connect opcode.
 * @returns {{ pluginName, specificData, login }} or null on parse error.
 */
function parseOpConnect(buf) {
    try {
        const r = new XdrReader(buf);
        r.readInt();            // op_connect
        r.readInt();            // op_attach
        r.readInt();            // CONNECT_VERSION3
        r.readInt();            // ARCHITECTURE_GENERIC
        r.readString('utf8');   // database path
        r.readInt();            // protocol count
        const blrData = r.readArray();
        if (!blrData) return { pluginName: '', specificData: '', login: '' };

        const result = { pluginName: '', pluginList: '', specificData: '', login: '' };
        const specificParts = {};
        let pos = 0;

        while (pos < blrData.length) {
            const tag = blrData[pos++];
            if (pos >= blrData.length) break;

            switch (tag) {
                case Const.CNCT_plugin_name: {          // 8
                    if (pos >= blrData.length) break;
                    const len = blrData[pos++];
                    if (pos + len > blrData.length) break;
                    result.pluginName = blrData.slice(pos, pos + len).toString('utf8');
                    pos += len;
                    break;
                }
                case Const.CNCT_login: {                // 9
                    if (pos >= blrData.length) break;
                    const len = blrData[pos++];
                    if (pos + len > blrData.length) break;
                    result.login = blrData.slice(pos, pos + len).toString('utf8');
                    pos += len;
                    break;
                }
                case Const.CNCT_plugin_list: {          // 10
                    if (pos >= blrData.length) break;
                    const len = blrData[pos++];
                    if (pos + len > blrData.length) break;
                    result.pluginList = blrData.slice(pos, pos + len).toString('utf8');
                    pos += len;
                    break;
                }
                case Const.CNCT_specific_data: {        // 7 – multiblock
                    if (pos >= blrData.length) break;
                    const totalLen = blrData[pos++];    // includes step byte
                    if (totalLen < 1) break;            // must include at least the step byte
                    const chunkLen = totalLen - 1;
                    if (pos >= blrData.length) break;   // need at least the step byte
                    const step     = blrData[pos++];
                    if (pos + chunkLen > blrData.length) break; // bounds check
                    specificParts[step] = blrData.slice(pos, pos + chunkLen).toString('utf8');
                    pos += chunkLen;
                    break;
                }
                case Const.CNCT_client_crypt:           // 11
                case Const.CNCT_user:                   // 1
                case Const.CNCT_host:                   // 4
                case Const.CNCT_user_verification: {    // 6
                    if (pos >= blrData.length) break;
                    const len = blrData[pos++];
                    if (pos + len > blrData.length) break; // bounds check
                    pos += len;
                    break;
                }
                default:
                    // Unknown tag – stop scanning BLR
                    pos = blrData.length;
                    break;
            }
        }

        // Reassemble CNCT_specific_data chunks in order
        const steps = Object.keys(specificParts).sort((a, b) => Number(a) - Number(b));
        result.specificData = steps.map(s => specificParts[s]).join('');
        return result;
    } catch (e) {
        return null;
    }
}

/**
 * Parse an op_cont_auth message to extract the client's M1 proof and plugin name.
 *
 * op_cont_auth XDR layout:
 *   int op_cont_auth (92)
 *   XDR array: M1 proof bytes (UTF-8 encoded hex string, e.g. "3f9a...")
 *   XDR string: plugin name
 *   XDR string: plugin list
 *   int: keys (0)
 *
 * The M1 proof is sent by the client as a hex-character string encoded as
 * UTF-8 bytes (so each byte is an ASCII hex character 0-9/a-f).  Reading it
 * with `toString('utf8')` therefore produces the hex string directly.
 *
 * @param {Buffer} buf  Raw TCP bytes starting at the op_cont_auth opcode.
 * @returns {{ m1Hex, pluginName }} or null on parse error.
 */
function parseOpContAuth(buf) {
    try {
        const r = new XdrReader(buf);
        r.readInt();                                    // op_cont_auth
        const authDataBuf = r.readArray();              // M1 proof as UTF-8 hex characters
        const pluginName  = r.readString('utf8');
        // The authDataBuf contains UTF-8 bytes of the hex string (e.g. "3f9a...")
        const m1Hex = authDataBuf ? authDataBuf.toString('utf8') : '';
        return { m1Hex, pluginName };
    } catch (e) {
        return null;
    }
}

// ---------------------------------------------------------------------------
// Mock server helpers
// ---------------------------------------------------------------------------

/**
 * Start a TCP server on a random loopback port.
 * onClient(socket) is called for each accepted connection.
 * Returns { server, port }.
 */
function startMockServer(onClient) {
    return new Promise((resolve, reject) => {
        const server = net.createServer(onClient);
        server.on('error', reject);
        server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
    });
}

/** Like startMockServer, on a Unix domain socket at `socketPath`. */
function startMockUnixServer(socketPath, onClient) {
    return new Promise((resolve, reject) => {
        const server = net.createServer(onClient);
        server.on('error', reject);
        server.listen(socketPath, () => resolve({ server }));
    });
}

function stopMockServer(server) {
    return new Promise(resolve => server.close(resolve));
}

/**
 * Simple request dispatcher for the mock server.
 * Buffers incoming bytes and dispatches on the first 4-byte opcode.
 * handler(socket, opcode) is called whenever a new opcode is detected.
 */
function makeDispatcher(socket, handler) {
    let buf = Buffer.alloc(0);
    socket.on('data', chunk => {
        buf = Buffer.concat([buf, chunk]);
        while (buf.length >= 4) {
            const opcode = buf.readInt32BE(0);
            // We don't parse the full message length; assume each TCP write
            // from the client corresponds to exactly one logical message
            // (true on loopback for all frames we care about).
            buf = Buffer.alloc(0);
            handler(socket, opcode);
        }
    });
}

/**
 * Full-buffer dispatcher: passes the entire accumulated buffer to the handler
 * so the handler can parse variable-length message fields (e.g. SRP auth data).
 *
 * handler(socket, opcode, fullBuf) must return the number of bytes consumed,
 * or 0 to wait for more data.  On loopback each client write is one logical
 * message, so handlers may safely return buf.length to consume everything.
 */
function makeFullDispatcher(socket, handler) {
    let buf = Buffer.alloc(0);
    socket.on('data', chunk => {
        buf = Buffer.concat([buf, chunk]);
        while (buf.length >= 4) {
            const opcode   = buf.readInt32BE(0);
            const consumed = handler(socket, opcode, buf);
            if (consumed <= 0) break;   // need more data
            buf = buf.slice(consumed);
        }
    });
}

// ---------------------------------------------------------------------------
// Helper: attach via mock server, run test fn, then detach
// ---------------------------------------------------------------------------

async function withMockAttach(port, fn) {
    const db = await new Promise((resolve, reject) => {
        Firebird.attach({
            host:     '127.0.0.1',
            port,
            database: '/mock/test.fdb',
            user:     'SYSDBA',
            password: 'masterkey',
        }, (err, d) => (err ? reject(err) : resolve(d)));
    });

    try {
        await fn(db);
    } finally {
        await new Promise((resolve, reject) => db.detach(e => (e ? reject(e) : resolve())));
    }
}

/**
 * Attach via mock server using SRP plugin with wire-crypt disabled.
 * Wire-crypt must be disabled because the mock server does not implement
 * the Arc4 stream cipher – it responds in plaintext throughout.
 */
async function withMockSrpAttach(port) {
    return new Promise((resolve, reject) => {
        Firebird.attach({
            host:      '127.0.0.1',
            port,
            database:  '/mock/test.fdb',
            user:      'SYSDBA',
            password:  'masterkey',
            pluginName: Const.AUTH_PLUGIN_SRP,
            wireCrypt:  Const.WIRE_CRYPT_DISABLE,
        }, (err, d) => (err ? reject(err) : resolve(d)));
    });
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('Firebird Wire Protocol – offline mock-server tests', function () {

    // -----------------------------------------------------------------------
    // 1. Full attach / detach cycle (happy path)
    // -----------------------------------------------------------------------

    it('should complete a full attach/detach cycle via mock server', async function () {
        const { server, port } = await startMockServer(socket => {
            makeDispatcher(socket, (s, opcode) => {
                if (opcode === Const.op_connect) {
                    s.write(buildOpAcceptData('Legacy_Auth'));
                } else if (opcode === Const.op_attach || opcode === Const.op_create) {
                    s.write(buildOpResponse(42));
                } else if (opcode === Const.op_detach) {
                    s.write(buildOpResponse(0));
                    s.end();
                }
            });
        });

        try {
            await withMockAttach(port, async db => {
                assert.ok(db, 'db object should be returned');
            });
        } finally {
            await stopMockServer(server);
        }
    });

    // -----------------------------------------------------------------------
    // 2. op_event on main connection must not corrupt the response queue
    // -----------------------------------------------------------------------

    it('should ignore a stray op_event on the main connection without blocking', async function () {
        const { server, port } = await startMockServer(socket => {
            let attached = false;
            makeDispatcher(socket, (s, opcode) => {
                if (opcode === Const.op_connect) {
                    s.write(buildOpAcceptData('Legacy_Auth'));
                } else if ((opcode === Const.op_attach || opcode === Const.op_create) && !attached) {
                    attached = true;
                    // Inject a stray op_event BEFORE the real op_response.
                    // The driver must consume it and still deliver the op_response.
                    const combined = Buffer.concat([
                        buildOpEvent(42, 7),
                        buildOpResponse(42),
                    ]);
                    s.write(combined);
                } else if (opcode === Const.op_detach) {
                    s.write(buildOpResponse(0));
                    s.end();
                }
            });
        });

        try {
            await withMockAttach(port, async db => {
                assert.ok(db, 'db should attach successfully after stray op_event');
            });
        } finally {
            await stopMockServer(server);
        }
    });

    // -----------------------------------------------------------------------
    // 3. op_response_piggyback on main connection must not corrupt the queue
    // -----------------------------------------------------------------------

    it('should ignore op_response_piggyback on the main connection without blocking', async function () {
        const { server, port } = await startMockServer(socket => {
            let attached = false;
            makeDispatcher(socket, (s, opcode) => {
                if (opcode === Const.op_connect) {
                    s.write(buildOpAcceptData('Legacy_Auth'));
                } else if ((opcode === Const.op_attach || opcode === Const.op_create) && !attached) {
                    attached = true;
                    // Inject op_response_piggyback BEFORE the real op_response.
                    const combined = Buffer.concat([
                        buildOpResponsePiggyback(),
                        buildOpResponse(42),
                    ]);
                    s.write(combined);
                } else if (opcode === Const.op_detach) {
                    s.write(buildOpResponse(0));
                    s.end();
                }
            });
        });

        try {
            await withMockAttach(port, async db => {
                assert.ok(db, 'db should attach successfully after op_response_piggyback');
            });
        } finally {
            await stopMockServer(server);
        }
    });

    // -----------------------------------------------------------------------
    // 4. Multiple sequential attach/detach cycles (queue alignment)
    // -----------------------------------------------------------------------

    it('should handle multiple sequential attach/detach cycles with correct queue alignment', async function () {
        let connectionCount = 0;

        const { server, port } = await startMockServer(socket => {
            connectionCount++;
            makeDispatcher(socket, (s, opcode) => {
                if (opcode === Const.op_connect) {
                    s.write(buildOpAcceptData('Legacy_Auth'));
                } else if (opcode === Const.op_attach || opcode === Const.op_create) {
                    s.write(buildOpResponse(connectionCount * 10));
                } else if (opcode === Const.op_detach) {
                    s.write(buildOpResponse(0));
                    s.end();
                }
            });
        });

        try {
            for (let i = 0; i < 3; i++) {
                await withMockAttach(port, async db => {
                    assert.ok(db, `cycle ${i}: db should be valid`);
                });
            }
        } finally {
            await stopMockServer(server);
        }
    });


    // -----------------------------------------------------------------------
    // 5. An exception thrown by a result callback is user code, not an
    //    incomplete packet
    // -----------------------------------------------------------------------

    it('should surface a RangeError thrown by a result callback and keep decoding', async function () {
        let serverSocket;
        const { server, port } = await startMockServer(socket => {
            serverSocket = socket;
            let answered = false;
            makeDispatcher(socket, (s, opcode) => {
                if (opcode === Const.op_connect) {
                    s.write(buildOpAcceptData('Legacy_Auth'));
                } else if (opcode === Const.op_attach || opcode === Const.op_create) {
                    s.write(buildOpResponse(42));
                } else if (opcode === Const.op_transaction && !answered) {
                    // answer both queued requests in a single write, so they
                    // are decoded from the same 'data' event
                    answered = true;
                    s.write(Buffer.concat([buildOpResponse(7), buildOpResponse(8)]));
                } else if (opcode === Const.op_detach) {
                    s.write(buildOpResponse(0));
                    s.end();
                }
            });
        });

        // the error is rethrown asynchronously as an uncaught exception;
        // take over the handlers so the test runner does not see it
        const saved = process.listeners('uncaughtException');
        try {
            const db = await new Promise((resolve, reject) => {
                Firebird.attach({
                    host: '127.0.0.1',
                    port,
                    database: '/mock/test.fdb',
                    user: 'SYSDBA',
                    password: 'masterkey',
                }, (err, d) => (err ? reject(err) : resolve(d)));
            });

            process.removeAllListeners('uncaughtException');
            let thrown;
            let second;
            try {
                await new Promise((resolve, reject) => {
                    const timer = setTimeout(() => reject(new Error('timed out')), 2000);
                    const check = () => {
                        if (thrown && second) {
                            clearTimeout(timer);
                            resolve();
                        }
                    };
                    process.once('uncaughtException', err => {
                        thrown = err;
                        check();
                    });
                    db.transaction(() => {
                        new Date(NaN).toISOString(); // RangeError: Invalid time value
                    });
                    db.transaction((err, tr) => {
                        if (err) {
                            clearTimeout(timer);
                            reject(err);
                            return;
                        }
                        second = tr;
                        check();
                    });
                });
            } finally {
                process.removeAllListeners('uncaughtException');
                for (const l of saved) {
                    process.on('uncaughtException', l);
                }
            }

            assert.ok(thrown instanceof RangeError, 'the callback RangeError should propagate');
            assert.strictEqual(thrown.message, 'Invalid time value');
            // the response after it in the same buffer was still delivered
            assert.ok(second, 'second transaction should be delivered');

            await new Promise((resolve, reject) => db.detach(e => (e ? reject(e) : resolve()), true));
        } finally {
            // server.close() waits for open connections, e.g. after a failure
            if (serverSocket) {
                serverSocket.destroy();
            }
            await stopMockServer(server);
        }
    });

    // -----------------------------------------------------------------------
    // 6. A refused attach/create closes the client socket and does not
    //    reconnect (#448)
    // -----------------------------------------------------------------------

    const refusals = [
        { name: 'attach() when op_attach is refused', entry: 'attach', refuse: [Const.op_attach] },
        { name: 'attach() when op_connect is refused', entry: 'attach', refuse: [Const.op_connect] },
        { name: 'attach() with manager: true when op_service_attach is refused', entry: 'attach', extraOptions: { manager: true }, refuse: [Const.op_service_attach] },
        { name: 'create() when op_create is refused', entry: 'create', refuse: [Const.op_create] },
        { name: 'attachOrCreate() when op_attach and op_create are refused', entry: 'attachOrCreate', refuse: [Const.op_attach, Const.op_create] },
    ];

    for (const { name, entry, extraOptions, refuse } of refusals) {
        it(`should close the socket after a refused ${name}`, async function () {
            const serverSockets = [];
            const { server, port } = await startMockServer(socket => {
                serverSockets.push(socket);
                makeDispatcher(socket, (s, opcode) => {
                    if (refuse.includes(opcode)) {
                        s.write(buildOpResponseError(GDSCode.IO_ERROR, 'CreateFile (open)', '/mock/missing.fdb'));
                    } else if (opcode === Const.op_connect) {
                        s.write(buildOpAcceptData('Legacy_Auth'));
                    }
                });
            });

            try {
                const err = await new Promise(resolve => {
                    Firebird[entry]({
                        host:     '127.0.0.1',
                        port,
                        database: '/mock/missing.fdb',
                        user:     'SYSDBA',
                        password: 'masterkey',
                        retryConnectionInterval: 50,
                        ...extraOptions,
                    }, e => resolve(e));
                });
                assert.ok(err, 'the refusal should reach the callback');
                assert.strictEqual(err.gdscode, GDSCode.IO_ERROR);

                // The server keeps its end open after a refusal, so only the
                // client closing its socket ends this connection.
                const closed = serverSockets[0].closed || await new Promise(resolve => {
                    const timer = setTimeout(() => resolve(false), 1000);
                    serverSockets[0].once('close', () => { clearTimeout(timer); resolve(true); });
                });
                assert.ok(closed, 'the client should close its socket after the refusal');

                // Well past retryConnectionInterval: no automatic reconnect
                await new Promise(resolve => setTimeout(resolve, 200));
                assert.strictEqual(serverSockets.length, 1, 'the client should not reconnect after the refusal');
            } finally {
                // server.close() waits for open connections, e.g. after a failure
                serverSockets.forEach(s => s.destroy());
                await stopMockServer(server);
            }
        });
    }

    it('should close the socket when op_connect is rejected with op_reject or an auth plugin mismatch', async function () {
        const cases = [
            {
                extraOptions: {},
                reply: () => {
                    const w = new XdrWriter(8);
                    w.addInt(Const.op_reject);
                    return w.getData();
                },
                expectedMessage: /rejected/i,
            },
            {
                extraOptions: { pluginName: 'Legacy_Auth' },
                reply: () => buildOpCondAcceptSRP(Const.PROTOCOL_VERSION14, SRP_TEST_SALT, 12345n),
                expectedMessage: /Server don't accept plugin/,
            },
        ];

        for (const { extraOptions, reply, expectedMessage } of cases) {
            const serverSockets = [];
            const { server, port } = await startMockServer(socket => {
                serverSockets.push(socket);
                makeDispatcher(socket, (s, opcode) => {
                    if (opcode === Const.op_connect) {
                        s.write(reply());
                    }
                });
            });

            try {
                const err = await new Promise(resolve => {
                    Firebird.attach({
                        host: '127.0.0.1',
                        port,
                        database: '/mock/missing.fdb',
                        user: 'SYSDBA',
                        password: 'masterkey',
                        retryConnectionInterval: 50,
                        ...extraOptions,
                    }, e => resolve(e));
                });
                assert.ok(err, 'the rejection should reach the callback');
                assert.match(err.message, expectedMessage);

                const closed = serverSockets[0].closed || await new Promise(resolve => {
                    const timer = setTimeout(() => resolve(false), 1000);
                    serverSockets[0].once('close', () => { clearTimeout(timer); resolve(true); });
                });
                assert.ok(closed, 'the client should close its socket after op_connect rejection');

                await new Promise(resolve => setTimeout(resolve, 200));
                assert.strictEqual(serverSockets.length, 1, 'the client should not reconnect after op_connect rejection');
            } finally {
                serverSockets.forEach(s => s.destroy());
                await stopMockServer(server);
            }
        }
    });

    for (const { entry, dropOn } of [
        { entry: 'attach', dropOn: Const.op_attach },
        { entry: 'create', dropOn: Const.op_create },
        { entry: 'attachOrCreate', dropOn: Const.op_attach },
    ]) {
        it(`should not auto-reconnect when the server drops the socket mid-${entry}()`, async function () {
            const serverSockets = [];
            const { server, port } = await startMockServer(socket => {
                serverSockets.push(socket);
                makeDispatcher(socket, (s, opcode) => {
                    if (opcode === Const.op_connect) {
                        s.write(buildOpAcceptData('Legacy_Auth'));
                    } else if (opcode === dropOn) {
                        s.destroy();
                    }
                });
            });

            try {
                let calls = 0;
                const err = await new Promise(resolve => {
                    Firebird[entry]({
                        host: '127.0.0.1',
                        port,
                        database: '/mock/missing.fdb',
                        user: 'SYSDBA',
                        password: 'masterkey',
                        retryConnectionInterval: 50,
                    }, e => {
                        calls++;
                        resolve(e);
                    });
                });
                assert.ok(err, 'the connection drop should reach the callback');
                assert.notStrictEqual(err.message, 'Connection is closed.', 'should report the lost-connection error rather than masking it');

                await new Promise(resolve => setTimeout(resolve, 200));
                assert.strictEqual(calls, 1, 'callback should be invoked once');
                assert.strictEqual(serverSockets.length, 1, 'failed initial attach/create must not start background auto-reconnect');
            } finally {
                serverSockets.forEach(s => s.destroy());
                await stopMockServer(server);
            }
        });
    }

});

// ---------------------------------------------------------------------------
// SRP Authentication – full offline protocol tests (FB3 / FB4 / FB5)
// ---------------------------------------------------------------------------

/**
 * Fixed test credentials and salt for deterministic SRP mock tests.
 * Using a fixed private key b on the server side ensures reproducible B values.
 */
const SRP_TEST_USER     = 'SYSDBA';
const SRP_TEST_PASSWORD = 'masterkey';
// 64-hex-char salt (32 bytes), same as test/srp.js TEST_SALT_1
const SRP_TEST_SALT     = 'a8ae6e6ee929abea3afcfc5258c8ccd6f85273e0d4626d26c7279f3250f77c8e';

describe('Firebird SRP Authentication – offline protocol tests', function () {

    /**
     * Run a complete SRP auth cycle against a mock server using the given
     * Firebird protocol version.
     *
     * Protocol versions:
     *   PROTOCOL_VERSION14 (0x800E) → Firebird 3 baseline
     *   PROTOCOL_VERSION16 (0x8010) → Firebird 4
     *   PROTOCOL_VERSION17 (0x8011) → Firebird 5
     *   PROTOCOL_VERSION18 (0x8012) → Firebird 5.0
     */
    async function runSrpAuthCycle(protocolVersion) {
        // Pre-generate server keys once (deterministic: salt is fixed)
        const serverKeys = srp.serverSeed(SRP_TEST_USER, SRP_TEST_PASSWORD, SRP_TEST_SALT);

        // Build the op_cond_accept SRP challenge frame
        const challengeFrame = buildOpCondAcceptSRP(protocolVersion, SRP_TEST_SALT, serverKeys.public);

        let opConnectInfo   = null;  // parsed op_connect data
        let opContAuthInfo  = null;  // parsed op_cont_auth data
        const timings       = {};    // phase → ms timestamps (for FIREBIRD_DEBUG)

        const { server, port } = await startMockServer(socket => {
            let state = 'init';

            makeFullDispatcher(socket, (s, opcode, buf) => {
                const now = Date.now();

                if (opcode === Const.op_connect) {
                    // Parse client public key A from op_connect BLR
                    opConnectInfo = parseOpConnect(buf);
                    state = 'challenge_sent';
                    timings.opConnectRecv = now;

                    if (process.env.FIREBIRD_DEBUG) {
                        const aSnip = opConnectInfo && opConnectInfo.specificData.slice(0, 16);
                        console.log('[mock-debug] op_connect: plugin=%s A[0:16]=%s',
                            opConnectInfo && opConnectInfo.pluginName, aSnip);
                    }

                    s.write(challengeFrame);
                    timings.challengeSent = Date.now();
                    return buf.length;

                } else if (opcode === Const.op_cont_auth && state === 'challenge_sent') {
                    // Parse M1 proof from op_cont_auth
                    opContAuthInfo = parseOpContAuth(buf);
                    state = 'auth_complete';
                    timings.m1Recv = now;

                    if (process.env.FIREBIRD_DEBUG) {
                        const m1Snip = opContAuthInfo && opContAuthInfo.m1Hex.slice(0, 16);
                        console.log('[mock-debug] op_cont_auth: plugin=%s M1[0:16]=%s',
                            opContAuthInfo && opContAuthInfo.pluginName, m1Snip);
                    }

                    // Send server proof M2 (empty) + op_accept in a single write
                    const reply = Buffer.concat([
                        buildOpContAuthServer(),
                        buildOpAccept(protocolVersion),
                    ]);
                    s.write(reply);
                    timings.acceptSent = Date.now();
                    return buf.length;

                } else if (opcode === Const.op_attach || opcode === Const.op_create) {
                    timings.opAttachRecv = now;
                    s.write(buildOpResponse(42));
                    return buf.length;

                } else if (opcode === Const.op_detach) {
                    timings.opDetachRecv = now;
                    s.write(buildOpResponse(0));
                    s.end();
                    return buf.length;

                } else {
                    // Unknown opcode – consume whole buffer
                    return buf.length;
                }
            });
        });

        try {
            const t0 = Date.now();
            const db = await withMockSrpAttach(port);

            if (process.env.FIREBIRD_DEBUG) {
                console.log('[mock-debug] SRP proto=0x%x attach in %dms timings=%j',
                    protocolVersion, Date.now() - t0, timings);
            }

            assert.ok(db, 'db should be returned after SRP auth');
            assert.ok(opConnectInfo, 'op_connect should have been parsed');
            assert.strictEqual(opConnectInfo.pluginName, 'Srp', 'plugin name should be Srp');
            assert.ok(opConnectInfo.specificData.length > 0, 'client public key A should be non-empty');
            assert.ok(opContAuthInfo, 'op_cont_auth should have been parsed');
            assert.strictEqual(opContAuthInfo.pluginName, 'Srp', 'M1 plugin name should be Srp');
            assert.ok(opContAuthInfo.m1Hex.length > 0, 'client M1 proof should be non-empty');

            await new Promise((resolve, reject) =>
                db.detach(e => (e ? reject(e) : resolve())));
        } finally {
            await stopMockServer(server);
        }
    }

    it('should complete full SRP auth exchange – protocol 14 (FB3 baseline)', async function () {
        await runSrpAuthCycle(Const.PROTOCOL_VERSION14);
    });

    it('should complete full SRP auth exchange – protocol 16 (FB4)', async function () {
        await runSrpAuthCycle(Const.PROTOCOL_VERSION16);
    });

    it('should complete full SRP auth exchange – protocol 17 (FB5)', async function () {
        await runSrpAuthCycle(Const.PROTOCOL_VERSION17);
    });

    it('should complete full SRP auth exchange – protocol 18 (FB5)', async function () {
        await runSrpAuthCycle(Const.PROTOCOL_VERSION18);
    });

    /**
     * Firebird 4/5 chained-auth: after the client sends SRP M1, the server
     * sends op_cont_auth with Legacy_Auth (not Srp), then the client responds
     * with Legacy_Auth credentials, then the server sends op_accept.
     */
    it('should handle SRP + Legacy_Auth chained-auth (Firebird 4/5 behaviour) – protocol 16', async function () {
        const protocolVersion = Const.PROTOCOL_VERSION16;
        const serverKeys = srp.serverSeed(SRP_TEST_USER, SRP_TEST_PASSWORD, SRP_TEST_SALT);
        const challengeFrame = buildOpCondAcceptSRP(protocolVersion, SRP_TEST_SALT, serverKeys.public);

        let legacyAuthReceived = false;

        const { server, port } = await startMockServer(socket => {
            let state = 'init';
            makeFullDispatcher(socket, (s, opcode, buf) => {
                if (opcode === Const.op_connect) {
                    state = 'challenge_sent';
                    s.write(challengeFrame);
                    return buf.length;

                } else if (opcode === Const.op_cont_auth && state === 'challenge_sent') {
                    // Client sends SRP M1 – server responds with Legacy_Auth continuation
                    state = 'legacy_auth_sent';
                    s.write(buildOpContAuthServer(null, 'Legacy_Auth'));
                    return buf.length;

                } else if (opcode === Const.op_cont_auth && state === 'legacy_auth_sent') {
                    // Client sends Legacy_Auth credentials – server responds with op_accept
                    legacyAuthReceived = true;
                    state = 'auth_complete';
                    s.write(buildOpAccept(protocolVersion));
                    return buf.length;

                } else if (opcode === Const.op_attach || opcode === Const.op_create) {
                    s.write(buildOpResponse(42));
                    return buf.length;

                } else if (opcode === Const.op_detach) {
                    s.write(buildOpResponse(0));
                    s.end();
                    return buf.length;
                }
                return buf.length;
            });
        });

        try {
            const db = await withMockSrpAttach(port);
            assert.ok(db, 'db should be returned after chained SRP+Legacy_Auth auth');
            assert.ok(legacyAuthReceived, 'client should have sent Legacy_Auth credentials after SRP M1');
            await new Promise((resolve, reject) =>
                db.detach(e => (e ? reject(e) : resolve())));
        } finally {
            await stopMockServer(server);
        }
    });

    /**
     * Firebird strips leading zeros from the hex salt, so it is not always 64
     * chars. The auth data is [u16 saltLen][salt][u16 keyLen][B] with no
     * padding; B used to be read at a 4-byte aligned offset, which corrupted
     * it whenever saltLen % 4 !== 0 and made SRP logins fail intermittently.
     */
    for (const saltLen of [61, 62, 63]) {
        it(`should read server key B after a ${saltLen}-char salt`, async function () {
            const salt = SRP_TEST_SALT.slice(64 - saltLen);
            const serverKeys = srp.serverSeed(SRP_TEST_USER, SRP_TEST_PASSWORD, salt);
            const challengeFrame = buildOpCondAcceptSRP(Const.PROTOCOL_VERSION16, salt, serverKeys.public);

            const { server, port } = await startMockServer(socket => {
                makeFullDispatcher(socket, (s, opcode, buf) => {
                    if (opcode === Const.op_connect) {
                        s.write(challengeFrame);
                    } else if (opcode === Const.op_cont_auth) {
                        s.write(Buffer.concat([
                            buildOpContAuthServer(),
                            buildOpAccept(Const.PROTOCOL_VERSION16),
                        ]));
                    } else if (opcode === Const.op_attach || opcode === Const.op_create) {
                        s.write(buildOpResponse(42));
                    } else if (opcode === Const.op_detach) {
                        s.write(buildOpResponse(0));
                        s.end();
                    }
                    return buf.length;
                });
            });

            try {
                const db = await withMockSrpAttach(port);
                assert.strictEqual(db.connection.serverKeys.salt, salt);
                assert.strictEqual(db.connection.serverKeys.public, serverKeys.public);
                await new Promise((resolve, reject) =>
                    db.detach(e => (e ? reject(e) : resolve())));
            } finally {
                await stopMockServer(server);
            }
        });
    }

    /**
     * Server configured with `AuthServer = Legacy_Auth, Srp256, Srp` and an
     * SRP-only account (#438): the server starts with Legacy_Auth, rejects it,
     * then sends an EMPTY op_cont_auth naming Srp256, asking the client to
     * start that plugin. The client must answer with its public key A, then
     * complete the SRP exchange from the salt + B that follows.
     */
    it('should follow a Legacy_Auth -> Srp256 AuthServer chain (#438) - protocol 16', async function () {
        const protocolVersion = Const.PROTOCOL_VERSION16;
        const serverKeys = srp.serverSeed(SRP_TEST_USER, SRP_TEST_PASSWORD, SRP_TEST_SALT, undefined, 'sha256');
        const steps = [];
        let clientA = null;
        let m1 = null;

        const { server, port } = await startMockServer(socket => {
            let state = 'init';
            makeFullDispatcher(socket, (s, opcode, buf) => {
                if (opcode === Const.op_connect) {
                    state = 'legacy_offered';
                    s.write(buildOpCondAcceptEmpty(protocolVersion, 'Legacy_Auth'));
                    return buf.length;

                } else if (opcode === Const.op_cont_auth && state === 'legacy_offered') {
                    // Legacy_Auth credentials rejected - move to Srp256 with no data
                    steps.push(parseOpContAuth(buf).pluginName);
                    state = 'srp_offered';
                    s.write(buildOpContAuthServer(null, 'Srp256'));
                    return buf.length;

                } else if (opcode === Const.op_cont_auth && state === 'srp_offered') {
                    const parsed = parseOpContAuth(buf);
                    steps.push(parsed.pluginName);
                    clientA = parsed.m1Hex;
                    state = 'challenge_sent';
                    s.write(buildOpContAuthSrpChallenge(SRP_TEST_SALT, serverKeys.public, 'Srp256'));
                    return buf.length;

                } else if (opcode === Const.op_cont_auth && state === 'challenge_sent') {
                    const parsed = parseOpContAuth(buf);
                    steps.push(parsed.pluginName);
                    m1 = parsed.m1Hex;
                    state = 'auth_complete';
                    s.write(Buffer.concat([
                        buildOpContAuthServer(null, 'Srp256'),
                        buildOpAccept(protocolVersion),
                    ]));
                    return buf.length;

                } else if (opcode === Const.op_attach || opcode === Const.op_create) {
                    s.write(buildOpResponse(42));
                    return buf.length;

                } else if (opcode === Const.op_detach) {
                    s.write(buildOpResponse(0));
                    s.end();
                    return buf.length;
                }
                return buf.length;
            });
        });

        try {
            const db = await new Promise((resolve, reject) => {
                Firebird.attach({
                    host:      '127.0.0.1',
                    port,
                    database:  '/mock/test.fdb',
                    user:      SRP_TEST_USER,
                    password:  SRP_TEST_PASSWORD,
                    wireCrypt: Const.WIRE_CRYPT_DISABLE,
                }, (err, d) => (err ? reject(err) : resolve(d)));
            });
            assert.ok(db, 'db should be returned after Legacy_Auth -> Srp256 chain');
            assert.deepStrictEqual(steps, ['Legacy_Auth', 'Srp256', 'Srp256']);
            assert.ok(/^[0-9a-f]+$/i.test(clientA), 'client should send its public key A for Srp256');
            assert.ok(m1 && m1.length > 0, 'client should send M1 proof for Srp256');
            await new Promise((resolve, reject) =>
                db.detach(e => (e ? reject(e) : resolve())));
        } finally {
            await stopMockServer(server);
        }
    });

    it('should reject a truncated SRP op_cont_auth challenge without throwing', async function () {
        const { server, port } = await startMockServer(socket => {
            let state = 'init';
            makeFullDispatcher(socket, (s, opcode, buf) => {
                if (opcode === Const.op_connect) {
                    state = 'legacy_offered';
                    s.write(buildOpCondAcceptEmpty(Const.PROTOCOL_VERSION16, 'Legacy_Auth'));
                } else if (opcode === Const.op_cont_auth && state === 'legacy_offered') {
                    state = 'bad_sent';
                    s.write(buildOpContAuthServer('x', 'Srp256')); // 1-byte buffer
                    s.end(); // let stopMockServer() close once the client gave up
                }
                return buf.length;
            });
        });

        try {
            await assert.rejects(new Promise((resolve, reject) => {
                Firebird.attach({
                    host: '127.0.0.1', port,
                    database: '/mock/test.fdb',
                    user: SRP_TEST_USER, password: SRP_TEST_PASSWORD,
                    wireCrypt: Const.WIRE_CRYPT_DISABLE,
                }, (err, d) => (err ? reject(err) : resolve(d)));
            }), /Invalid buffer size for Srp256 login/);
        } finally {
            await stopMockServer(server);
        }
    });

    it('should parse op_connect BLR and extract Srp plugin name and client key A', async function () {
        // Use a loopback server solely to capture the raw op_connect bytes
        let capturedBuf = null;

        const { server, port } = await startMockServer(socket => {
            let sawConnect = false;
            makeFullDispatcher(socket, (s, opcode, buf) => {
                if (opcode === Const.op_connect && !sawConnect) {
                    sawConnect = true;
                    capturedBuf = Buffer.from(buf); // snapshot before clearing
                    // Respond with Legacy_Auth accept_data so attach() can complete
                    s.write(buildOpAcceptData('Legacy_Auth'));
                    return buf.length;
                } else if (opcode === Const.op_attach || opcode === Const.op_create) {
                    s.write(buildOpResponse(42));
                    return buf.length;
                } else if (opcode === Const.op_detach) {
                    s.write(buildOpResponse(0));
                    s.end();
                    return buf.length;
                }
                return buf.length;
            });
        });

        try {
            const db = await new Promise((resolve, reject) => {
                Firebird.attach({
                    host: '127.0.0.1', port,
                    database: '/mock/test.fdb',
                    user: 'SYSDBA', password: 'masterkey',
                    pluginName: Const.AUTH_PLUGIN_SRP,
                    wireCrypt: Const.WIRE_CRYPT_DISABLE,
                }, (err, d) => (err ? reject(err) : resolve(d)));
            });

            assert.ok(capturedBuf, 'op_connect should have been captured');

            const parsed = parseOpConnect(capturedBuf);
            assert.ok(parsed, 'BLR parser should succeed');
            assert.strictEqual(parsed.pluginName, 'Srp', 'plugin name extracted from BLR');
            assert.strictEqual(parsed.login, 'SYSDBA', 'login extracted from BLR');
            assert.ok(parsed.specificData.length > 0, 'client public key A should be present in BLR');
            // A is a 1024-bit hex number → 1–256 hex chars
            assert.ok(parsed.specificData.length <= 256, 'client public key A is at most 256 hex chars');
            assert.ok(/^[0-9a-f]+$/i.test(parsed.specificData), 'client public key A is valid hex');

            await new Promise((resolve, reject) => db.detach(e => (e ? reject(e) : resolve())));
        } finally {
            await stopMockServer(server);
        }
    });

    it('should extract M1 proof from op_cont_auth via parseOpContAuth', async function () {
        let capturedM1  = null;
        let capturedPlugin = null;

        const serverKeys      = srp.serverSeed(SRP_TEST_USER, SRP_TEST_PASSWORD, SRP_TEST_SALT);
        const challengeFrame  = buildOpCondAcceptSRP(Const.PROTOCOL_VERSION14, SRP_TEST_SALT, serverKeys.public);

        const { server, port } = await startMockServer(socket => {
            let state = 'init';
            makeFullDispatcher(socket, (s, opcode, buf) => {
                if (opcode === Const.op_connect) {
                    state = 'challenge_sent';
                    s.write(challengeFrame);
                    return buf.length;
                } else if (opcode === Const.op_cont_auth && state === 'challenge_sent') {
                    const parsed = parseOpContAuth(buf);
                    capturedM1     = parsed && parsed.m1Hex;
                    capturedPlugin = parsed && parsed.pluginName;
                    // Send M2 + op_accept so the client can proceed
                    s.write(Buffer.concat([
                        buildOpContAuthServer(),
                        buildOpAccept(Const.PROTOCOL_VERSION14),
                    ]));
                    state = 'auth_done';
                    return buf.length;
                } else if (opcode === Const.op_attach || opcode === Const.op_create) {
                    s.write(buildOpResponse(42));
                    return buf.length;
                } else if (opcode === Const.op_detach) {
                    s.write(buildOpResponse(0));
                    s.end();
                    return buf.length;
                }
                return buf.length;
            });
        });

        try {
            const db = await withMockSrpAttach(port);
            await new Promise((resolve, reject) => db.detach(e => (e ? reject(e) : resolve())));

            assert.ok(capturedM1, 'M1 proof should have been captured');
            assert.ok(capturedM1.length > 0, 'M1 proof should be non-empty hex string');
            assert.ok(/^[0-9a-f]+$/i.test(capturedM1), 'M1 should be valid hex');
            assert.strictEqual(capturedPlugin, 'Srp', 'plugin should be Srp');
        } finally {
            await stopMockServer(server);
        }
    });

});

// ---------------------------------------------------------------------------
// XDR encode/decode round-trip tests (fully offline, no network)
// ---------------------------------------------------------------------------

describe('XDR encode/decode round trips', function () {

    it('should round-trip a 32-bit integer', function () {
        const w = new XdrWriter(8);
        w.addInt(0xDEADBEEF | 0); // signed 32-bit
        const r = new XdrReader(w.getData());
        assert.strictEqual(r.readInt(), 0xDEADBEEF | 0);
    });

    it('should round-trip zero (0)', function () {
        const w = new XdrWriter(8);
        w.addInt(0);
        const r = new XdrReader(w.getData());
        assert.strictEqual(r.readInt(), 0);
    });

    it('should round-trip a UTF-8 string', function () {
        const w = new XdrWriter(64);
        w.addString('Hello Firebird!', 'utf8');
        const r = new XdrReader(w.getData());
        assert.strictEqual(r.readString('utf8'), 'Hello Firebird!');
    });

    it('should round-trip an empty string', function () {
        const w = new XdrWriter(16);
        w.addString('', 'utf8');
        const r = new XdrReader(w.getData());
        assert.strictEqual(r.readString('utf8'), '');
    });

    it('should round-trip a byte array (addInt + readArray)', function () {
        const payload = Buffer.from([0x01, 0x02, 0x03, 0x04, 0x05]);
        const w = new XdrWriter(32);
        w.addInt(payload.length);
        w.addBuffer(payload);
        // XDR arrays are 4-byte aligned
        const padLen = (4 - (payload.length % 4)) % 4;
        if (padLen > 0) w.addBuffer(Buffer.alloc(padLen)); // XDR alignment padding (0-3 bytes)

        const r = new XdrReader(w.getData());
        const len = r.readInt();
        assert.strictEqual(len, payload.length);
        const read = r.buffer.slice(r.pos, r.pos + len);
        assert.ok(read.equals(payload));
    });

    it('should round-trip a 64-bit integer via addInt64 / readInt64', function () {
        const w = new XdrWriter(16);
        w.addInt64(0x1234567890); // 78187493520
        const r = new XdrReader(w.getData());
        const v = r.readInt64();
        // Long value – compare via toString
        assert.strictEqual(v.toString(), '78187493520');
    });

    it('should encode op_response and decode protocolVersion / handle', function () {
        // Build a mock op_response and verify we can read the handle
        const frame = buildOpResponse(99);
        const r = new XdrReader(frame);
        assert.strictEqual(r.readInt(), Const.op_response); // opcode
        assert.strictEqual(r.readInt(), 99);                // handle
    });

    it('should encode op_event and read all 4 fields', function () {
        const frame = buildOpEvent(7, 13);
        const r = new XdrReader(frame);
        assert.strictEqual(r.readInt(), Const.op_event);    // opcode
        assert.strictEqual(r.readInt(), 7);                 // db handle
        r.readArray();                                      // EPB (empty)
        r.readInt64();                                      // AST pointer
        assert.strictEqual(r.readInt(), 13);                // event RID
    });

    it('should encode op_response_piggyback and read handle', function () {
        const frame = buildOpResponsePiggyback();
        const r = new XdrReader(frame);
        assert.strictEqual(r.readInt(), Const.op_response_piggyback); // opcode
        assert.strictEqual(r.readInt(), 0);                           // handle
    });

    it('should encode op_accept_data and read protocolVersion + pluginName + is_authenticated', function () {
        const frame = buildOpAcceptData('Legacy_Auth');
        const r = new XdrReader(frame);
        assert.strictEqual(r.readInt(), Const.op_accept_data);
        assert.strictEqual(r.readInt(), Const.PROTOCOL_VERSION14);
        assert.strictEqual(r.readInt(), Const.ARCHITECTURE_GENERIC);
        assert.strictEqual(r.readInt(), Const.ptype_lazy_send);
        r.readArray();                                      // auth data (empty)
        assert.strictEqual(r.readString('utf8'), 'Legacy_Auth');
        assert.strictEqual(r.readInt(), 1);                 // is_authenticated
        assert.strictEqual(r.readString('utf8'), '');       // keys
    });

    it('should align strings to 4-byte boundaries', function () {
        // 'ABC' is 3 bytes → padded to 4
        const w = new XdrWriter(32);
        w.addString('ABC', 'utf8');
        // Expected: [0,0,0,3, 65,66,67,0]  (4-byte aligned)
        const buf = w.getData();
        assert.strictEqual(buf.readInt32BE(0), 3);  // length prefix
        assert.strictEqual(buf[4], 0x41);            // 'A'
        assert.strictEqual(buf[5], 0x42);            // 'B'
        assert.strictEqual(buf[6], 0x43);            // 'C'
        assert.strictEqual(buf[7], 0x00);            // padding
        assert.strictEqual(buf.length, 8);
    });

    it('should correctly represent PROTOCOL_VERSION14 constant', function () {
        assert.strictEqual(Const.PROTOCOL_VERSION14, (0x8000 | 14));
        assert.strictEqual(Const.PROTOCOL_VERSION14 & Const.FB_PROTOCOL_MASK, 14);
        assert.ok(Const.PROTOCOL_VERSION14 & Const.FB_PROTOCOL_FLAG);
    });

    it('should define op_event, op_response_piggyback opcodes', function () {
        assert.strictEqual(Const.op_event,             52);
        assert.strictEqual(Const.op_response_piggyback, 72);
        assert.strictEqual(Const.op_accept_data,        94);
        assert.strictEqual(Const.op_cond_accept,        98);
    });

    // -----------------------------------------------------------------------
    // New round-trip tests for SRP wire frames
    // -----------------------------------------------------------------------

    it('should encode op_cond_accept (SRP) with correct opcode and is_authenticated=0', function () {
        const serverKeys = srp.serverSeed(SRP_TEST_USER, SRP_TEST_PASSWORD, SRP_TEST_SALT);
        const frame = buildOpCondAcceptSRP(Const.PROTOCOL_VERSION14, SRP_TEST_SALT, serverKeys.public);
        const r = new XdrReader(frame);
        assert.strictEqual(r.readInt(), Const.op_cond_accept);   // opcode = 98
        assert.strictEqual(r.readInt(), Const.PROTOCOL_VERSION14); // protocol
        assert.strictEqual(r.readInt(), Const.ARCHITECTURE_GENERIC);
        assert.strictEqual(r.readInt(), Const.ptype_lazy_send);
        const authData = r.readArray();                           // BLR auth data
        assert.ok(authData && authData.length > 0, 'auth data should be non-empty');
        // Verify BLR format: [uint16LE saltLen][salt][uint16LE keyLen][B]
        const saltLen = authData.readUInt16LE(0);
        assert.strictEqual(saltLen, SRP_TEST_SALT.length, 'salt length in BLR');
        const saltExtracted = authData.slice(2, 2 + saltLen).toString('utf8');
        assert.strictEqual(saltExtracted, SRP_TEST_SALT, 'salt value in BLR');
        const keyOffset = 2 + saltLen;
        const keyLen = authData.readUInt16LE(keyOffset);
        assert.ok(keyLen > 0, 'server B key length should be positive');
        assert.strictEqual(r.readString('utf8'), 'Srp', 'plugin name');
        assert.strictEqual(r.readInt(), 0, 'is_authenticated = 0');
        assert.strictEqual(r.readString('utf8'), '', 'keys = empty');
    });

    it('should encode op_cont_auth (server) with correct opcode and empty M2', function () {
        const frame = buildOpContAuthServer();
        const r = new XdrReader(frame);
        assert.strictEqual(r.readInt(), Const.op_cont_auth);     // opcode = 92
        const m2 = r.readArray();                                 // M2 array (empty)
        assert.ok(!m2, 'empty M2 array should be falsy');
        assert.strictEqual(r.readString('utf8'), 'Srp');          // plugin name
    });

    it('should encode op_accept (post-SRP) with correct opcode and protocol version', function () {
        const frame = buildOpAccept(Const.PROTOCOL_VERSION16);
        const r = new XdrReader(frame);
        assert.strictEqual(r.readInt(), Const.op_accept);          // opcode = 3
        assert.strictEqual(r.readInt(), Const.PROTOCOL_VERSION16); // protocol
        assert.strictEqual(r.readInt(), Const.ARCHITECTURE_GENERIC);
        assert.strictEqual(r.readInt(), Const.ptype_lazy_send);
    });

    it('should define SRP protocol version constants', function () {
        assert.strictEqual(Const.PROTOCOL_VERSION14 & Const.FB_PROTOCOL_MASK, 14);
        assert.strictEqual(Const.PROTOCOL_VERSION16 & Const.FB_PROTOCOL_MASK, 16);
        assert.strictEqual(Const.PROTOCOL_VERSION17 & Const.FB_PROTOCOL_MASK, 17);
        assert.strictEqual(Const.PROTOCOL_VERSION18 & Const.FB_PROTOCOL_MASK, 18);
    });
});

// ---------------------------------------------------------------------------
// Regression test: Socket deferred-write accumulation (Issue #411 / PR #412)
// ---------------------------------------------------------------------------
//
// Bug: Socket.write(data, defer=true) overwrote this.buffer instead of
// appending to it.  When two deferred packets were written back-to-back
// (op_close_blob then op_free_statement) the first was silently discarded,
// leaving the request/response queue one entry short.  Every subsequent
// operation was then matched to the wrong callback, causing the connection to
// hang forever after any SELECT that returned a non-null BLOB column.
//
// Fix: accumulate deferred packets with Buffer.concat so that a non-deferred
// flush sends ALL of them together.
//
// These tests call Socket.write() directly on a bare prototype instance
// (bypassing the constructor's net.createConnection) so that they run fully
// offline and deterministically.

describe('Socket – deferred write accumulation (regression #411)', function () {

    /**
     * Build a minimal Socket instance without opening a real TCP connection.
     * Writes to the underlying socket are captured in `written[]`.
     */
    function makeBareSocket() {
        const written = [];
        const fakeUnderlying = {
            setNoDelay: () => {},
            on: () => {},
            write: (data) => written.push(Buffer.from(data)),
        };

        const instance = Object.create(Socket.prototype);
        instance._socket        = fakeUnderlying;
        instance.buffer         = null;
        instance.compress       = false;
        instance.encrypt        = false;
        instance.compressor     = null;
        instance.decompressor   = null;
        instance.compressorBuffer   = [];
        instance.decompressorBuffer = [];
        instance.encryptCipher  = null;
        instance.decryptCipher  = null;

        return { instance, written };
    }

    it('should accumulate multiple consecutive deferred writes and flush all at once', function () {
        const { instance, written } = makeBareSocket();

        // Simulate op_close_blob (deferred) followed by op_free_statement
        // (deferred) – exactly the sequence that triggered the bug.
        const pkt1 = Buffer.from('OP_CLOSE_BLOB');
        const pkt2 = Buffer.from('OP_FREE_STMT');
        const pkt3 = Buffer.from('OP_ALLOC_STMT');

        instance.write(pkt1, true);   // defer – stored in socket.buffer
        instance.write(pkt2, true);   // defer – must ACCUMULATE, not overwrite
        instance.write(pkt3, false);  // flush – send accumulated buffer + pkt3

        assert.strictEqual(written.length, 1,
            'all accumulated packets should be sent in a single write on flush');

        const expected = Buffer.concat([pkt1, pkt2, pkt3]);
        assert.ok(
            written[0].equals(expected),
            'Expected ' + expected.toString() + ' but got ' + written[0].toString() +
            ' — pkt1 was dropped (deferred writes overwriting instead of accumulating)'
        );
    });

    it('should clear the deferred buffer after a flush (no double-send)', function () {
        const { instance, written } = makeBareSocket();

        const pkt1 = Buffer.from('DEFERRED_A');
        const pkt2 = Buffer.from('FLUSH_B');
        const pkt3 = Buffer.from('DIRECT_C');

        // First flush: accumulated pkt1 + pkt2
        instance.write(pkt1, true);
        instance.write(pkt2, false);

        // Second standalone write: only pkt3 — pkt1 must NOT be re-sent.
        instance.write(pkt3, false);

        assert.strictEqual(written.length, 2,
            'should produce exactly two socket writes: one flush and one direct');

        const expected1 = Buffer.concat([pkt1, pkt2]);
        const expected2 = pkt3;

        assert.ok(written[0].equals(expected1),
            'first write should be ' + expected1.toString());
        assert.ok(written[1].equals(expected2),
            'second write should be ' + expected2.toString() +
            ' (pkt1 must not be re-sent after flush)');
    });

    it('should handle a single deferred write followed by a flush', function () {
        const { instance, written } = makeBareSocket();

        const pkt1 = Buffer.from('ONLY_DEFERRED');
        const pkt2 = Buffer.from('FLUSH_DATA');

        instance.write(pkt1, true);
        instance.write(pkt2, false);

        assert.strictEqual(written.length, 1);
        const expected = Buffer.concat([pkt1, pkt2]);
        assert.ok(written[0].equals(expected));
    });

    it('should send a non-deferred write immediately when no buffer is pending', function () {
        const { instance, written } = makeBareSocket();

        const pkt = Buffer.from('IMMEDIATE');
        instance.write(pkt, false);

        assert.strictEqual(written.length, 1);
        assert.ok(written[0].equals(pkt));
    });

});

// ---------------------------------------------------------------------------
// Packet reassembly (roadmap A1): responses split across many TCP chunks
// ---------------------------------------------------------------------------

describe('Packet reassembly – responses split across TCP chunks (A1)', function () {

    const Xsql = require('../lib/wire/xsqlvar');

    function column(Ctor, props) {
        return Object.assign(new Ctor(), { subType: 0, scale: 0, nullable: true }, props);
    }

    // ID INTEGER, NAME VARCHAR(64), NOTE BLOB SUB_TYPE TEXT
    function makeStatement(cnx) {
        return {
            handle: 1,
            connection: cnx,
            options: { asObject: true },
            output: [
                column(Xsql.SQLVarInt, { type: Const.SQL_LONG, length: 4, alias: 'ID', field: 'ID' }),
                column(Xsql.SQLVarString, { type: Const.SQL_VARYING, length: 64, alias: 'NAME', field: 'NAME' }),
                column(Xsql.SQLVarBlob, { type: Const.SQL_BLOB, subType: Const.isc_blob_text, length: 8, alias: 'NOTE', field: 'NOTE' }),
            ],
        };
    }

    // op_fetch_response stream (protocol 13+): a header [op, status, count]
    // before every row and a final [op, 100, 0]; every 7th NAME is NULL
    function buildFetchResponse(count) {
        const w = new XdrWriter(1024);
        for (let i = 1; i <= count; i++) {
            w.addInt(Const.op_fetch_response);
            w.addInt(0);
            w.addInt(1);
            const nameIsNull = i % 7 === 0;
            w.addInt(nameIsNull ? 0x02000000 : 0); // null bitmap byte + 3 padding bytes
            w.addInt(i);
            if (!nameIsNull) {
                w.addString('name-' + i, 'utf8');
            }
            w.addQuad({ high: 0, low: i });
        }
        w.addInt(Const.op_fetch_response);
        w.addInt(100);
        w.addInt(0);
        return w.getData();
    }

    function buildSegmentResponse(payload) {
        const w = new XdrWriter(payload.length + 64);
        w.addInt(Const.op_response);
        w.addInt(0);
        w.addInt(0); w.addInt(0);
        w.addInt(payload.length);
        w.addBuffer(payload);
        w.addAlignment(payload.length);
        w.addInt(Const.isc_arg_end);
        return w.getData();
    }

    function emitChunked(cnx, buffer, size) {
        for (let i = 0; i < buffer.length; i += size) {
            cnx._socket.emit('data', buffer.subarray(i, i + size));
        }
    }

    let server;
    let port;
    let db;

    beforeEach(async function () {
        // the mock server only answers the attach handshake: the responses
        // under test are injected straight into the client socket
        ({ server, port } = await startMockServer(socket => {
            makeDispatcher(socket, (s, opcode) => {
                if (opcode === Const.op_connect) {
                    s.write(buildOpAcceptData('Legacy_Auth'));
                } else if (opcode === Const.op_attach) {
                    s.write(buildOpResponse(42));
                }
            });
        }));
        db = await new Promise((resolve, reject) => {
            Firebird.attach({
                host: '127.0.0.1', port, database: '/mock/test.fdb',
                user: 'SYSDBA', password: 'masterkey', blobAsText: true,
            }, (err, d) => (err ? reject(err) : resolve(d)));
        });
    });

    afterEach(async function () {
        db.connection._socket.destroy();
        await stopMockServer(server);
    });

    function fetchOnce(cnx, statement) {
        return new Promise((resolve, reject) => {
            cnx.fetch(statement, null, 400, function (err, ret) {
                if (err) reject(err); else resolve(ret);
            });
        });
    }

    for (const size of [1, 5, 13, 4096]) {
        it(`decodes a 400-row fetch delivered in ${size}-byte chunks exactly once per row`, async function () {
            const cnx = db.connection;
            const statement = makeStatement(cnx);
            const events = [];
            const onRow = (row, index) => events.push(index);
            db.on('row', onRow);
            try {
                const pending = fetchOnce(cnx, statement);
                emitChunked(cnx, buildFetchResponse(400), size);
                const ret = await pending;

                assert.strictEqual(ret.data.length, 400);
                assert.strictEqual(ret.fetched, true);
                for (let i = 1; i <= 400; i++) {
                    const row = ret.data[i - 1];
                    assert.strictEqual(row.ID, i);
                    assert.strictEqual(row.NAME, i % 7 === 0 ? null : 'name-' + i);
                    assert.strictEqual(typeof row.NOTE, 'function');
                }
                // every row is decoded, emitted and counted once, however the
                // packet was split (re-decoding re-emitted earlier rows)
                assert.deepStrictEqual(events, Array.from({ length: 400 }, (_, i) => i));
                assert.strictEqual(statement.nbrowsfetched, 400);
                // one text-blob resolver per row: a row cut mid-way must not
                // leave the resolver of its first attempt behind
                assert.strictEqual(ret.arrBlob.length, 400);
                assert.strictEqual(cnx._xdr, undefined);
            } finally {
                db.removeListener('row', onRow);
            }
        });
    }

    it('keeps the queue aligned when a chunk ends a fetch and starts the next response', async function () {
        const cnx = db.connection;
        const statement = makeStatement(cnx);
        const fetched = fetchOnce(cnx, statement);
        const segment = new Promise((resolve, reject) => {
            cnx.getSegment({ handle: 3 }, (err, ret) => (err ? reject(err) : resolve(ret)));
        });
        const payload = Buffer.from('tail-response-payload');
        emitChunked(cnx, Buffer.concat([buildFetchResponse(50), buildSegmentResponse(payload)]), 7);

        const ret = await fetched;
        assert.strictEqual(ret.data.length, 50);
        assert.strictEqual(ret.data[49].ID, 50);
        const seg = await segment;
        assert.ok(seg.buffer.equals(payload));
    });

    it('flattens a large opaque response once instead of on every chunk', async function () {
        const cnx = db.connection;
        const payload = Buffer.alloc(256 * 1024);
        for (let i = 0; i < payload.length; i++) payload[i] = (i * 31) & 0xff;
        const packet = buildSegmentResponse(payload);

        const segment = new Promise((resolve, reject) => {
            cnx.getSegment({ handle: 3 }, (err, ret) => (err ? reject(err) : resolve(ret)));
        });

        const concat = Buffer.concat;
        let concats = 0;
        Buffer.concat = function (...args) {
            concats++;
            return concat.apply(this, args);
        };
        try {
            emitChunked(cnx, packet, 1024);
        } finally {
            Buffer.concat = concat;
        }

        const seg = await segment;
        assert.ok(seg.buffer.equals(payload));
        // the first chunk announces the opaque length; the other 255 chunks
        // are only queued until it is reached (previously: one concat each)
        assert.ok(concats <= 2, `expected at most 2 Buffer.concat calls, got ${concats}`);
    });
});

describe('Unix domain sockets (Firebird 6 RemoteServiceUnixSocket) – mock server', function () {
    const os = require('os');
    const fs = require('fs');
    const path = require('path');

    let dir;

    beforeEach(function (ctx) {
        if (process.platform === 'win32') return ctx.skip();
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-uds-'));
    });

    afterEach(function () {
        if (dir) fs.rmSync(dir, { recursive: true, force: true });
        dir = undefined;
    });

    function handler(onConnectRequest) {
        return socket => makeDispatcher(socket, (s, opcode) => {
            if (opcode === Const.op_connect) {
                s.write(buildOpAcceptData('Legacy_Auth'));
            } else if (opcode === Const.op_attach || opcode === Const.op_create) {
                s.write(buildOpResponse(42));
            } else if (opcode === Const.op_connect_request && onConnectRequest) {
                onConnectRequest(s);
            } else if (opcode === Const.op_detach) {
                s.write(buildOpResponse(0));
                s.end();
            }
        });
    }

    function attachOver(socketPath) {
        return new Promise((resolve, reject) => Firebird.attach({
            socketPath,
            // host/port must be ignored when socketPath is set
            host: '192.0.2.1',
            port: 1,
            database: '/mock/test.fdb',
            user: 'SYSDBA',
            password: 'masterkey',
        }, (err, d) => (err ? reject(err) : resolve(d))));
    }

    it('attaches through socketPath (and a unix:// string)', async function () {
        const socketPath = path.join(dir, 'firebird.sock');
        let accepted = 0;
        const { server } = await startMockUnixServer(socketPath, socket => {
            accepted++;
            handler()(socket);
        });
        try {
            const db = await attachOver(socketPath);
            await new Promise((resolve, reject) => db.detach(e => (e ? reject(e) : resolve())));
            const db2 = await new Promise((resolve, reject) => Firebird.attach(
                'unix://' + socketPath + ':/mock/test.fdb', (err, d) => (err ? reject(err) : resolve(d))));
            await new Promise((resolve, reject) => db2.detach(e => (e ? reject(e) : resolve())));
            assert.strictEqual(accepted, 2);
        } finally {
            await stopMockServer(server);
        }
    });

    it('resolves the event socket the server names against the client socket directory', async function () {
        const socketPath = path.join(dir, 'firebird.sock');
        // The server reports the path in its own filesystem view (e.g. inside
        // a container); only the file name is meaningful to the client.
        const { server } = await startMockUnixServer(socketPath, handler(s => {
            const w = new XdrWriter(64);
            w.addInt(Const.op_response);
            w.addInt(0);
            w.addInt(0); w.addInt(0);
            w.addString('/run/firebird/fb_event.77.3', 'utf8');
            w.addInt(Const.isc_arg_end);
            s.write(w.getData());
        }));
        try {
            const db = await attachOver(socketPath);
            try {
                const info = await new Promise((resolve, reject) =>
                    db.connection.auxConnection((err, i) => (err ? reject(err) : resolve(i))));
                assert.strictEqual(info.path, path.join(dir, 'fb_event.77.3'));
            } finally {
                await new Promise((resolve, reject) => db.detach(e => (e ? reject(e) : resolve())));
            }
        } finally {
            await stopMockServer(server);
        }
    });
});

// ---------------------------------------------------------------------------
// authPlugins allowlist (roadmap E3)
// ---------------------------------------------------------------------------
describe('authPlugins allowlist (E3) – offline', function () {
    const Connection = require('../lib/wire/connection');

    function attachTo(port, extra) {
        return new Promise((resolve, reject) => {
            Firebird.attach(Object.assign({
                host: '127.0.0.1',
                port,
                database: '/mock/test.fdb',
                user: SRP_TEST_USER,
                password: SRP_TEST_PASSWORD,
                wireCrypt: Const.WIRE_CRYPT_DISABLE,
            }, extra), (err, d) => (err ? reject(err) : resolve(d)));
        });
    }

    function detach(db) {
        return new Promise((resolve, reject) => db.detach(e => (e ? reject(e) : resolve())));
    }

    /** A server that answers op_connect with `reply`, recording every opcode it receives. */
    async function serverAnswering(reply) {
        const ops = [];
        const connects = [];
        const { server, port } = await startMockServer(socket => {
            makeFullDispatcher(socket, (s, opcode, buf) => {
                ops.push(opcode);
                if (opcode === Const.op_connect) {
                    connects.push(parseOpConnect(buf));
                    s.write(reply);
                } else if (opcode === Const.op_attach || opcode === Const.op_service_attach) {
                    s.write(buildOpResponse(42));
                } else if (opcode === Const.op_detach || opcode === Const.op_service_detach) {
                    s.write(buildOpResponse(0));
                    s.end();
                }
                return buf.length;
            });
        });
        return { server, port, ops, connects };
    }

    beforeEach(function () {
        Connection.clearAuthPluginCache();
    });

    it('offers only the allowed plugins, in order', async function () {
        const m = await serverAnswering(buildOpAcceptData('Srp256'));
        try {
            const db = await attachTo(m.port, { authPlugins: 'srp256, Srp' });
            await detach(db);
            assert.strictEqual(m.connects[0].pluginName, 'Srp256');
            assert.strictEqual(m.connects[0].pluginList, 'Srp256,Srp');
        } finally {
            await stopMockServer(m.server);
        }
    });

    it('refuses a server that asks for a plugin outside the list, before sending credentials', async function () {
        const m = await serverAnswering(buildOpCondAcceptEmpty(Const.PROTOCOL_VERSION16, 'Legacy_Auth'));
        try {
            await assert.rejects(attachTo(m.port, { authPlugins: ['Srp256', 'Srp'] }),
                /Server requires auth plugin Legacy_Auth, which authPlugins does not allow/);
            assert.ok(!m.ops.includes(Const.op_cont_auth), 'no Legacy_Auth hash may be sent');
            assert.ok(!m.ops.includes(Const.op_attach));
        } finally {
            await stopMockServer(m.server);
        }
    });

    it('refuses a pre-Firebird 3 server (legacy login) unless Legacy_Auth is allowed', async function () {
        const m = await serverAnswering(buildOpAccept(Const.PROTOCOL_VERSION12));
        try {
            await assert.rejects(attachTo(m.port, { authPlugins: ['Srp256'] }),
                /Server requires auth plugin Legacy_Auth/);
            assert.ok(!m.ops.includes(Const.op_attach), 'the password goes in op_attach: never sent');
        } finally {
            await stopMockServer(m.server);
        }
    });

    it('refuses a Legacy_Auth step chained after SRP', async function () {
        const serverKeys = srp.serverSeed(SRP_TEST_USER, SRP_TEST_PASSWORD, SRP_TEST_SALT, undefined, 'sha256');
        const contAuths = [];
        const { server, port } = await startMockServer(socket => {
            makeFullDispatcher(socket, (s, opcode, buf) => {
                if (opcode === Const.op_connect) {
                    s.write(buildOpCondAcceptEmpty(Const.PROTOCOL_VERSION16, 'Srp256'));
                } else if (opcode === Const.op_cont_auth) {
                    contAuths.push(parseOpContAuth(buf).pluginName);
                    s.write(contAuths.length === 1
                        ? buildOpContAuthSrpChallenge(SRP_TEST_SALT, serverKeys.public, 'Srp256')
                        : buildOpContAuthServer(null, 'Legacy_Auth'));
                }
                return buf.length;
            });
        });
        try {
            await assert.rejects(attachTo(port, { authPlugins: ['Srp256'] }),
                /Server requires auth plugin Legacy_Auth/);
            assert.ok(!contAuths.includes('Legacy_Auth'), 'no Legacy_Auth hash may be sent');
        } finally {
            await stopMockServer(server);
        }
    });

    it('rejects an unknown or empty list and a pluginName outside it', async function () {
        const m = await serverAnswering(buildOpAcceptData('Srp256'));
        try {
            await assert.rejects(attachTo(m.port, { authPlugins: ['Srp256', 'Kerberos'] }), /Unknown auth plugin 'Kerberos'/);
            await assert.rejects(attachTo(m.port, { authPlugins: [] }), /at least one auth plugin/);
            await assert.rejects(attachTo(m.port, { authPlugins: ['Srp256'], pluginName: 'Srp' }), /pluginName 'Srp' is not in authPlugins/);
            assert.deepStrictEqual(m.connects, [], 'nothing is sent');
        } finally {
            await stopMockServer(m.server);
        }
    });

    it('warns once when a default login falls back to Legacy_Auth', async function () {
        const warnings = [];
        const onWarning = w => { if (w.code === 'FIREBIRD_LEGACY_AUTH') warnings.push(w); };
        process.on('warning', onWarning);
        Connection.resetLegacyAuthWarning();
        const m = await serverAnswering(buildOpAcceptData('Legacy_Auth'));
        try {
            await detach(await attachTo(m.port, {}));
            await detach(await attachTo(m.port, {}));
            await detach(await attachTo(m.port, { authPlugins: ['Srp256', 'Legacy_Auth'] }));
            await new Promise(resolve => setImmediate(resolve));
            assert.strictEqual(warnings.length, 1);
            assert.strictEqual(warnings[0].name, 'DeprecationWarning');
            assert.match(warnings[0].message, /authPlugins/);
        } finally {
            process.off('warning', onWarning);
            await stopMockServer(m.server);
        }
    });

    it('sends no password in op_service_attach on protocol 13+', async function () {
        const spbs = [];
        const { server, port } = await startMockServer(socket => {
            makeFullDispatcher(socket, (s, opcode, buf) => {
                if (opcode === Const.op_connect) {
                    s.write(buildOpAcceptData('Srp256'));
                } else if (opcode === Const.op_service_attach) {
                    const r = new XdrReader(buf);
                    r.readInt(); r.readInt(); r.readString('utf8');
                    spbs.push(r.readArray());
                    s.write(buildOpResponse(42));
                } else if (opcode === Const.op_service_detach) {
                    s.write(buildOpResponse(0));
                    s.end();
                }
                return buf.length;
            });
        });
        try {
            const svc = await attachTo(port, { manager: true });
            await new Promise(resolve => svc.detach(() => resolve()));
            assert.strictEqual(spbs.length, 1);
            const spb = spbs[0];
            const tags = [];
            for (let pos = 2; pos < spb.length; pos += 2 + spb[pos + 1]) tags.push(spb[pos]);
            assert.ok(tags.includes(Const.isc_dpb_user_name));
            assert.ok(!tags.includes(Const.isc_dpb_password) && !tags.includes(Const.isc_dpb_password_enc),
                'tags sent: ' + tags.join(','));
            assert.ok(!spb.includes(Buffer.from(SRP_TEST_PASSWORD)));
        } finally {
            await stopMockServer(server);
        }
    });
});
