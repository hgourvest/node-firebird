/***************************************
 *
 *   Simple Pooling
 *
 ***************************************/

import Events from 'events';
import { fromCallback, withPooledConnection } from './callback';
import { hasPoolCheckoutSubscribers, nowMs, publishPoolCheckout } from './diagnostics';
import type { Callback } from './callback';
import { createLease } from './pool-lease';

type AttachFn = (options: any, callback: Callback) => void;

type PendingWaiter = Callback & {
    _diagCreated?: boolean;
    _settled?: boolean;
    _queueDeadline?: number;
    _queueTimer?: NodeJS.Timeout | null;
};

/**
 * Connection pool with pg.Pool-style observability.
 *
 * Events (all optional to listen to):
 *   'connect' (db)      — a new physical connection was established
 *   'acquire' (db)      — a connection was handed to a caller
 *   'release' (db)      — a connection was returned to the idle pool
 *   'remove'  (db)      — a physical connection left the pool for good
 *   'error'   (err, db) — a background error (idle eviction, reaper detach);
 *                         only emitted when a listener is attached, so
 *                         existing applications never crash on it
 *
 * Metrics: totalCount, idleCount, activeCount, waitingCount.
 *
 * Options: max (factory argument), options.min (floor the reaper never
 * shrinks below), options.idleTimeoutMillis (close idle connections after
 * this many ms; 0/absent = never), options.connectTimeout,
 * options.maxUses (retire a connection after this many checkouts — pg's
 * maxUses), options.maxLifetimeMillis (retire a connection this many ms
 * after it was created — Postgres.js's max_lifetime). Retirement happens
 * when the connection is returned to the pool, and the sweep also closes
 * over-lifetime idle connections; a replacement is created on demand.
 * options.resetOnRelease runs ALTER SESSION RESET (Firebird 4+) on every
 * connection returned to the pool before the next caller can borrow it.
 * options.leases hands out a lease per checkout (see pool-lease.ts) that
 * stops working once released, instead of the shared Database object.
 * options.onConnect(db) runs once per new physical connection (sync or
 * async) before its first checkout; a rejection discards the connection.
 * options.queueTimeoutMillis bounds how long a checkout may wait in the
 * queue for a free slot (FIREBIRD_QUEUE_TIMEOUT).
 * options.allowExitOnIdle unrefs idle sockets so they do not keep the
 * Node.js event loop alive.
 */
class Pool extends Events.EventEmitter {
    attach: AttachFn;
    internaldb: any[];
    pooldb: any[];
    dbinuse: number;
    _creating: number;
    max: number;
    min: number;
    idleTimeoutMillis: number;
    maxUses: number;
    maxLifetimeMillis: number;
    resetOnRelease: boolean;
    leases: boolean;
    onConnect: ((db: any) => any) | null;
    queueTimeoutMillis: number;
    allowExitOnIdle: boolean;
    pingIntervalMillis: number;
    pingTimeoutMillis: number;
    pending: PendingWaiter[];
    options: any;
    _destroyed: boolean;
    _reaper: NodeJS.Timeout | null;

    constructor(attach: AttachFn, max: number, options: any) {
        super();
        if (options && options.onConnect !== undefined && options.onConnect !== null && typeof options.onConnect !== 'function') {
            throw new TypeError('Invalid onConnect option: expected a function');
        }
        this.attach    = attach;
        this.internaldb = []; // connections created by the pool (for destroy)
        this.pooldb    = []; // connections available in the pool (idle)
        this.dbinuse   = 0;  // connections currently handed out to callers
        this._creating = 0;  // connections currently being created (attach in flight)
        this.max       = max || 4;
        this.min       = (options && options.min > 0) ? Math.min(options.min, this.max) : 0;
        this.idleTimeoutMillis = (options && options.idleTimeoutMillis > 0) ? options.idleTimeoutMillis : 0;
        this.maxUses = (options && options.maxUses > 0) ? options.maxUses : 0;
        this.maxLifetimeMillis = (options && options.maxLifetimeMillis > 0) ? options.maxLifetimeMillis : 0;
        this.resetOnRelease = Boolean(options && options.resetOnRelease);
        this.leases = Boolean(options && options.leases);
        this.onConnect = (options && typeof options.onConnect === 'function') ? options.onConnect : null;
        this.queueTimeoutMillis = (options && options.queueTimeoutMillis > 0) ? options.queueTimeoutMillis : 0;
        this.allowExitOnIdle = Boolean(options && options.allowExitOnIdle);
        this.pingIntervalMillis = (options && options.pingIntervalMillis > 0) ? options.pingIntervalMillis : 0;
        this.pingTimeoutMillis = (options && options.pingTimeoutMillis > 0)
            ? options.pingTimeoutMillis
            : ((options && options.socketTimeout > 0) ? options.socketTimeout : ((options && options.connectTimeout > 0) ? options.connectTimeout : 5000));
        this.pending   = []; // callbacks waiting for a free slot
        this.options   = options;
        this._destroyed = false; // true after destroy() — prevents further use
        this._reaper   = null;

        // the sweep serves both idle eviction and lifetime retirement of
        // idle connections; base its cadence on the tightest configured limit
        var sweepBasis = Math.min(this.idleTimeoutMillis || Infinity, this.maxLifetimeMillis || Infinity);
        if (sweepBasis !== Infinity) {
            var self = this;
            // Sweep at half the basis (bounded to 100ms..30s) so a
            // connection lives at most ~1.5x its limit. unref() keeps
            // the timer from holding the process open.
            var interval = Math.min(Math.max(sweepBasis / 2, 100), 30000);
            this._reaper = setInterval(function() { self._reap(); }, interval);
            if (this._reaper.unref) this._reaper.unref();
        }
    }

    /** True when the connection exceeded maxUses / maxLifetimeMillis.
     *  Both stamps are set unconditionally when the pool creates the
     *  connection, so they can be read bare here. */
    _isExpired(db: any): boolean {
        if (this.maxUses > 0 && db.__poolUseCount >= this.maxUses) return true;
        if (this.maxLifetimeMillis > 0 && Date.now() - db.__poolCreatedAt >= this.maxLifetimeMillis) return true;
        return false;
    }

    /** Close a healthy pooled connection for good (reaper/retirement path). */
    _retire(db: any): void {
        var self = this;
        this._forget(db);
        db.connection._pooled = false;
        try {
            db.detach(function(err?: any) {
                if (err) self._emitError(err, db);
            });
        } catch (e) {
            self._emitError(e, db);
        }
    }

    /** What get() gives the caller: the Database, or a lease over it. */
    _handOut(db: any): any {
        return this.leases ? createLease(db) : db;
    }

    /** Let the event loop exit while `db` sits idle in the pool. */
    _unrefSocket(db: any): void {
        const sock = db && db.connection && db.connection._socket;
        if (sock && typeof sock.unref === 'function') {
            sock.unref();
        }
        const evtConn = db && db._eventConnection;
        if (evtConn && evtConn._socket && (!evtConn.channels || evtConn.channels.size === 0) &&
            typeof evtConn._socket.unref === 'function') {
            evtConn._socket.unref();
        }
    }

    /** Keep the event loop alive again once `db` leaves the idle list. */
    _refSocket(db: any): void {
        const sock = db && db.connection && db.connection._socket;
        if (sock && typeof sock.ref === 'function') {
            sock.ref();
        }
        const evtConn = db && db._eventConnection;
        if (evtConn && evtConn._socket && typeof evtConn._socket.ref === 'function') {
            evtConn._socket.ref();
        }
    }

    /** Close a connection that has not yet been enrolled into `internaldb`. */
    _discardUnenrolled(db: any): void {
        if (!db) return;
        if (this.allowExitOnIdle) {
            this._unrefSocket(db);
        }
        try {
            // _pooled = false forces a real op_detach / socket close
            // instead of a silent pool-return emit.
            if (db.connection) db.connection._pooled = false;
            db.detach();
        } catch (e) { /* ignore cleanup errors */ }
    }

    /** Return a released connection to the idle list. */
    _makeIdle(db: any): void {
        db.__poolIdleSince = Date.now();
        this.pooldb.push(db);
        if (this.allowExitOnIdle) {
            this._unrefSocket(db);
        }
        this.emit('release', db);
    }

    /**
     * resetOnRelease: run ALTER SESSION RESET on a released connection, then
     * make it idle. A connection whose reset fails (an open transaction left
     * by the caller, a dropped socket) is closed instead and replaced on
     * demand; the error goes to the 'error' event.
     */
    _resetAndRelease(db: any): void {
        var self = this;
        var done = false;
        function finish(err?: any) {
            if (done) return;
            done = true;
            if (err) self._emitError(err, db);
            if (self._isDead(db)) {
                self._forget(db);
            } else if (err || self._destroyed) {
                self._retire(db);
            } else {
                self._makeIdle(db);
            }
            self.dbinuse--;
            self.check();
        }
        try {
            db.resetSession(function(err?: any) { finish(err); });
        } catch (e) {
            finish(e);
        }
    }

    /** Physical connections owned by the pool (idle + in use). */
    get totalCount(): number {
        return this.internaldb.length;
    }

    /** Connections sitting idle in the pool. */
    get idleCount(): number {
        return this.pooldb.length;
    }

    /** Connections currently handed out to callers. */
    get activeCount(): number {
        return this.dbinuse;
    }

    /** get() requests queued for a free slot. */
    get waitingCount(): number {
        return this.pending.length;
    }

    /** True when the connection can no longer be used. */
    _isDead(db: any): boolean {
        return !db.connection || db.connection._isClosed || db.connection._isDetach ||
            !db.connection._socket || db.connection._socket.destroyed;
    }

    /** Drop a physical connection from the pool's books and emit 'remove'. */
    _forget(db: any): void {
        var idx = this.internaldb.indexOf(db);
        if (idx !== -1) this.internaldb.splice(idx, 1);
        idx = this.pooldb.indexOf(db);
        if (idx !== -1) this.pooldb.splice(idx, 1);
        this.emit('remove', db);
    }

    /** Emit 'error' only when someone listens — never crash the app. */
    _emitError(err: any, db?: any): void {
        if (this.listenerCount('error') > 0) this.emit('error', err, db);
    }

    /**
     * Idle sweep: evict dead idle connections immediately and close healthy
     * ones that have been idle longer than idleTimeoutMillis, keeping at
     * least `min` physical connections. (issue #329)
     */
    _reap(): void {
        if (this._destroyed) return;
        var self = this;
        var now = Date.now();

        // iterate over a copy — we splice from pooldb while walking
        this.pooldb.slice().forEach(function(db) {
            if (self._isDead(db)) {
                self._forget(db);
                return;
            }
            // lifetime retirement applies even below min — recycling is the
            // point; replacements are created on demand
            if (self._isExpired(db)) {
                self._retire(db);
                return;
            }
            if (!self.idleTimeoutMillis) return;
            if (self.internaldb.length <= self.min) return;
            var idleSince = typeof db.__poolIdleSince === 'number' ? db.__poolIdleSince : now;
            if (now - idleSince < self.idleTimeoutMillis) return;

            self._retire(db);
        });
    }

    _queueTimeoutError(): Error {
        const err: any = new Error(
            'Queue timeout after ' + this.queueTimeoutMillis + 'ms waiting for a connection'
        );
        err.code = 'FIREBIRD_QUEUE_TIMEOUT';
        return err;
    }

    _clearQueueTimer(cb: PendingWaiter): void {
        if (cb._queueTimer) {
            clearTimeout(cb._queueTimer);
            cb._queueTimer = null;
        }
    }

    _armQueueTimer(cb: PendingWaiter): void {
        if (cb._settled || cb._queueTimer || !cb._queueDeadline) return;
        var self = this;
        var remaining = Math.max(0, cb._queueDeadline - Date.now());
        cb._queueTimer = setTimeout(function () {
            cb._queueTimer = null;
            var idx = self.pending.indexOf(cb);
            if (idx !== -1) self.pending.splice(idx, 1);
            cb(self._queueTimeoutError(), null);
        }, remaining);
    }

    _requeueWaiter(cb: PendingWaiter): void {
        var self = this;
        if (cb._queueDeadline && Date.now() >= cb._queueDeadline) {
            cb(this._queueTimeoutError(), null);
            if (this.pending.length > 0) {
                setImmediate(function () { self.check(); });
            }
            return;
        }
        this.pending.unshift(cb);
        this._armQueueTimer(cb);
        setImmediate(function () { self.check(); });
    }

    get(callback: Callback): this {
        const self = this;
        const diag = hasPoolCheckoutSubscribers();
        const diagStart = diag ? nowMs() : 0;
        const entry: PendingWaiter = function (err?: any, db?: any) {
            if (entry._settled) return;
            entry._settled = true;
            self._clearQueueTimer(entry);
            if (diag) {
                publishPoolCheckout(self, diagStart, db, Boolean(entry._diagCreated), err || undefined);
            }
            callback(err, db);
        };
        // [Fix 2] Reject immediately if the pool has already been destroyed.
        if (this._destroyed) {
            entry(new Error('Pool has been destroyed'), null);
            return this;
        }
        if (this.queueTimeoutMillis > 0) {
            entry._queueDeadline = Date.now() + this.queueTimeoutMillis;
        }
        this.pending.push(entry);
        this.check();
        if (entry._queueDeadline && !entry._settled && this.pending.indexOf(entry) !== -1) {
            this._armQueueTimer(entry);
        }
        return this;
    }

    check(): this {
        var self = this;

        // [Fix 2] Do not serve requests on a destroyed pool.
        if (self._destroyed) return self;

        if ((self.dbinuse + self._creating) >= self.max)
            return self;

        const shifted = self.pending.shift();
        if (!shifted)
            return self;
        const cb: PendingWaiter = shifted;
        self._clearQueueTimer(cb);
        if (self.pooldb.length) {
            var db = self.pooldb.shift();
            // Discard connections that have been closed or destroyed while idle
            if (self._isDead(db)) {
                self._forget(db);
                self._requeueWaiter(cb);
                return self;
            }
            if (self.allowExitOnIdle) {
                self._refSocket(db);
            }
            var idleMs = typeof db.__poolIdleSince === 'number' ? (Date.now() - db.__poolIdleSince) : 0;
            if (self.pingIntervalMillis > 0 && idleMs >= self.pingIntervalMillis && typeof db.ping === 'function') {
                self.dbinuse++;
                db.ping(self.pingTimeoutMillis, function (pingErr?: any) {
                    if (self._destroyed) {
                        self.dbinuse--;
                        self._retire(db);
                        cb(new Error('Pool has been destroyed'), null);
                        return;
                    }
                    if (pingErr || self._isDead(db)) {
                        self.dbinuse--;
                        self._emitError(pingErr || new Error('Connection failed checkout ping'), db);
                        if (self._isDead(db)) {
                            self._forget(db);
                        } else {
                            self._retire(db);
                        }
                        self._requeueWaiter(cb);
                        return;
                    }
                    db.__poolUseCount = (db.__poolUseCount || 0) + 1;
                    self.emit('acquire', db);
                    cb(null, self._handOut(db));
                });
                if (self.pending.length > 0 && (self.dbinuse + self._creating) < self.max) {
                    setImmediate(function () { self.check(); });
                }
                return self;
            }
            // Idle connection available — hand it out immediately.
            self.dbinuse++;
            db.__poolUseCount = (db.__poolUseCount || 0) + 1;
            self.emit('acquire', db);
            cb(null, self._handOut(db));
        } else {
            // No idle connection — create a new one via attach().
            self._creating++;

            var timedOut = false;
            var timer: NodeJS.Timeout | null = null;

            // [Fix 1] Optional per-attach timeout.
            // If attach() does not call back within connectTimeout ms (e.g. because
            // the server accepted TCP but stalled on the Firebird wire protocol), we
            // free the slot and notify the caller. Any connection that arrives late
            // is discarded in the attach() callback below.
            if (self.options.connectTimeout > 0) {
                timer = setTimeout(function () {
                    timedOut = true;
                    self._creating--;
                    cb._diagCreated = true;
                    cb(new Error(
                        'Connection timeout after ' + self.options.connectTimeout + 'ms'
                    ), null);
                    // Free the slot so the next pending request can be served.
                    setImmediate(function () { self.check(); });
                }, self.options.connectTimeout);
            }

            this.attach(self.options, function (err, db) {

                // [Fix 1] Timeout already fired — discard this late connection.
                // Without this guard the socket would stay open until the OS-level
                // TCP timeout (potentially minutes), leaking a file descriptor.
                if (timedOut) {
                    self._discardUnenrolled(db);
                    return;
                }

                if (timer) clearTimeout(timer);

                // [Fix 3] Pool was destroyed while attach() was in flight.
                if (self._destroyed) {
                    self._creating--;
                    self._discardUnenrolled(db);
                    cb._diagCreated = true;
                    cb(new Error('Pool has been destroyed'), null);
                    return;
                }

                if (err) {
                    self._creating--;
                    cb._diagCreated = true;
                    cb(err, db);
                    if (self.pending.length > 0) {
                        setImmediate(function () { self.check(); });
                    }
                    return;
                }

                function enrollAndHandOut(hookErr?: any) {
                    self._creating--;
                    if (self._destroyed) {
                        self._discardUnenrolled(db);
                        cb._diagCreated = true;
                        cb(new Error('Pool has been destroyed'), null);
                        return;
                    }
                    if (hookErr) {
                        self._discardUnenrolled(db);
                        cb._diagCreated = true;
                        cb(hookErr, null);
                        if (self.pending.length > 0) {
                            setImmediate(function () { self.check(); });
                        }
                        return;
                    }
                    if (self.onConnect && db && db.connection &&
                        (db.connection._isClosed || db.connection._isDetach ||
                            (db.connection._socket && db.connection._socket.destroyed))) {
                        self._discardUnenrolled(db);
                        cb._diagCreated = true;
                        cb(db.connection.error || new Error('Connection closed during onConnect'), null);
                        if (self.pending.length > 0) {
                            setImmediate(function () { self.check(); });
                        }
                        return;
                    }

                    self.dbinuse++;
                    db.__poolCreatedAt = Date.now();
                    db.__poolUseCount = 1;
                    self.internaldb.push(db);
                    db.on('detach', function () {
                        // also in pool (could be a twice call to detach)
                        if (self.pooldb.indexOf(db) !== -1 || self.internaldb.indexOf(db) === -1)
                            return;
                        // if not usable don't put it back in the pool
                        if (db.connection._isClosed || db.connection._isDetach || db.connection._pooled === false) {
                            self.internaldb.splice(self.internaldb.indexOf(db), 1);
                            self.emit('remove', db);
                        } else if (self._destroyed) {
                            // destroy() deliberately does not wait for checked-out
                            // connections. Close one for good when its caller later
                            // releases it instead of returning it to a stopped pool.
                            self._retire(db);
                        } else if (self._isExpired(db)) {
                            // worn out (maxUses / maxLifetimeMillis): close it
                            // for good instead of returning it to the idle
                            // pool. The re-fired detach event exits early via
                            // the internaldb guard above.
                            self._retire(db);
                        } else if (self.resetOnRelease && typeof db.resetSession === 'function') {
                            // the connection stays counted as in use until
                            // the reset is answered, so no one borrows a
                            // session that still holds the last caller's state
                            self._resetAndRelease(db);
                            return;
                        } else {
                            self._makeIdle(db);
                        }

                        self.dbinuse--;
                        self.check();
                    });
                    self.emit('connect', db);
                    self.emit('acquire', db);
                    cb._diagCreated = true;
                    cb(null, self._handOut(db));
                    if (self.pending.length > 0 && (self.dbinuse + self._creating) < self.max) {
                        setImmediate(function () { self.check(); });
                    }
                }

                if (self.onConnect) {
                    var hookRet: any;
                    try {
                        hookRet = self.onConnect(db);
                    } catch (syncErr) {
                        enrollAndHandOut(syncErr instanceof Error ? syncErr : new Error(String(syncErr)));
                        return;
                    }
                    if (hookRet && (typeof hookRet === 'object' || typeof hookRet === 'function') && typeof hookRet.then === 'function') {
                        hookRet.then(
                            function () {
                                process.nextTick(enrollAndHandOut);
                            },
                            function (asyncErr: any) {
                                var e = asyncErr instanceof Error ? asyncErr : new Error(String(asyncErr));
                                process.nextTick(enrollAndHandOut, e);
                            }
                        );
                        return;
                    }
                }

                enrollAndHandOut();
            });
        }
        setImmediate(function() {
            self.check();
        });

        return self;
    }

    destroy(callback?: (err?: any) => void): void {
        var self = this;
        self._destroyed = true;

        if (self._reaper) {
            clearInterval(self._reaper);
            self._reaper = null;
        }

        // [Fix 4] Drain pending callbacks so callers are not left hanging.
        // This is critical when destroy() is called as a recovery measure after
        // a timeout: without draining, every concurrent pool.get() that had not
        // yet received a slot would hang until the process exits.
        var draining = self.pending.splice(0);
        draining.forEach(function (cb) {
            try { cb(new Error('Pool is being destroyed'), null); } catch (e) { /* ignore */ }
        });

        var connectionCount = this.internaldb.length;
        var settled = false;
        var firstErr: any;

        function finish(err?: any) {
            if (settled) return;
            settled = true;
            if (callback) {
                callback(err);
            }
        }

        if (connectionCount === 0) {
            finish();
            return;
        }

        function detachCallback(err?: any) {
            if (err && !firstErr) {
                firstErr = err;
            }

            connectionCount--;
            if (connectionCount === 0) {
                finish(firstErr);
            }
        }

        this.internaldb.slice().forEach(function(db) {
            if (db.connection._pooled === false) {
                detachCallback();
                return;
            }
            // check if the db is not free into the pool otherwise user should manual detach it
            var _db_in_pool = self.pooldb.indexOf(db);
            if (_db_in_pool !== -1) {
                db.connection._pooled = false;
                if (self._isDead(db)) {
                    self._forget(db);
                    detachCallback();
                    return;
                }
                if (self.allowExitOnIdle) {
                    self._refSocket(db);
                }
                // Keep the connection marked idle until physical detach emits
                // its detach event. The listener above will then ignore that
                // event instead of counting it as an active release.
                db.detach(function(err?: any) {
                    self._forget(db);
                    if (err && self._isDead(db)) {
                        self._emitError(err, db);
                        detachCallback();
                        return;
                    }
                    detachCallback(err);
                });
            } else {
                // [Fix 5] Connection is currently in use (dbinuse > 0).
                // The caller is responsible for releasing it via detach().
                // Count it down here so the destroy() callback is not blocked forever;
                // the detach listener retires it when the caller releases it.
                detachCallback();
            }
        });
    }

    /* Promise / async-await API — wrappers over the callback methods above. */

    getAsync(): Promise<any> {
        var self = this;
        return fromCallback(function(cb) { self.get(cb); });
    }

    destroyAsync(): Promise<void> {
        var self = this;
        return fromCallback(function(cb) { self.destroy(cb); });
    }

    /**
     * Run `work` with a connection from the pool, returning it to the pool
     * (detach) when the returned promise settles — success or failure.
     */
    withConnection<T>(work: (db: any) => Promise<T> | T): Promise<T> {
        return withPooledConnection(() => this.getAsync(), work);
    }
}

export = Pool;
