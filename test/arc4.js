var assert = require('assert');
var net = require('net');
var crypto = require('crypto');
var { Arc4, ChaChaCipher } = require('../lib/wire/socket');
var Connection = require('../lib/wire/connection');
var Const = require('../lib/wire/const');
var { XdrWriter, XdrReader, BlrWriter } = require('../lib/wire/serialize');
var srp = require('../lib/srp');
var Firebird = require('../lib');

describe('Test Arc4 cipher', function () {
    it('should encrypt and decrypt symmetrically', function () {
        var key = Buffer.from('TestKey123');
        var plaintext = Buffer.from('Hello, World! This is a test message.');

        var encCipher = new Arc4(key);
        var encrypted = encCipher.transform(plaintext);

        var decCipher = new Arc4(key);
        var decrypted = decCipher.transform(encrypted);

        assert.ok(!plaintext.equals(encrypted), 'Encrypted data should differ from plaintext');
        assert.ok(plaintext.equals(decrypted), 'Decrypted data should match plaintext');
    });

    it('should produce correct keystream for known test vector', function () {
        // RFC 6229 test vector: Key = 0x0102030405
        var key = Buffer.from([0x01, 0x02, 0x03, 0x04, 0x05]);
        var cipher = new Arc4(key);
        var zeros = Buffer.alloc(16);
        var keystream = cipher.transform(zeros);

        assert.strictEqual(
            keystream.toString('hex'),
            'b2396305f03dc027ccc3524a0a1118a8',
            'RC4 keystream should match RFC 6229 expected output'
        );
    });

    it('should maintain state across multiple transforms', function () {
        var key = Buffer.from('StateTest');

        // Encrypt in two chunks
        var cipher1 = new Arc4(key);
        var part1 = cipher1.transform(Buffer.from('Hello'));
        var part2 = cipher1.transform(Buffer.from('World'));

        // Encrypt as one chunk
        var cipher2 = new Arc4(key);
        var full = cipher2.transform(Buffer.from('HelloWorld'));

        // Concatenated parts should equal full encryption
        var combined = Buffer.concat([part1, part2]);
        assert.ok(combined.equals(full), 'Chunked encryption should match full encryption');
    });

    it('should handle empty buffer', function () {
        var key = Buffer.from('EmptyTest');
        var cipher = new Arc4(key);
        var result = cipher.transform(Buffer.alloc(0));

        assert.strictEqual(result.length, 0, 'Empty input should produce empty output');
    });

    it('should work with SRP-like session key', function () {
        // Simulate a session key similar to what SRP would produce
        var sessionKey = Buffer.from('a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0', 'hex');
        var data = Buffer.from('SELECT * FROM RDB$DATABASE');

        var encCipher = new Arc4(sessionKey);
        var encrypted = encCipher.transform(data);

        var decCipher = new Arc4(sessionKey);
        var decrypted = decCipher.transform(encrypted);

        assert.ok(data.equals(decrypted), 'Should work with hex session key');
    });
});

describe('ChaChaCipher and wire encryption negotiation (#453)', function () {
    it('encrypts and decrypts symmetrically with ChaCha64 (8-byte IV)', function () {
        const key = crypto.createHash('sha256').update(Buffer.from('session-key-1')).digest();
        const iv = Buffer.from('93046a9ac1b5dd26', 'hex');
        const plain = Buffer.from('SELECT * FROM RDB$DATABASE WHERE 1 = 1');

        const enc = new ChaChaCipher(key, iv, 8, true);
        const dec = new ChaChaCipher(key, iv, 8, false);
        const ciphertext = enc.transform(plain);
        assert.ok(!ciphertext.equals(plain));
        assert.ok(dec.transform(ciphertext).equals(plain));
    });

    it('encrypts and decrypts symmetrically with ChaCha (16-byte IV, including counter >= 0x80000000)', function () {
        const key = crypto.createHash('sha256').update(Buffer.from('session-key-2')).digest();
        // High bit set in byte 12 (counter MSB) — previously threw RangeError in writeUInt32LE
        const iv = Buffer.from('5a334fc815aa4384449e47d780000001', 'hex');
        const plain = Buffer.from('ChaCha 16-byte IV high-bit counter regression payload');

        const enc = new ChaChaCipher(key, iv, 16, true);
        const dec = new ChaChaCipher(key, iv, 16, false);
        const ciphertext = enc.transform(plain);
        assert.ok(!ciphertext.equals(plain));
        assert.ok(dec.transform(ciphertext).equals(plain));
    });

    it('parses Firebird crypt-keys clumplet buffers (ChaCha64, ChaCha, Arc4 and ChaCha-only)', function () {
        // Real wire clumplet captured from Firebird 5/6:
        // tag 0 ("Symmetric"), tag 1 ("ChaCha64 ChaCha Arc4"),
        // tag 3 ("ChaCha64\0" + 8-byte IV), tag 3 ("ChaCha\0" + 16-byte IV)
        const raw = Buffer.from(
            '000953796d6d6574726963' +
            '01144368614368613634204368614368612041726334' +
            '031143686143686136340093046a9ac1b5dd26' +
            '0317436861436861005a334fc815aa4384449e47d700000000',
            'hex'
        );
        const parsed = Connection.parseCryptKeys(raw);
        assert.deepStrictEqual(parsed.plugins, ['ChaCha64', 'ChaCha', 'Arc4']);
        assert.strictEqual(parsed.ivs.chacha64.toString('hex'), '93046a9ac1b5dd26');
        assert.strictEqual(parsed.ivs.chacha.toString('hex'), '5a334fc815aa4384449e47d700000000');

        // ChaCha-only server (WireCryptPlugin = ChaCha64, ChaCha)
        const chachaOnly = Buffer.from(
            '000953796d6d6574726963' +
            '010f436861436861363420436861436861' +
            '03114368614368613634001122334455667788' +
            '031743686143686100aabbccddeeff00112233445500000000',
            'hex'
        );
        const parsedOnly = Connection.parseCryptKeys(chachaOnly);
        assert.deepStrictEqual(parsedOnly.plugins, ['ChaCha64', 'ChaCha']);
        assert.strictEqual(parsedOnly.ivs.chacha64.toString('hex'), '1122334455667788');
    });

    function buildCryptKeysClumplet(plugins, ivMap) {
        const parts = [];
        const addClumplet = (tag, payload) => {
            parts.push(Buffer.from([tag, payload.length]), payload);
        };
        addClumplet(0, Buffer.from('Symmetric', 'utf8'));
        addClumplet(1, Buffer.from(plugins.join(' '), 'utf8'));
        for (const [name, iv] of Object.entries(ivMap || {})) {
            addClumplet(3, Buffer.concat([Buffer.from(name + '\0', 'utf8'), iv]));
        }
        return Buffer.concat(parts);
    }

    function parseClientConnectSrpA(buf) {
        const r = new XdrReader(buf);
        r.readInt(); // op_connect
        r.readInt(); // op_attach
        r.readInt(); // CONNECT_VERSION3
        r.readInt(); // arch
        r.readString('utf8'); // db
        r.readInt(); // protocol count
        const uid = r.readArray();
        let pos = 0;
        const specificParts = {};
        let pluginName = 'Srp256';
        while (pos < uid.length) {
            const tag = uid[pos++];
            const len = uid[pos++];
            if (tag === Const.CNCT_specific_data) {
                const step = uid[pos++];
                specificParts[step] = uid.subarray(pos, pos + len - 1).toString('utf8');
                pos += len - 1;
            } else {
                const s = uid.subarray(pos, pos + len).toString('utf8');
                if (tag === Const.CNCT_plugin_name) pluginName = s;
                pos += len;
            }
        }
        const hexA = Object.keys(specificParts).sort((a, b) => Number(a) - Number(b)).map(k => specificParts[k]).join('');
        return { clientPublicA: BigInt('0x' + hexA), pluginName };
    }

    function buildOpResponse(handle, dataBuf) {
        const w = new XdrWriter(64);
        w.addInt(Const.op_response);
        w.addInt(handle || 0);
        w.addInt(0);
        w.addInt(0);
        if (dataBuf && dataBuf.length) {
            w.addInt(dataBuf.length);
            w.addParamBuffer(dataBuf);
        } else {
            w.addInt(0);
        }
        w.addInt(Const.isc_arg_end);
        return w.getData();
    }

    function buildOpError(gdscode) {
        const w = new XdrWriter(64);
        w.addInt(Const.op_response);
        w.addInt(0);
        w.addInt(0);
        w.addInt(0);
        w.addInt(0);
        w.addInt(Const.isc_arg_gds);
        w.addInt(gdscode);
        w.addInt(Const.isc_arg_end);
        return w.getData();
    }

    async function runChaChaMockServer({ offeredPlugins, refuseCrypt = false, requireCrypt = false }) {
        const salt = 'D0DD5B2E1A1495BAD0B6D1974D82E7EB91D72B439793283EC2573F724592B5F8';
        const iv64 = Buffer.from('93046a9ac1b5dd26', 'hex');
        const iv96 = Buffer.from('5a334fc815aa4384449e47d700000000', 'hex');
        const chosenPlugins = [];

        const server = net.createServer((socket) => {
            let sessionKeyBuf = null;
            let encCipher = null;
            let decCipher = null;
            let stage = 'connect';

            socket.on('data', (raw) => {
                const chunk = decCipher ? decCipher.transform(raw) : raw;
                const send = (pkt) => socket.write(encCipher ? encCipher.transform(pkt) : pkt);

                const r = new XdrReader(chunk);
                const op = r.readInt();

                if (stage === 'connect' && op === Const.op_connect) {
                    const { clientPublicA } = parseClientConnectSrpA(chunk);
                    const serverKeys = srp.serverSeed('SYSDBA', 'masterkey', salt, undefined, 'sha256');
                    const sessionKeyBig = srp.serverSession('SYSDBA', 'masterkey', salt, clientPublicA, serverKeys.public, serverKeys.private, 'sha256');
                    sessionKeyBuf = Buffer.from(sessionKeyBig.toString(16).padStart(40, '0'), 'hex');

                    // Send op_cond_accept with salt + B for Srp256 (is_authenticated = 0, keys = '')
                    const saltBuf = Buffer.from(salt, 'utf8');
                    const bBuf = Buffer.from(serverKeys.public.toString(16), 'utf8');
                    const challenge = Buffer.alloc(4 + saltBuf.length + bBuf.length);
                    challenge.writeUInt16LE(saltBuf.length, 0);
                    saltBuf.copy(challenge, 2);
                    challenge.writeUInt16LE(bBuf.length, 2 + saltBuf.length);
                    bBuf.copy(challenge, 4 + saltBuf.length);

                    const w = new XdrWriter(512);
                    w.addInt(Const.op_cond_accept);
                    w.addInt(Const.PROTOCOL_VERSION16);
                    w.addInt(Const.ARCHITECTURE_GENERIC);
                    w.addInt(Const.ptype_lazy_send);
                    w.addInt(challenge.length);
                    w.addParamBuffer(challenge);
                    w.addString('Srp256', 'utf8');
                    w.addInt(0); // is_authenticated
                    w.addString('', 'utf8'); // keys empty on cond_accept
                    stage = 'cont_auth';
                    send(w.getData());
                    return;
                }

                if (stage === 'cont_auth' && op === Const.op_cont_auth) {
                    const ivs = {};
                    if (offeredPlugins.includes('ChaCha64')) ivs.ChaCha64 = iv64;
                    if (offeredPlugins.includes('ChaCha')) ivs.ChaCha = iv96;
                    const clumplet = buildCryptKeysClumplet(offeredPlugins, ivs);
                    stage = 'crypt';
                    send(buildOpResponse(0, clumplet));
                    return;
                }

                if (stage === 'crypt' && op === Const.op_crypt) {
                    const plugin = r.readString('utf8');
                    chosenPlugins.push(plugin);
                    if (refuseCrypt || !offeredPlugins.includes(plugin)) {
                        socket.destroy();
                        return;
                    }
                    const stretched = crypto.createHash('sha256').update(sessionKeyBuf).digest();
                    if (plugin === 'ChaCha64') {
                        encCipher = new ChaChaCipher(stretched, iv64, 8, true);
                        decCipher = new ChaChaCipher(stretched, iv64, 8, false);
                    } else if (plugin === 'ChaCha') {
                        encCipher = new ChaChaCipher(stretched, iv96, 16, true);
                        decCipher = new ChaChaCipher(stretched, iv96, 16, false);
                    } else if (plugin === 'Arc4') {
                        encCipher = new Arc4(sessionKeyBuf);
                        decCipher = new Arc4(sessionKeyBuf);
                    }
                    stage = 'ready';
                    send(buildOpResponse(0));
                    return;
                }

                if (op === Const.op_attach) {
                    if (requireCrypt && stage !== 'ready') {
                        // WireCrypt = Required on the server: isc_miss_wirecrypt
                        send(buildOpError(335545065));
                        return;
                    }
                    send(buildOpResponse(42));
                    return;
                }

                if (op === Const.op_detach) {
                    send(buildOpResponse(0));
                }
            });
        });

        await new Promise((res) => server.listen(0, '127.0.0.1', res));
        return {
            port: server.address().port,
            chosenPlugins,
            close: () => new Promise((res) => server.close(res)),
        };
    }

    it('attaches using ChaCha64 when server offers only ChaCha64, ChaCha (no Arc4)', async function () {
        const mock = await runChaChaMockServer({ offeredPlugins: ['ChaCha64', 'ChaCha'] });
        try {
            const db = await Firebird.attachAsync({
                host: '127.0.0.1',
                port: mock.port,
                database: '/mock/chacha64.fdb',
                user: 'SYSDBA',
                password: 'masterkey',
                pluginName: 'Srp256',
            });
            assert.deepStrictEqual(mock.chosenPlugins, ['ChaCha64']);
            await db.detachAsync();
        } finally {
            await mock.close();
        }
    });

    it('attaches using ChaCha when server offers only ChaCha', async function () {
        const mock = await runChaChaMockServer({ offeredPlugins: ['ChaCha'] });
        try {
            const db = await Firebird.attachAsync({
                host: '127.0.0.1',
                port: mock.port,
                database: '/mock/chacha.fdb',
                user: 'SYSDBA',
                password: 'masterkey',
                pluginName: 'Srp256',
            });
            assert.deepStrictEqual(mock.chosenPlugins, ['ChaCha']);
            await db.detachAsync();
        } finally {
            await mock.close();
        }
    });

    it('reports a refused wire-encryption plugin clearly instead of "Connection to Firebird server was lost."', async function () {
        // Case A: client pins wireCryptPlugin: 'Arc4' against a ChaCha-only server
        const mock1 = await runChaChaMockServer({ offeredPlugins: ['ChaCha64', 'ChaCha'] });
        try {
            await assert.rejects(
                () => Firebird.attachAsync({
                    host: '127.0.0.1',
                    port: mock1.port,
                    database: '/mock/refused.fdb',
                    user: 'SYSDBA',
                    password: 'masterkey',
                    pluginName: 'Srp256',
                    wireCryptPlugin: 'Arc4',
                }),
                (err) => {
                    assert.match(err.message, /Wire encryption plugin not supported by server/);
                    assert.match(err.message, /ChaCha64, ChaCha/);
                    return true;
                }
            );
        } finally {
            await mock1.close();
        }

        // Case B: server refuses op_crypt on the wire and drops the socket
        const mock2 = await runChaChaMockServer({ offeredPlugins: ['ChaCha64'], refuseCrypt: true });
        try {
            await assert.rejects(
                () => Firebird.attachAsync({
                    host: '127.0.0.1',
                    port: mock2.port,
                    database: '/mock/refused2.fdb',
                    user: 'SYSDBA',
                    password: 'masterkey',
                    pluginName: 'Srp256',
                }),
                (err) => {
                    assert.strictEqual(err.message, 'Server refused wire encryption plugin ChaCha64');
                    return true;
                }
            );
        } finally {
            await mock2.close();
        }
    });

    describe('runtime without the chacha20 cipher, as Bun (#492)', function () {
        const originalGetCiphers = crypto.getCiphers;
        const originalCreateCipheriv = crypto.createCipheriv;
        const noChaCha = () => originalGetCiphers.call(crypto).filter((c) => !/^chacha20/.test(c));
        const attachOpts = (port, extra) => Object.assign({
            host: '127.0.0.1',
            port,
            database: '/mock/bun.fdb',
            user: 'SYSDBA',
            password: 'masterkey',
            pluginName: 'Srp256',
        }, extra);

        afterEach(function () {
            crypto.getCiphers = originalGetCiphers;
            crypto.createCipheriv = originalCreateCipheriv;
        });

        it('falls back to Arc4 against a default Firebird 5 server (ChaCha64, ChaCha, Arc4)', async function () {
            crypto.getCiphers = noChaCha;
            const mock = await runChaChaMockServer({ offeredPlugins: ['ChaCha64', 'ChaCha', 'Arc4'], requireCrypt: true });
            try {
                const db = await Firebird.attachAsync(attachOpts(mock.port));
                assert.deepStrictEqual(mock.chosenPlugins, ['Arc4']);
                await db.detachAsync();
            } finally {
                await mock.close();
            }
        });

        it('fails the attach naming the missing cipher when the plugin is required, without sending op_crypt', async function () {
            crypto.getCiphers = noChaCha;
            const mock = await runChaChaMockServer({ offeredPlugins: ['ChaCha64', 'ChaCha'] });
            try {
                for (const extra of [{ wireCryptPlugin: 'ChaCha64' }, { wireCrypt: Const.WIRE_CRYPT_REQUIRED }]) {
                    await assert.rejects(
                        () => Firebird.attachAsync(attachOpts(mock.port, extra)),
                        (err) => {
                            assert.match(err.message, /needs the chacha20 cipher/);
                            assert.match(err.message, /server offered: ChaCha64, ChaCha/);
                            return true;
                        }
                    );
                }
                assert.deepStrictEqual(mock.chosenPlugins, []);
            } finally {
                await mock.close();
            }
        });

        it('names the missing cipher when a ChaCha-only server then refuses the unencrypted attach', async function () {
            crypto.getCiphers = noChaCha;
            const mock = await runChaChaMockServer({ offeredPlugins: ['ChaCha64', 'ChaCha'], requireCrypt: true });
            try {
                await assert.rejects(
                    () => Firebird.attachAsync(attachOpts(mock.port)),
                    (err) => {
                        assert.strictEqual(err.gdscode, 335545065);
                        assert.match(err.message, /needs the chacha20 cipher/);
                        return true;
                    }
                );
                assert.deepStrictEqual(mock.chosenPlugins, []);
            } finally {
                await mock.close();
            }
        });

        it('passes a cipher creation failure to the attach callback instead of ending the process', async function () {
            // getCiphers claims chacha20 but createCipheriv throws, as Bun did
            crypto.createCipheriv = function (name) {
                if (/^chacha20/.test(name)) throw new Error('Unknown cipher');
                return originalCreateCipheriv.apply(crypto, arguments);
            };
            const mock = await runChaChaMockServer({ offeredPlugins: ['ChaCha64', 'ChaCha', 'Arc4'] });
            try {
                await assert.rejects(
                    () => Firebird.attachAsync(attachOpts(mock.port)),
                    (err) => {
                        assert.strictEqual(err.message, 'Cannot enable wire encryption plugin ChaCha64: Unknown cipher');
                        return true;
                    }
                );
                assert.deepStrictEqual(mock.chosenPlugins, []);
            } finally {
                await mock.close();
            }
        });
    });
});
