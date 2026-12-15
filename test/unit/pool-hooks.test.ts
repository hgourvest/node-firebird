import assert from 'node:assert';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import dc from 'node:diagnostics_channel';
import { describe, it } from 'vitest';

import Pool from '../../src/pool';
import * as Firebird from '../../src/index';
import type { Database, PoolCheckoutEvent } from '../../src/types';

interface MockSocket {
    destroyed: boolean;
    refCalls: number;
    unrefCalls: number;
    ref(): void;
    unref(): void;
}

function makeMockDb(id = 1) {
    const listeners = new Map<string, Array<(...args: any[]) => void>>();
    const socket: MockSocket = {
        destroyed: false,
        refCalls: 0,
        unrefCalls: 0,
        ref() {
            this.refCalls++;
        },
        unref() {
            this.unrefCalls++;
        },
    };
    let physicalDetachCalls = 0;
    const db: any = {
        id,
        socket,
        get physicalDetachCalls() {
            return physicalDetachCalls;
        },
        connection: {
            _isClosed: false,
            _isDetach: false,
            _pooled: true,
            _socket: socket,
        },
        on(event: string, fn: (...args: any[]) => void) {
            const arr = listeners.get(event) || [];
            arr.push(fn);
            listeners.set(event, arr);
            return db;
        },
        emit(event: string, ...args: any[]) {
            for (const fn of listeners.get(event) || []) {
                fn(...args);
            }
            return true;
        },
        detach(cb?: (err?: any) => void) {
            if (db.connection._pooled === false) {
                physicalDetachCalls++;
                db.connection._isDetach = true;
                db.connection._isClosed = true;
                socket.destroyed = true;
            }
            db.emit('detach', false);
            if (cb) cb();
            return db;
        },
        detachAsync() {
            return new Promise<void>((resolve, reject) => {
                db.detach((err?: any) => (err ? reject(err) : resolve()));
            });
        },
    };
    return db;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('Pool hooks and limits (E8 unit tests)', () => {
    describe('option validation & URI coercion', () => {
        it('rejects a non-function onConnect option with TypeError', () => {
            assert.throws(
                () => new Pool(() => {}, 2, { onConnect: 'not-a-fn' }),
                TypeError
            );
            assert.throws(
                () => Firebird.pool(2, { database: '/tmp/x.fdb', onConnect: 123 as any }),
                TypeError
            );
        });

        it('coerces queueTimeoutMillis and allowExitOnIdle in connection URIs', () => {
            const parsed = Firebird.parseConnectionUri(
                'firebird://localhost/app?queueTimeoutMillis=750&allowExitOnIdle=true&resetOnRelease=1&leases=false&maxUses=100&maxLifetimeMillis=60000'
            );
            assert.strictEqual(parsed.queueTimeoutMillis, 750);
            assert.strictEqual(parsed.allowExitOnIdle, true);
            assert.strictEqual(parsed.resetOnRelease, true);
            assert.strictEqual(parsed.leases, false);
            assert.strictEqual(parsed.maxUses, 100);
            assert.strictEqual(parsed.maxLifetimeMillis, 60000);
        });
    });

    describe('onConnect(db) init hook', () => {
        it('awaits async onConnect once per physical connection before connect/acquire events and checkout', async () => {
            let nextId = 0;
            const attach = (_opts: any, cb: any) => {
                setImmediate(() => cb(null, makeMockDb(++nextId)));
            };
            const order: string[] = [];

            const pool = new Pool(attach, 2, {
                onConnect: async (db: Database) => {
                    order.push(`onConnect:start:${(db as any).id}`);
                    await sleep(25);
                    (db as any).initialized = true;
                    order.push(`onConnect:end:${(db as any).id}`);
                },
            });
            pool.on('connect', (db) => order.push(`event:connect:${db.id}`));
            pool.on('acquire', (db) => order.push(`event:acquire:${db.id}`));

            const db1 = await pool.getAsync();
            assert.strictEqual(db1.initialized, true);
            assert.deepStrictEqual(order, [
                'onConnect:start:1',
                'onConnect:end:1',
                'event:connect:1',
                'event:acquire:1',
            ]);

            await db1.detachAsync();

            // Reusing the idle connection must NOT re-run onConnect
            const db2 = await pool.getAsync();
            assert.strictEqual(db2, db1);
            assert.deepStrictEqual(order, [
                'onConnect:start:1',
                'onConnect:end:1',
                'event:connect:1',
                'event:acquire:1',
                'event:acquire:1',
            ]);
            await db2.detachAsync();
            await pool.destroyAsync();
        });

        it('supports synchronous onConnect and passes underlying Database when leases: true', async () => {
            const rawDb = makeMockDb(1);
            let hookArg: any = null;
            const pool = new Pool((_opts, cb) => cb(null, rawDb), 1, {
                leases: true,
                onConnect: (db: Database) => {
                    hookArg = db;
                },
            });

            const lease = await pool.getAsync();
            assert.strictEqual(hookArg, rawDb, 'onConnect receives underlying Database');
            assert.notStrictEqual(lease, rawDb, 'caller receives a lease');
            await lease.detachAsync();
            await pool.destroyAsync();
        });

        it('holds the pool creation slot while onConnect is awaiting so max is respected', async () => {
            let created = 0;
            let releaseHook!: () => void;
            const hookGate = new Promise<void>((resolve) => {
                releaseHook = resolve;
            });

            const pool = new Pool(
                (_opts, cb) => setImmediate(() => cb(null, makeMockDb(++created))),
                1,
                {
                    onConnect: async () => {
                        await hookGate;
                    },
                }
            );

            const p1 = pool.getAsync();
            await sleep(15);
            // Slot is occupied by onConnect; second checkout must queue rather than attach a 2nd connection
            const p2 = pool.getAsync();
            await sleep(15);
            assert.strictEqual(created, 1);
            assert.strictEqual(pool.waitingCount, 1);
            assert.strictEqual(pool.totalCount, 0, 'not enrolled until onConnect resolves');

            releaseHook();
            const db1 = await p1;
            assert.strictEqual(pool.totalCount, 1);
            await db1.detachAsync();

            const db2 = await p2;
            assert.strictEqual(db2, db1);
            assert.strictEqual(created, 1);
            await db2.detachAsync();
            await pool.destroyAsync();
        });

        it('discards the connection, fails checkout, and wakes queued waiters when onConnect rejects or throws', async () => {
            const dbs: any[] = [];
            let attempt = 0;
            const events: string[] = [];

            const pool = new Pool(
                (_opts, cb) => {
                    const db = makeMockDb(++attempt);
                    dbs.push(db);
                    setImmediate(() => cb(null, db));
                },
                1,
                {
                    onConnect: async (db: any) => {
                        await sleep(15);
                        if (db.id === 1) {
                            throw new Error('init failed on #1');
                        }
                        if (db.id === 2) {
                            throw 'string rejection';
                        }
                    },
                }
            );
            pool.on('connect', () => events.push('connect'));
            pool.on('acquire', () => events.push('acquire'));

            // Queue 3 concurrent checkouts against max=1:
            // #1 rejects with Error, #2 rejects with non-Error string, #3 succeeds!
            const [r1, r2, r3] = await Promise.allSettled([
                pool.getAsync(),
                pool.getAsync(),
                pool.getAsync(),
            ]);

            assert.strictEqual(r1.status, 'rejected');
            assert.match((r1 as PromiseRejectedResult).reason.message, /init failed on #1/);
            assert.strictEqual(dbs[0].physicalDetachCalls, 1, 'failed connection #1 physically detached');

            assert.strictEqual(r2.status, 'rejected');
            assert.strictEqual((r2 as PromiseRejectedResult).reason.message, 'string rejection');
            assert.strictEqual(dbs[1].physicalDetachCalls, 1, 'failed connection #2 physically detached');

            assert.strictEqual(r3.status, 'fulfilled');
            const db3 = (r3 as PromiseFulfilledResult<any>).value;
            assert.strictEqual(db3.id, 3);
            assert.strictEqual(pool.totalCount, 1);
            assert.deepStrictEqual(events, ['connect', 'acquire']);

            await db3.detachAsync();
            await pool.destroyAsync();

            // Also verify synchronous throw in onConnect
            const syncDb = makeMockDb(99);
            const syncPool = new Pool((_opts, cb) => cb(null, syncDb), 1, {
                onConnect: () => {
                    throw new Error('sync boom');
                },
            });
            await assert.rejects(syncPool.getAsync(), /sync boom/);
            assert.strictEqual(syncDb.physicalDetachCalls, 1);
            assert.strictEqual(syncPool.totalCount, 0);
            await syncPool.destroyAsync();
        });

        it('discards the connection if pool.destroy() runs while onConnect is awaiting', async () => {
            const db = makeMockDb(1);
            let releaseHook!: () => void;
            const gate = new Promise<void>((resolve) => {
                releaseHook = resolve;
            });

            const pool = new Pool((_opts, cb) => setImmediate(() => cb(null, db)), 1, {
                onConnect: () => gate,
            });

            const pendingGet = pool.getAsync();
            await sleep(15);
            await pool.destroyAsync();
            releaseHook();

            await assert.rejects(pendingGet, /Pool has been destroyed/);
            assert.strictEqual(db.physicalDetachCalls, 1);
            assert.strictEqual(pool.totalCount, 0);
        });
    });

    describe('queueTimeoutMillis', () => {
        it('fails a queued checkout with FIREBIRD_QUEUE_TIMEOUT and keeps the pool healthy', async () => {
            let id = 0;
            const pool = new Pool((_opts, cb) => cb(null, makeMockDb(++id)), 1, {
                queueTimeoutMillis: 60,
            });

            const checkoutEvents: PoolCheckoutEvent[] = [];
            const onDiag = (msg: unknown) => checkoutEvents.push(msg as PoolCheckoutEvent);
            dc.subscribe(Firebird.DIAGNOSTICS_CHANNELS.POOL_CHECKOUT, onDiag);

            try {
                const db1 = await pool.getAsync();
                assert.strictEqual(pool.activeCount, 1);

                const t0 = Date.now();
                await assert.rejects(
                    pool.getAsync(),
                    (err: any) => {
                        assert.strictEqual(err.code, 'FIREBIRD_QUEUE_TIMEOUT');
                        assert.match(err.message, /Queue timeout after 60ms/);
                        return true;
                    }
                );
                const elapsed = Date.now() - t0;
                assert.ok(elapsed >= 45, `expected >=45ms wait, got ${elapsed}ms`);
                assert.strictEqual(pool.waitingCount, 0);

                // Releasing db1 afterwards must put it cleanly into idle pool
                await db1.detachAsync();
                assert.strictEqual(pool.idleCount, 1);
                assert.strictEqual(pool.activeCount, 0);

                // Diagnostics recorded both the initial checkout and the timed-out checkout
                assert.strictEqual(checkoutEvents.length, 2);
                assert.ok(checkoutEvents[1].error instanceof Error);
                assert.strictEqual((checkoutEvents[1].error as any).code, 'FIREBIRD_QUEUE_TIMEOUT');
                assert.strictEqual(checkoutEvents[1].waitingCount, 0);
            } finally {
                dc.unsubscribe(Firebird.DIAGNOSTICS_CHANNELS.POOL_CHECKOUT, onDiag);
                await pool.destroyAsync();
            }
        });

        it('clears the queue timer when a connection frees up in time and handles staggered waiters', async () => {
            let id = 0;
            const pool = new Pool((_opts, cb) => cb(null, makeMockDb(++id)), 1, {
                queueTimeoutMillis: 80,
            });

            const db1 = await pool.getAsync();

            // Waiter A arrives at t=0 (expires ~80ms)
            const waiterA = pool.getAsync();
            await sleep(50);
            // Waiter B arrives at t=50ms (expires ~130ms)
            const waiterB = pool.getAsync();
            assert.strictEqual(pool.waitingCount, 2);

            // At ~95ms, Waiter A has timed out, Waiter B still has ~35ms left
            await assert.rejects(waiterA, (err: any) => err.code === 'FIREBIRD_QUEUE_TIMEOUT');
            assert.strictEqual(pool.waitingCount, 1);

            // Release db1 now so Waiter B gets it before B's deadline
            await db1.detachAsync();
            const dbForB = await waiterB;
            assert.strictEqual(dbForB, db1);
            assert.strictEqual(pool.waitingCount, 0);

            // Wait past B's original deadline to verify B's cleared timer causes no side effects
            await sleep(60);
            assert.strictEqual(pool.activeCount, 1);
            await dbForB.detachAsync();
            await pool.destroyAsync();
        });

        it('does not abort an active attach/onConnect once a free slot was granted', async () => {
            const pool = new Pool(
                (_opts, cb) => setTimeout(() => cb(null, makeMockDb(1)), 70),
                1,
                {
                    queueTimeoutMillis: 30,
                    onConnect: () => sleep(40),
                }
            );

            // Cold pool has a free slot immediately, so attach+onConnect (110ms) succeeds despite queueTimeoutMillis=30
            const db = await pool.getAsync();
            assert.strictEqual(db.id, 1);
            await db.detachAsync();
            await pool.destroyAsync();
        });
    });

    describe('allowExitOnIdle', () => {
        it('unrefs sockets while idle, refs on checkout/ping/destroy, and leaves sockets untouched by default', async () => {
            const dbDefault = makeMockDb(1);
            const defaultPool = new Pool((_opts, cb) => cb(null, dbDefault), 1, {});
            const c1 = await defaultPool.getAsync();
            await c1.detachAsync();
            assert.strictEqual(dbDefault.socket.unrefCalls, 0);
            assert.strictEqual(dbDefault.socket.refCalls, 0);
            await defaultPool.destroyAsync();

            const dbIdle = makeMockDb(2);
            let pingSawRefCount = 0;
            dbIdle.ping = (_timeout: number, cb: (err?: any) => void) => {
                pingSawRefCount = dbIdle.socket.refCalls;
                setImmediate(cb);
            };
            // Attach a mock idle auxiliary event socket with 0 active channels
            const evtSocket = {
                refCalls: 0,
                unrefCalls: 0,
                ref() { this.refCalls++; },
                unref() { this.unrefCalls++; },
            };
            dbIdle._eventConnection = { _socket: evtSocket, channels: new Set() };

            const idlePool = new Pool((_opts, cb) => cb(null, dbIdle), 1, {
                allowExitOnIdle: true,
                pingIntervalMillis: 1,
            });

            const c2 = await idlePool.getAsync();
            assert.strictEqual(dbIdle.socket.unrefCalls, 0, 'active checkout stays refd');

            await c2.detachAsync();
            assert.strictEqual(dbIdle.socket.unrefCalls, 1, 'unrefd on return to idle pool');
            assert.strictEqual(evtSocket.unrefCalls, 1, 'idle aux event socket also unrefd');

            await sleep(10);
            const c3 = await idlePool.getAsync();
            assert.strictEqual(pingSawRefCount, 1, 'refd BEFORE checkout ping runs');
            assert.strictEqual(dbIdle.socket.refCalls, 1);
            assert.strictEqual(evtSocket.refCalls, 1);

            await c3.detachAsync();
            assert.strictEqual(dbIdle.socket.unrefCalls, 2);

            await idlePool.destroyAsync();
            assert.strictEqual(dbIdle.socket.refCalls, 2, 'refd before physical detach in destroy()');
        });

        it('allows a real Node.js process with an open pooled TCP socket to exit when idle', async () => {
            const sockets = new Set<net.Socket>();
            const server = net.createServer((sock) => {
                sockets.add(sock);
                sock.on('close', () => sockets.delete(sock));
            });
            await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
            const port = (server.address() as net.AddressInfo).port;
            const poolPath = path.resolve(__dirname, '../../lib/pool.js');

            function runChild(allowExitOnIdle: boolean, callDestroy = false): Promise<{ exited: boolean; code: number | null }> {
                const script = `
                    const net = require('node:net');
                    const Events = require('node:events');
                    const Pool = require(${JSON.stringify(poolPath)});

                    function attach(_opts, cb) {
                        const sock = net.createConnection({ host: '127.0.0.1', port: ${port} }, () => {
                            const db = new Events.EventEmitter();
                            db.connection = { _isClosed: false, _isDetach: false, _pooled: true, _socket: sock };
                            db.detach = function (dcb) {
                                if (db.connection._pooled === false) {
                                    db.connection._isDetach = true;
                                    db.connection._isClosed = true;
                                    sock.end(() => {
                                        db.emit('detach', false);
                                        if (dcb) dcb();
                                    });
                                    return db;
                                }
                                db.emit('detach', false);
                                if (dcb) dcb();
                                return db;
                            };
                            db.detachAsync = () => new Promise((res, rej) => db.detach((e) => e ? rej(e) : res()));
                            cb(null, db);
                        });
                    }

                    (async () => {
                        const pool = new Pool(attach, 2, { allowExitOnIdle: ${allowExitOnIdle} });
                        const db = await pool.getAsync();
                        await db.detachAsync();
                        if (${callDestroy}) {
                            await pool.destroyAsync();
                        }
                    })();
                `;
                return new Promise((resolve) => {
                    const child = spawn(process.execPath, ['-e', script], { stdio: 'ignore' });
                    let settled = false;
                    const timer = setTimeout(() => {
                        if (settled) return;
                        settled = true;
                        child.kill('SIGKILL');
                        resolve({ exited: false, code: null });
                    }, 900);
                    child.on('exit', (code) => {
                        if (settled) return;
                        settled = true;
                        clearTimeout(timer);
                        resolve({ exited: true, code });
                    });
                });
            }

            try {
                // 1. Default (allowExitOnIdle: false): open idle TCP socket keeps the child alive
                const keptAlive = await runChild(false, false);
                assert.strictEqual(keptAlive.exited, false, 'default pool keeps event loop alive while idle');

                // 2. allowExitOnIdle: true: child exits cleanly with code 0 despite open idle socket
                const exitedCleanly = await runChild(true, false);
                assert.strictEqual(exitedCleanly.exited, true, 'allowExitOnIdle lets event loop exit');
                assert.strictEqual(exitedCleanly.code, 0);

                // 3. allowExitOnIdle: true + explicit destroyAsync(): finishes detach without exit code 13
                const destroyedCleanly = await runChild(true, true);
                assert.strictEqual(destroyedCleanly.exited, true);
                assert.strictEqual(destroyedCleanly.code, 0);
            } finally {
                for (const s of sockets) s.destroy();
                await new Promise<void>((resolve) => server.close(() => resolve()));
            }
        });
    });
});
