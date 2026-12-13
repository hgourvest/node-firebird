import Events from 'events';
import os from 'os';
import path from 'path';

import { XdrWriter, BlrWriter, XdrReader, BitSet, BlrReader } from './serialize';
import { doCallback, doError, type Callback, type SimpleCallback, type FbStatusItem, type FbError } from '../callback';
import * as srp from '../srp';
import * as crypt from '../unix-crypt';
import Const from './const';
import * as Xsql from './xsqlvar';
import { charsetWidthById } from './codepages';
import ServiceManager from './service';
import Database from './database';
import Statement from './statement';
import Transaction from './transaction';
import { buildSchemaSearchPath, hasMessage, lookupMessages, noop, parseDate } from '../utils';
import { bindNamedParams, isNamedParamsObject } from '../named-params';
import { resolveCredentials } from '../credentials';
import { isTemporalObject, temporalKind, temporalText, checkTemporalTarget, utcParts, wallFields, temporalUnavailable, type TemporalKind, type TemporalTarget } from '../temporal';
import Socket from './socket';
import {
    hasTransactionSubscribers,
    nowMs,
    publishTransaction,
    type TransactionLifecycleAction,
} from '../diagnostics';
import type { QueueCallback, QueueEntry, WireResponse, FetchResult, InternalOptions, InternalQueryOptions, BatchCb, Quad, AcceptPacket, PrefetchedBatch } from './wire-types';
import type { BatchOptions, BatchResult, QueryParams, TransactionOptions, Isolation } from '../types';

export interface BlobHandle extends WireResponse {
    handle: number;
    oid: Quad;
}

export interface BatchCompletionState {
    statementHandle: number;
    recordCount: number;
    updateCounts: number[];
    detailedErrors: Array<{ recordNumber: number; error: Error }>;
    errorRecordNumbers: number[];
}

export interface ResolvedTextBlobInfo {
    row: number;
    column: string | number;
    value: string;
    meta?: Xsql.SQLVarBase;
    table?: string;
}

export type PendingTextBlobResolver = (transaction?: Transaction) => Promise<ResolvedTextBlobInfo>;

export interface AuxSocketInfo {
    family: number;
    port: number;
    host: string;
    /** Unix domain socket of the event channel (main connection over a socket) */
    path?: string;
}

export interface ParsedCryptKeys {
    plugins: string[];
    ivs: Record<string, Buffer>;
}

/**
 * The SRP plugin each server last accepted, per server and user (roadmap E2).
 * The client leads with Srp512; a server whose AuthServer list starts with
 * another SRP variant answers by switching plugins, which costs a round trip
 * on every new connection. Leading with the plugin the server accepted last
 * time skips it. Only SRP variants are kept, so a Legacy_Auth fallback never
 * makes the client send the DES hash first.
 */
const authPluginCache = new Map<string, string>();
const AUTH_PLUGIN_CACHE_MAX = 256;

function authPluginCacheKey(options: InternalOptions): string {
    return [options.socketPath || '', options.host || '', options.port || '',
        String(options.user || Const.DEFAULT_USER).toUpperCase()].join('\0');
}

/**
 * The auth plugins this connection accepts (roadmap E3): `options.authPlugins`
 * as canonical names, in order, or the default list. Throws on an unknown or
 * empty list, or on a `pluginName` the list leaves out.
 */
function resolveAuthPlugins(options: InternalOptions): string[] {
    var list: string[] = Const.AUTH_PLUGIN_LIST;
    if (options.authPlugins !== undefined && options.authPlugins !== null) {
        var raw = Array.isArray(options.authPlugins)
            ? options.authPlugins
            : String(options.authPlugins).split(/[\s,;]+/);
        list = [];
        for (var name of raw) {
            name = String(name).trim();
            if (!name) continue;
            var canonical = Const.AUTH_PLUGIN_LIST.find(function(p: string) { return p.toLowerCase() === name.toLowerCase(); });
            if (!canonical) {
                throw new Error('Unknown auth plugin \'' + name + '\' in authPlugins (supported: ' + Const.AUTH_PLUGIN_LIST.join(', ') + ')');
            }
            if (list.indexOf(canonical) === -1) list.push(canonical);
        }
        if (!list.length) {
            throw new Error('authPlugins must name at least one auth plugin');
        }
    }
    if (options.pluginName && list.indexOf(options.pluginName) === -1) {
        throw new Error('pluginName \'' + options.pluginName + '\' is not in authPlugins (' + list.join(', ') + ')');
    }
    return list;
}

function authPluginRefused(name: string, allowed: string[]): Error {
    return new Error('Server requires auth plugin ' + name + ', which authPlugins does not allow (' + allowed.join(', ') + ')');
}

var legacyAuthWarned = false;

/** Warn once per process when a login falls back to Legacy_Auth by default. */
function warnLegacyAuth(options: InternalOptions): void {
    if (legacyAuthWarned || options.authPlugins !== undefined || options.pluginName) return;
    legacyAuthWarned = true;
    process.emitWarning(
        'node-firebird logged in with Legacy_Auth (DES-based). It will be opt-in in 3.0: ' +
        'list it in the authPlugins option to keep using it, e.g. ' +
        'authPlugins: [\'Srp256\', \'Srp\', \'Legacy_Auth\'], or move the account to SRP.',
        { type: 'DeprecationWarning', code: 'FIREBIRD_LEGACY_AUTH' });
}

/** Let the next Legacy_Auth login warn again (tests). */
function resetLegacyAuthWarning(): void {
    legacyAuthWarned = false;
}

/** Forget every remembered auth plugin. */
function clearAuthPluginCache(): void {
    authPluginCache.clear();
}

const KNOWN_CRYPT_PLUGINS: Readonly<Record<string, string>> = Object.freeze({
    chacha64: 'ChaCha64',
    chacha: 'ChaCha',
    arc4: 'Arc4',
});

/**
 * Parse the server's crypt-keys clumplet buffer (ClumpletWriter::UnTagged:
 * [tag:u8][len:u8][bytes...]) returned in `op_response.buffer` after
 * `op_cont_auth` (or in `p_acpt_keys` of `op_accept_data`, #453).
 *
 * Clumplet tags (Firebird Remote::sendCryptKeys):
 *   0 (TAG_KEY_TYPE):        key type name (e.g. "Symmetric")
 *   1 (TAG_KEY_PLUGINS):     space/comma-separated plugin names
 *   3 (TAG_PLUGIN_SPECIFIC): "<PluginName>\0<IV bytes...>" (protocol 16+)
 */
function parseCryptKeys(keysInput: Buffer | string | undefined): ParsedCryptKeys {
    const result: ParsedCryptKeys = { plugins: [], ivs: {} };
    if (!keysInput || !keysInput.length) {
        return result;
    }
    if (typeof keysInput === 'string') {
        result.plugins = keysInput.split(/[\s,;]+/).filter(Boolean);
        return result;
    }
    if (keysInput[0] >= 0x20) {
        result.plugins = keysInput.toString('utf8').split(/[\s,;]+/).filter(Boolean);
        return result;
    }
    let pos = 0;
    let currentKeyType = 'Symmetric';
    while (pos + 2 <= keysInput.length) {
        const tag = keysInput[pos++];
        const len = keysInput[pos++];
        if (pos + len > keysInput.length) {
            break;
        }
        const val = keysInput.subarray(pos, pos + len);
        pos += len;
        if (tag === 0) {
            currentKeyType = val.toString('utf8');
        } else if (tag === 1 && currentKeyType === 'Symmetric') {
            const names = val.toString('utf8').split(/[\s,;]+/).filter(Boolean);
            for (let i = 0; i < names.length; i++) {
                result.plugins.push(names[i]);
            }
        } else if (tag === 3 && currentKeyType === 'Symmetric') {
            const nul = val.indexOf(0);
            if (nul > 0) {
                const pName = val.subarray(0, nul).toString('utf8').toLowerCase();
                result.ivs[pName] = Buffer.from(val.subarray(nul + 1));
            }
        }
    }
    return result;
}

function parseValueIfJson(value: unknown, options: InternalOptions | null | undefined): unknown {
    if (options && options.jsonAsObject && typeof value === 'string' && (value.startsWith('{') || value.startsWith('['))) {
        try {
            return JSON.parse(value);
        } catch (e) {
            // Ignore parse error and keep as string
        }
    }
    return value;
}

/**
 * Resolve the prepared-statement cache limit from the connection options:
 * `statementCacheSize` (new), or the legacy `cacheQuery`/`maxCachedQuery`
 * pair (which had no eviction; it now gets a bounded LRU). 0 = disabled.
 */
function statementCacheLimit(options: InternalOptions): number {
    const size = options && options.statementCacheSize;
    if (size && size > 0) {
        return Math.floor(size);
    }
    if (options && options.cacheQuery) {
        const legacy = options.maxCachedQuery;
        return legacy && legacy > 0 ? Math.floor(legacy) : 100;
    }
    return 0;
}

// SQL type-code names live in xsqlvar.ts alongside the descriptors
const SQL_TYPE_NAMES = Xsql.SQL_TYPE_NAMES;

/**
 * Build the wire parameter for a text value in the CONNECTION charset:
 * plain SQLParamString for UTF-8 connections, pre-encoded bytes for
 * everything else — SQLParamString hardwires utf8, which corrupted
 * writes on latin1/codepage connections (issues #319/#301).
 */
function textParam(options: InternalOptions, value: string) {
    const codec = Xsql.resolveTextCodec(options);
    const enc = Xsql.resolveTextEncoding(options);
    if (!codec && enc === 'utf8') {
        return new Xsql.SQLParamString(value);
    }
    return new Xsql.SQLParamBuffer(Xsql.encodeConnectionText(options, value));
}

/**
 * Run the user's typeCast hook (options.typeCast) for one column value.
 * The hook receives the column metadata and a next() returning the value
 * the driver would produce by default (after blobAsText/jsonAsObject);
 * whatever it returns becomes the value in the row. Rows may be decoded
 * more than once when a response spans TCP packets, so the hook must be
 * a pure function of its inputs.
 */
function applyTypeCast(options: InternalOptions, meta: Partial<Xsql.SQLVarBase>, defaultValue: unknown): unknown {
    const typeCast = options && options.typeCast;
    if (typeof typeCast !== 'function') {
        return defaultValue;
    }
    const column = Xsql.describeField(meta);
    // A hook exception must never escape into the row-decode loop: there it
    // would be mistaken for an incomplete packet and desync the response
    // queue (the same failure mode as issue #341). Fall back to the default
    // value instead and tell the user.
    try {
        return typeCast(column, function () { return defaultValue; });
    } catch (err) {
        console.warn('[node-firebird] typeCast hook threw for column "%s" (%s): %s — using default value',
            column.alias || column.field, column.typeName, (err as Error) && (err as Error).message);
        return defaultValue;
    }
}

/***************************************
 *
 *   Connection
 *
 ***************************************/

const LOCK_TYPES: Record<string, number> = {
    shared: Const.isc_tpb_shared,
    protected: Const.isc_tpb_protected,
    exclusive: Const.isc_tpb_exclusive,
};

/**
 * SQL RESERVING as TPB items: lock_read/lock_write with the table name,
 * then (Firebird 6) lock_table_schema with its schema, then the lock type.
 */
function addTableReservations(blr: BlrWriter, reserving: TransactionOptions['reserving']): void {
    if (!reserving)
        return;
    for (var i = 0; i < reserving.length; i++) {
        var r = reserving[i];
        if (!r || typeof r.table !== 'string' || r.table === '')
            throw new TypeError('reserving[' + i + '].table must be a table name');
        var mode = r.mode || 'read';
        if (mode !== 'read' && mode !== 'write')
            throw new TypeError("reserving[" + i + "].mode must be 'read' or 'write'");
        var lock = LOCK_TYPES[r.lock || 'shared'];
        if (lock === undefined)
            throw new TypeError("reserving[" + i + "].lock must be 'shared', 'protected' or 'exclusive'");
        blr.addString(mode === 'write' ? Const.isc_tpb_lock_write : Const.isc_tpb_lock_read, r.table, Const.DEFAULT_ENCODING);
        if (r.schema)
            blr.addString(Const.isc_tpb_lock_table_schema, r.schema, Const.DEFAULT_ENCODING);
        blr.addByte(lock);
    }
}

class Connection {
    static decodeResponse: typeof decodeResponse;
    static fetch_blob_async_transaction: typeof fetch_blob_async_transaction;
    static fetch_blob_async: typeof fetch_blob_async;
    static joinBlobSegments: typeof joinBlobSegments;
    static parseValueIfJson: typeof parseValueIfJson;
    static describe: typeof describe;
    static doSynchronousLoop: typeof doSynchronousLoop;
    static parseCryptKeys: typeof parseCryptKeys;
    static clearAuthPluginCache: typeof clearAuthPluginCache;
    static resetLegacyAuthWarning: typeof resetLegacyAuthWarning;

    db: Database;
    svc: ServiceManager | undefined;
    options: InternalOptions;
    /** protocol negotiation result (op_accept / op_cond_accept / op_accept_data);
     *  populated during the connect/attach handshake */
    accept!: AcceptPacket;
    error: (Error & { code?: string }) | undefined;
    dbhandle: number | undefined;
    svchandle: number | undefined;
    clientKeys: srp.KeyPair | undefined;
    serverKeys: { salt: string; public: bigint; pluginName: string } | undefined;

    _msg: XdrWriter;
    _blr: BlrWriter;
    /** response queue: one entry per expected server response (see wire-types) */
    _queue: QueueEntry[];
    _pending: string[];
    _socket: Socket;
    /** partially received packet buffered between 'data' events */
    _xdr: XdrReader | undefined;
    _isOpened: boolean;
    _isClosed: boolean;
    _isDetach: boolean;
    _isUsed: boolean;
    _pooled: boolean;
    _lowercase_keys: boolean | undefined;
    _detachTimeout: NodeJS.Timeout | undefined;
    _detachCallback: Callback<WireResponse> | SimpleCallback | undefined;
    _detachAuto: boolean | undefined;
    _retry_connection_id: NodeJS.Timeout | undefined;
    _retry_connection_interval: number;
    _statementCacheSize: number;
    _statementCache: Map<string, Statement> | null;
    _messageFile: string;
    /** fb_info_features of this attachment (fb_feature_* bytes), once probed */
    _features?: number[];
    _featuresWaiters?: ((features: number[]) => void)[];
    _authStartTime: number | undefined;
    /** Auth plugin named in the last op_connect (for tests and debugging). */
    _offeredAuthPlugin: string | undefined;
    /** Auth plugins this connection accepts (`authPlugins`, resolved). */
    _authPlugins: string[] | undefined;
    _pendingAccept: AcceptPacket | undefined;
    /** Why wire encryption was skipped although the server offered it (#492). */
    _wireCryptNote: string | undefined;
    _inlineBlobs: Map<string, Buffer> | undefined;
    _socketTimeout: number;
    _watchdogTimer: NodeJS.Timeout | null;

    constructor(host: string, port: number, callback: SimpleCallback | undefined, options: InternalOptions, db?: Database, svc?: ServiceManager) {
        var self = this;
        // db is absent for service-manager connections; the wire core only
        // touches it on database attachments, where it is always set
        this.db = db!;
        this.svc = svc
        this._msg = new XdrWriter(32);
        this._blr = new BlrWriter(32);
        this._queue = [];
        this._detachTimeout;
        this._detachCallback;
        this._detachAuto;
        this._socket = new Socket(port, host,
            options.enableKeepAlive !== false,
            options.keepAliveInitialDelay,
            options.ipFamily,
            options.socketPath);
        this._pending = [];
        this._isOpened = false;
        this._isClosed = false;
        this._isDetach = false;
        this._isUsed = false;
        this._pooled = options.isPool||false;
        // Credentials may be absent (e.g. a traditional host:database
        // connection string) — apply the driver defaults once here, so every
        // auth path (op_connect CNCT block, SRP proof, legacy cont_auth) sees
        // the same values.
        if (options && !options.user) options.user = Const.DEFAULT_USER;
        if (options && !options.password) options.password = Const.DEFAULT_PASSWORD;
        if (options && options.blobChunkSize && options.blobChunkSize > 65535) options.blobChunkSize = 65535;
        if (options && options.blobReadChunkSize && options.blobReadChunkSize > 65535) options.blobReadChunkSize = 65535;
        this.options = options;
        this._socketTimeout = (options && options.socketTimeout && options.socketTimeout > 0) ? Math.floor(options.socketTimeout) : 0;
        this._watchdogTimer = null;
        this._bind_events(host, port, callback);
        this.error;
        this._retry_connection_id;
        this._retry_connection_interval = options.retryConnectionInterval || 1000;
        this._statementCacheSize = statementCacheLimit(options);
        this._statementCache = this._statementCacheSize > 0 ? new Map() : null;
        this._messageFile = options.messageFile || path.join(__dirname, 'firebird.msg');
    }


    /**
     * Take an idle prepared statement for `query` out of the cache, or null.
     * The statement leaves the cache while in use, so concurrent callers of
     * the same query never share a server-side cursor — they simply prepare
     * a fresh statement and the spare is dropped when released.
     */
    takeCachedStatement(query: string) {
        const cache = this._statementCache;
        if (!cache) {
            return null;
        }
        const statement = cache.get(query);
        if (!statement) {
            return null;
        }
        cache.delete(query);
        return statement;
    }

    /**
     * Return a statement after use. With the statement cache enabled the
     * statement goes back into the cache as most-recently-used (closing its
     * cursor but keeping the prepared handle), evicting the least-recently
     * used statement over the limit. Failed statements, DDL and spares for
     * an already-cached query are dropped instead.
     */
    releaseStatement(statement: Statement, callback?: QueueCallback) {
        const cache = this._statementCache;
        const cacheable = cache &&
            statement.query &&
            !statement._failed &&
            statement.type !== Const.isc_info_sql_stmt_ddl &&
            !cache.has(statement.query);

        if (!cacheable) {
            this.dropStatement(statement, callback);
            return;
        }

        cache!.set(statement.query, statement);
        while (cache!.size > this._statementCacheSize) {
            const oldestKey = cache!.keys().next().value!;
            const oldest = cache!.get(oldestKey)!;
            cache!.delete(oldestKey);
            this.dropStatement(oldest, undefined);
        }
        this.closeStatement(statement, callback);
    }


    _clearWatchdog() {
        if (this._watchdogTimer) {
            clearTimeout(this._watchdogTimer);
            this._watchdogTimer = null;
        }
    }

    /**
     * Effective watchdog timeout (in ms) for the oldest non-deferred request
     * currently awaiting a server response, or 0 when no request is in flight
     * or no timeout is configured.
     */
    _activeTimeoutMs(): number {
        for (var i = 0; i < this._queue.length; i++) {
            var entry = this._queue[i];
            if (entry !== undefined) {
                if (entry._timeoutMs && entry._timeoutMs > 0) {
                    return this._socketTimeout > 0
                        ? Math.min(this._socketTimeout, entry._timeoutMs)
                        : entry._timeoutMs;
                }
                return this._socketTimeout;
            }
        }
        return 0;
    }

    /**
     * Arm, reset, or clear the client-side request watchdog timer. Called
     * when a non-deferred request is queued and whenever socket bytes arrive.
     */
    _refreshWatchdog() {
        this._clearWatchdog();
        if (this._isClosed) {
            return;
        }
        var timeoutMs = this._activeTimeoutMs();
        if (!timeoutMs || timeoutMs <= 0) {
            return;
        }
        var self = this;
        this._watchdogTimer = setTimeout(function () {
            self._watchdogTimer = null;
            if (self._isClosed || self._activeTimeoutMs() <= 0) {
                return;
            }
            var err: Error & { code?: string } = new Error('Socket timeout after ' + timeoutMs + 'ms');
            err.code = 'ETIMEDOUT';
            self.error = err;
            self._isClosed = true;
            self._emitError(err);
            self._rejectPending(err);
            if (self._socket) {
                self._socket.destroy();
            }
        }, timeoutMs);
        if (this._watchdogTimer && typeof this._watchdogTimer.unref === 'function') {
            this._watchdogTimer.unref();
        }
    }

    // Reject every request that is still awaiting a server response (e.g. a
    // transaction.commit() sent right before the server went away) instead of
    // leaving its callback to hang forever. Requests already in flight cannot
    // be transparently resumed on a reconnect: a fresh attach() hands out new
    // transaction/statement handles, so nothing the server sends back could
    // ever match a callback queued against the old connection.
    _rejectPending(err: Error) {
        this._clearWatchdog();
        var queue = this._queue;
        this._queue = [];
        this._pending = [];

        for (var i = 0; i < queue.length; i++) {
            doError(err, queue[i]);
        }
    }


    /**
     * Deliver a connection-level error to 'error' listeners — and ONLY to
     * listeners. Emitting an unlistened 'error' makes Node throw the error
     * object as an uncaught exception; for errors that originate in
     * background contexts (the reconnect timer, socket-level failures whose
     * operations are separately rejected via _rejectPending) that crashes
     * the process — or, under a test runner, fails whatever unrelated test
     * happens to be running. The failing operations themselves always
     * still receive their error through their own callbacks.
     */
    _emitError(err: Error) {
        if (this.db && typeof this.db.listenerCount === 'function' && this.db.listenerCount('error') > 0) {
            this.db.emit('error', err);
        } else if (process.env.FIREBIRD_DEBUG) {
            console.warn('[fb-debug] connection error (no error listener):', err && err.message);
        }
    }


    _bind_events(host: string, port: number, callback: SimpleCallback | undefined) {

        var self = this;
        var connectCallback = callback;
        function invokeConnectCallback(err?: Error | null) {
            if (!connectCallback) return;
            var cb = connectCallback;
            connectCallback = undefined;
            cb(err);
        }

        self._socket.on('close', function() {

            if (!self._isOpened) {
                return;
            }

            self._isOpened = false;
            self._isClosed = true;

            var lostError = self.error || new Error('Connection to Firebird server was lost.');

            // The attachment is gone, so is its shared aux event connection:
            // fail the managers still using it, then close the socket.
            var eventConnection = self.db && self.db._eventConnection;
            if (eventConnection) {
                self.db._eventConnection = null;
                eventConnection._failChannels(lostError);
                eventConnection.shutdown();
            }

            if (self._detachTimeout) {
                clearTimeout(self._detachTimeout);
                self._detachTimeout = undefined;
            }
            var autoDetachCb = self._detachAuto ? self._detachCallback : undefined;
            self._detachAuto = false;
            self._detachCallback = undefined;

            if (!self.db) {
                self._rejectPending(lostError);
                invokeConnectCallback(self.error);
                return;
            }

            self._rejectPending(lostError);
            if (autoDetachCb) {
                autoDetachCb(lostError);
            }

            // If detach was requested (#452), if a pending initial
            // attach/create callback marked the connection detached on error
            // (#448), or if this is a pooled connection (where the pool owns
            // recovery), do not start the automatic background reconnect.
            if (self._isDetach || (self.options && self.options.isPool)) {
                return;
            }

            self._retry_connection_id = setTimeout(function() {
                // credential functions are called again: they may have rotated
                resolveCredentials(self.options, function(credErr, options) {
                    if (credErr || !options) {
                        self._emitError(credErr!);
                        return;
                    }
                    self._socket.removeAllListeners();
                    // transiently null while the replacement Connection is built
                    // (restored by the Object.assign(self, ctx) below)
                    self._socket = null!;
                    var ctx = new Connection(host, port, function(_err?: Error | null) {
                        ctx.connect(options, function(err?: Error | null) {

                            if (err) {
                                self._emitError(err);
                                return;
                            }

                            ctx.attach(options, function(err?: Error | null) {

                                if (err) {
                                    self._emitError(err);
                                    return;
                                }

                                self.db.emit('reconnect');

                            }, self.db);
                        });

                        Object.assign(self, ctx);

                    }, options, self.db);
                }, true);
            }, self._retry_connection_interval);

        });
    
        self._socket.on('error', function(e: Error) {

            self.error = e;

            // listeners only (_emitError): the affected operations get their
            // errors via the close handler's _rejectPending — an unlistened
            // socket error must not become an uncaught exception
            self._emitError(e);
    
            invokeConnectCallback(e);
    
        });
    
        self._socket.on('connect', function() {
            self._isClosed = false;
            self._isOpened = true;
            invokeConnectCallback();
        });
    
        // Packet reassembly (roadmap A1). When a response runs past the end
        // of the received bytes, the unconsumed tail is kept on self._xdr
        // together with a lower bound on the bytes the packet still needs
        // (a length-prefixed opaque announces its full size). Chunks arriving
        // below that bound are only queued, and the buffer is flattened once
        // when it is reached, instead of a Buffer.concat and a fresh decode
        // attempt on every TCP chunk (O(N^2) for large BLOB segments). Fetch
        // responses additionally resume at the row they stopped at (see
        // decodeResponse), so the kept tail is at most one row long.
        var pendingChunks: Buffer[] = [];
        var pendingBytes = 0;
        var pendingNeed = 0;

        self._socket.on('data', function (data: Buffer) {
            var xdr: XdrReader;
            var saved = self._xdr;
            var hadSavedBuffer = Boolean(saved);

            if (!saved) {
                xdr = new XdrReader(data);
            } else {
                pendingChunks.push(data);
                pendingBytes += data.length;
                if (saved.buffer.length + pendingBytes < pendingNeed) {
                    self._refreshWatchdog();
                    return;
                }
                pendingChunks.unshift(saved.buffer);
                saved.buffer = Buffer.concat(pendingChunks, saved.buffer.length + pendingBytes);
                saved.pos = 0;
                pendingChunks = [];
                pendingBytes = 0;
                pendingNeed = 0;
                // keep the reader: a suspended fetch decode resumes from it
                xdr = saved;
                delete (self._xdr);
            }

            if (process.env.FIREBIRD_DEBUG) {
                console.log('[fb-debug] data event: bytes=%d queue=%d pending=%d xdr.pos=%d savedBuf=%s',
                    xdr.buffer.length, self._queue.length, self._pending.length, xdr.pos, hadSavedBuffer);
            }
    
            while (xdr.pos < xdr.buffer.length) {
                var cb = self._queue[0], pos = xdr.pos;
                var lazySnapshot = cb ? cb.lazy_count : undefined;
    
                decodeResponse(xdr, cb, self, self._lowercase_keys, function (err, obj) {
    
                    if (err) {
                        // A suspended fetch decode keeps only the bytes from its
                        // row checkpoint on; any other packet restarts at its
                        // opcode. A read that ran past the end of the buffer
                        // (an opaque's announced length) tells how many bytes
                        // the packet needs at least before a retry can succeed.
                        var cut = xdr.fcheckpoint !== undefined ? xdr.fcheckpoint : pos;
                        pendingNeed = Math.max(xdr.pos, xdr.buffer.length + 1) - cut;

                        if (err instanceof RangeError) {
                            // Genuinely incomplete packet – buffer the remaining bytes
                            // and wait for the next 'data' event to reassemble.
                            xdr.buffer = xdr.buffer.subarray(cut);
                            xdr.pos = 0;
                            self._xdr = xdr;

                            if (process.env.FIREBIRD_DEBUG) {
                                console.log('[fb-debug] incomplete packet: saved %d bytes at pos=%d need=%d resume=%s queue=%d',
                                    xdr.buffer.length, cut, pendingNeed, xdr.fresume || '-', self._queue.length);
                            }

                            // Restore lazy_count to its value before this (failed)
                            // decode attempt. Forcing lazy_count = 2 here made the
                            // decoder expect a second op_response that never arrives
                            // whenever a single large response (e.g. op_get_segment
                            // with a big buffer) spans multiple TCP packets.
                            if (cb) {
                                if (lazySnapshot === undefined) {
                                    delete cb.lazy_count;
                                } else {
                                    cb.lazy_count = lazySnapshot;
                                }
                            }
                        } else {
                            // Any other error (truly unknown opcode not handled above).
                            // Save the buffer so it can be retried, but log a warning.
                            if (process.env.FIREBIRD_DEBUG) {
                                console.warn(`[fb-debug] unhandled protocol error: ${err.message} pos=${pos} bytes=${xdr.buffer.length} queue=${self._queue.length}`);
                            }
                            xdr.buffer = xdr.buffer.subarray(cut);
                            xdr.pos = 0;
                            self._xdr = xdr;
                        }
                        return;
                    }
    
                    // remove the op flag, needed for partial packet
                    if (xdr.r) {
                        delete (xdr.r);
                    }

                    // op_event / op_response_piggyback received on the main connection:
                    // data has been consumed by decodeResponse but it does not belong to
                    // any queued request – do NOT shift the queue or invoke any pending
                    // callback.
                    if (obj && obj._isOpEvent) {
                        if (process.env.FIREBIRD_DEBUG) {
                            console.log('[fb-debug] async opcode consumed (ignored): queue=%d xdr.pos=%d remaining=%d',
                                self._queue.length, xdr.pos, xdr.buffer.length - xdr.pos);
                        }
                        return;
                    }
    
                    self._queue.shift();
                    self._pending.shift();
    
                    if (process.env.FIREBIRD_DEBUG) {
                        console.log('[fb-debug] response dispatched: queue remaining=%d pending remaining=%d xdr.pos=%d',
                            self._queue.length, self._pending.length, xdr.pos);
                    }

                    // Surface isc_arg_warning entries (parsed since 2.10.0 but
                    // dropped here): resolve their message text and emit them on
                    // the Database on the next tick, so a listener registered
                    // inside this very response's callback (e.g. right after
                    // attach) still receives them.
                    if (obj && obj.warnings && obj.warnings.length && self.db && typeof self.db.emit === 'function') {
                        const warnings = obj.warnings;
                        for (const w of warnings) {
                            if (w.message === undefined) {
                                w.message = lookupMessages([w]);
                                if (!hasMessage(w.gdscode)) {
                                    // codes newer than the bundled firebird.msg:
                                    // still say something actionable
                                    w.message = 'Firebird warning ' + w.gdscode +
                                        (w.params && w.params.length ? ': ' + w.params.join(', ') : '');
                                }
                            }
                        }
                        process.nextTick(function () {
                            for (const w of warnings) {
                                self.db.emit('warning', w);
                            }
                        });
                    }

                    if (obj && obj.status) {
                        obj.message = lookupMessages(obj.status);
                    }

                    // The response is fully consumed and dequeued at this
                    // point, so an exception from the result callback chain
                    // (user code) must not reach the packet handling: a
                    // RangeError would be taken for an incomplete packet
                    // (hanging the connection), anything else would abandon
                    // the rest of this buffer. Keep decoding and rethrow it
                    // asynchronously instead.
                    try {
                        doCallback(obj, cb);
                    } catch (callbackErr) {
                        process.nextTick(function () {
                            throw callbackErr;
                        });
                    }

                });
    
                if (xdr.pos === 0) {
                    break;
                }
            }

            self._refreshWatchdog();
    
            if (!self._detachAuto || self._pending.length !== 0) {
                return;
            }
    
            clearTimeout(self._detachTimeout);
            self._detachTimeout = setTimeout(function () {
                self.db.detach(self._detachCallback);
                self._detachAuto = false;
            }, 100);
    
        });
    }


    disconnect() {
        this._clearWatchdog();
        this._socket.end();
    }


    /**
     * When encryption was skipped for want of a cipher (#492) and the server
     * then refuses the unencrypted attach, say so in its error.
     */
    _annotateCryptError(err: Error): Error {
        // isc_wirecrypt_incompatible, isc_miss_wirecrypt, isc_wirecrypt_key,
        // isc_wirecrypt_plugin (335545064..335545067)
        var code = (err as FbError).gdscode;
        if (this._wireCryptNote && typeof code === 'number' && code >= 335545064 && code <= 335545067 &&
            typeof err.message === 'string' && err.message.indexOf(this._wireCryptNote) === -1) {
            err.message += ' (' + this._wireCryptNote + ')';
        }
        return err;
    }


    /**
     * Round-trip liveness probe (`op_ping` on Protocol 13+ / Firebird 3.0+,
     * falling back to a 1-byte `op_info_database` on Protocol 10–12).
     * Optional `timeout` (ms) bounds how long this ping waits for a reply
     * even when connection-level `socketTimeout` is not set.
     */
    ping(timeout?: number | SimpleCallback, callback?: SimpleCallback) {
        if (typeof timeout === 'function') {
            callback = timeout;
            timeout = undefined;
        }

        if (this._isClosed)
            return this.throwClosed(callback);

        this._pending.push('ping');

        var msg = this._msg;
        msg.pos = 0;

        if (this.accept && this.accept.protocolVersion >= Const.PROTOCOL_VERSION13) {
            msg.addInt(Const.op_ping);
        } else {
            var blr = this._blr;
            blr.pos = 0;
            blr.addBytes([Const.isc_info_end]);

            msg.addInt(Const.op_info_database);
            msg.addInt(this.dbhandle || 0);
            msg.addInt(0); // incarnation
            msg.addBlr(blr);
            msg.addInt(64); // buffer_length
        }

        var qcb: QueueCallback = function (err?: Error | null) {
            if (callback)
                callback(err);
        };
        if (typeof timeout === 'number' && timeout > 0) {
            qcb._timeoutMs = Math.floor(timeout);
        }

        this._queueEvent(qcb);
    }





    sendOpContAuth(authData: string, authDataEnc: BufferEncoding, pluginName: string) {
        var msg = this._msg;
        msg.pos = 0;
    
        msg.addInt(Const.op_cont_auth);
        msg.addString(authData, authDataEnc);
        msg.addString(pluginName, Const.DEFAULT_ENCODING)
        msg.addString((this._authPlugins || Const.AUTH_PLUGIN_LIST).join(','), Const.DEFAULT_ENCODING);
        // msg.addInt(0); // p_list
        msg.addInt(0); // keys
    
        this._socket.write(msg.getData());
    }


    sendOpCrypt(encryptPlugin: string) {
        var msg = this._msg;
        msg.pos = 0;

        msg.addInt(Const.op_crypt);
        msg.addString(encryptPlugin || 'Arc4', Const.DEFAULT_ENCODING);
        msg.addString('Symmetric', Const.DEFAULT_ENCODING);

        this._socket.write(msg.getData());
    }


    sendOpCryptKeyCallback(pluginData: BlrWriter) {
        var msg = this._msg;
        msg.pos = 0;

        msg.addInt(Const.op_crypt_key_callback);
        msg.addBlr(pluginData); // Send the callback response data as a buffer

        this._socket.write(msg.getData());
    }


    /**
     * Send an out-of-band op_cancel packet (protocol 12+ / Firebird 2.5+).
     * The server reads it asynchronously while an operation is executing and
     * makes that operation fail with isc_cancelled (GDSCode.CANCELLED); the
     * op_cancel packet itself has no response, so nothing is queued here.
     */
    cancelOperation(kind?: number | SimpleCallback, callback?: SimpleCallback) {
        if (typeof kind === 'function') {
            callback = kind;
            kind = undefined;
        }
        kind = kind || Const.fb_cancel_raise;

        if (this._isClosed)
            return this.throwClosed(callback);

        if (!this.accept || this.accept.protocolVersion < Const.PROTOCOL_VERSION12) {
            doError(new Error('Query cancellation requires protocol 12+ (Firebird 2.5 or newer)'), callback);
            return;
        }

        var msg = this._msg;
        msg.pos = 0;
        msg.addInt(Const.op_cancel);
        msg.addInt(kind);
        this._socket.write(msg.getData());

        if (callback)
            callback();
    }


    /** Write a prebuilt packet and queue its response callback. */
    _queueEventBuffer(buffer: Buffer, callback: QueueCallback | undefined) {
        if (this._isClosed) {
            if (callback)
                callback(new Error('Connection is closed.'));
            return;
        }

        this._socket.write(buffer);
        this._queue.push(callback);
        this._refreshWatchdog();
    }


    _queueEvent(callback: QueueCallback | undefined, defer = false) {
        var self = this;
    
        if (self._isClosed) {
            if (callback)
                callback(new Error('Connection is closed.'));
            return;
        }
    
        const canDefer = defer && this.accept.protocolVersion >= Const.PROTOCOL_VERSION11;
    
        self._socket.write(self._msg.getData(), canDefer);
        if (canDefer) {
            // A deferred packet sits in the socket buffer until the next
            // non-deferred write flushes it, but the server still answers it
            // with its own op_response (delivered along with that next
            // exchange). Queue a placeholder to consume that response —
            // otherwise the queue pairs it with the NEXT request and every
            // later response is off by one. The op itself is fire-and-forget,
            // so complete the caller right away.
            self._queue.push(undefined);
            if (callback)
                callback();
        } else {
            self._queue.push(callback);
            self._refreshWatchdog();
        }
    }


    connect(options: InternalOptions, callback: Callback<AcceptPacket> | undefined) {
        var allowed: string[];
        try {
            allowed = resolveAuthPlugins(options);
        } catch (e) {
            doError(e as Error, callback);
            return;
        }
        this._authPlugins = allowed;
        var cacheKey = authPluginCacheKey(options);
        var cached = authPluginCache.get(cacheKey);
        var pluginName = options.pluginName ||
            (cached && allowed.indexOf(cached) !== -1 ? cached : undefined) ||
            allowed[0];
        this._offeredAuthPlugin = pluginName;
        var msg = this._msg;
        var blr = this._blr;
    
        this._pending.push('connect');
        this._authStartTime = Date.now();
    
        msg.pos = 0;
        blr.pos = 0;
    
        blr.addString(Const.CNCT_login, options.user!, Const.DEFAULT_ENCODING);
        blr.addString(Const.CNCT_plugin_name, pluginName, Const.DEFAULT_ENCODING);
        blr.addString(Const.CNCT_plugin_list, allowed.join(','), Const.DEFAULT_ENCODING);
    
        var specificData = '';
        if (Const.AUTH_PLUGIN_SRP_LIST.indexOf(pluginName) > -1) {
            const _t0 = Date.now();
            this.clientKeys = srp.clientSeed();
            if (process.env.FIREBIRD_DEBUG) {
                console.log('[fb-debug] srp.clientSeed: %dms', Date.now() - _t0);
            }
            specificData = this.clientKeys.public.toString(16);
            blr.addMultiblockPart(Const.CNCT_specific_data, specificData, Const.DEFAULT_ENCODING);
        } else if (pluginName === Const.AUTH_PLUGIN_LEGACY) {
            specificData = crypt.crypt(options.password!, Const.LEGACY_AUTH_SALT).substring(2);
            blr.addMultiblockPart(Const.CNCT_specific_data, specificData, Const.DEFAULT_ENCODING);
        } else {
            doError(new Error('Invalide auth plugin \'' + pluginName + '\''), callback);
            return;
        }
        blr.addBytes([Const.CNCT_client_crypt, 4, options.wireCrypt !== undefined ? options.wireCrypt : Const.WIRE_CRYPT_ENABLE, 0, 0, 0]);
        blr.addString(Const.CNCT_user, os.userInfo().username || 'Unknown', Const.DEFAULT_ENCODING);
        blr.addString(Const.CNCT_host, os.hostname(), Const.DEFAULT_ENCODING);
        blr.addBytes([Const.CNCT_user_verification, 0]);
    
        msg.addInt(Const.op_connect);
        msg.addInt(Const.op_attach);
        msg.addInt(Const.CONNECT_VERSION3);
        msg.addInt(Const.ARCHITECTURE_GENERIC);
        // A Services API attach may give no database: send the service name,
        // as fbclient does, instead of failing on an undefined path.
        msg.addString(options.database || options.filename ||
            (options.manager ? Const.DEFAULT_SVC_NAME : ''), Const.DEFAULT_ENCODING);
        // Send the full list by default. Servers parse every entry and ignore
        // versions they do not know (verified back to Firebird 2.5), so the
        // list length itself is harmless; the option remains as an escape
        // hatch to cap negotiation at an older protocol.
        var maxProtocols = options.maxNegotiatedProtocols !== undefined ? options.maxNegotiatedProtocols : Const.SUPPORTED_PROTOCOL.length;
        var protocolsToSend = Const.SUPPORTED_PROTOCOL;
        if (protocolsToSend.length > maxProtocols) {
            // keep the FIRST N entries: the list is ordered oldest→newest, so
            // capping the count caps the newest protocol offered (e.g. 10 =
            // stop at protocol 19, the documented pre-Firebird-6 behavior)
            protocolsToSend = protocolsToSend.slice(0, maxProtocols);
        }

        msg.addInt(protocolsToSend.length);  // Count of Protocol version understood count.
        msg.addBlr(this._blr);
    
        for (var protocol of protocolsToSend) {
            msg.addInt(protocol[0]); // Version
            msg.addInt(protocol[1]); // Architecture
            msg.addInt(protocol[2]); // Min type
            if (protocol[0] >= Const.PROTOCOL_VERSION13 && options.wireCompression) {
                msg.addInt(protocol[3] | Const.pflag_compress); // Max type with compress flag
            } else {
                msg.addInt(protocol[3]); // Max type
            }
            msg.addInt(protocol[4]); // Preference weight
        }
    
        var self = this;
        function cb(err?: Error | null, ret?: AcceptPacket) {
            if (err) {
                doError(err, callback);
                return;
            }

            // Check for pending accept from op_cond_accept flow: preserve the
            // crypt-keys clumplet buffer returned in the final op_response
            // (p_resp_data) to op_cont_auth (#453).
            if (self._pendingAccept) {
                if (ret && ret.buffer && ret.buffer.length) {
                    self._pendingAccept.keys = ret.buffer;
                } else if (ret && ret.keys && ret.keys.length) {
                    self._pendingAccept.keys = ret.keys;
                }
                ret = self._pendingAccept;
                delete self._pendingAccept;
            }

            // Before protocol 13 (Firebird 2.5 and older) the server takes the
            // password in the DPB, DES-hashed or in clear: Legacy_Auth.
            var legacyLogin = !!ret && (ret.pluginName === Const.AUTH_PLUGIN_LEGACY ||
                ret.protocolVersion < Const.PROTOCOL_VERSION13);
            if (legacyLogin && allowed.indexOf(Const.AUTH_PLUGIN_LEGACY) === -1) {
                doError(authPluginRefused(Const.AUTH_PLUGIN_LEGACY, allowed), callback);
                return;
            }
            if (legacyLogin) {
                warnLegacyAuth(options);
            }

            self.accept = ret!;

            if (!options.pluginName && ret && Const.AUTH_PLUGIN_SRP_LIST.indexOf(ret.pluginName) !== -1) {
                authPluginCache.delete(cacheKey);
                if (authPluginCache.size >= AUTH_PLUGIN_CACHE_MAX) {
                    authPluginCache.delete(authPluginCache.keys().next().value!);
                }
                authPluginCache.set(cacheKey, ret.pluginName);
            }

            // Wire encryption: send op_crypt if SRP session key is available
            if (ret && ret.sessionKey && ret.protocolVersion >= Const.PROTOCOL_VERSION13 &&
                options.wireCrypt !== Const.WIRE_CRYPT_DISABLE) {
                var padLen = 40;
                var keyBuf = Buffer.from(ret.sessionKey.toString(16).padStart(padLen, '0'), 'hex');
                var parsedKeys = parseCryptKeys(ret.keys);
                var serverPluginsLower = parsedKeys.plugins.map(function(s: string) { return s.toLowerCase(); });

                var explicitPlugin = options.wireCryptPlugin;
                var candidates: string[];
                if (explicitPlugin !== undefined && explicitPlugin !== null && explicitPlugin !== '') {
                    var rawList = Array.isArray(explicitPlugin)
                        ? explicitPlugin
                        : String(explicitPlugin).split(/[\s,;]+/);
                    candidates = rawList.map(function(s: string) { return String(s).trim().toLowerCase(); }).filter(Boolean);
                    for (var ci = 0; ci < candidates.length; ci++) {
                        if (!KNOWN_CRYPT_PLUGINS[candidates[ci]]) {
                            doError(new Error('Unsupported wire encryption plugin: ' + rawList[ci]), callback);
                            return;
                        }
                    }
                } else {
                    candidates = ['chacha64', 'chacha', 'arc4'];
                }

                var selectedPlugin: string | null = null;
                var selectedIv: Buffer | undefined;
                // ChaCha/ChaCha64 need crypto's chacha20, which Bun lacks
                // (#492): leave them out before op_crypt is sent, so a
                // server that also offers Arc4 is met with Arc4.
                var chachaOk = Socket.chachaAvailable();
                self._wireCryptNote = undefined;
                var noChaCha: string[] = [];

                for (var i = 0; i < candidates.length; i++) {
                    var cand = candidates[i];
                    if (serverPluginsLower.indexOf(cand) === -1) {
                        continue;
                    }
                    if (!chachaOk && (cand === 'chacha64' || cand === 'chacha')) {
                        noChaCha.push(KNOWN_CRYPT_PLUGINS[cand]);
                        continue;
                    }
                    if (cand === 'chacha64') {
                        var iv64 = parsedKeys.ivs.chacha64;
                        if (!iv64 || iv64.length < 8) {
                            continue;
                        }
                        selectedPlugin = KNOWN_CRYPT_PLUGINS[cand];
                        selectedIv = iv64;
                        break;
                    }
                    if (cand === 'chacha') {
                        var iv96 = parsedKeys.ivs.chacha;
                        if (!iv96 || iv96.length < 12) {
                            continue;
                        }
                        selectedPlugin = KNOWN_CRYPT_PLUGINS[cand];
                        selectedIv = iv96;
                        break;
                    }
                    selectedPlugin = KNOWN_CRYPT_PLUGINS[cand];
                    break;
                }

                if (!selectedPlugin) {
                    var cryptRequired = options.wireCrypt === Const.WIRE_CRYPT_REQUIRED ||
                        (explicitPlugin !== undefined && explicitPlugin !== null && explicitPlugin !== '');
                    var offeredDesc = parsedKeys.plugins.length ? parsedKeys.plugins.join(', ') : 'none';
                    var noChaChaMsg = noChaCha.length
                        ? 'Wire encryption plugin ' + noChaCha.join(', ') +
                            ' needs the chacha20 cipher, which this runtime\'s crypto module does not provide' +
                            ' (server offered: ' + offeredDesc + ')'
                        : undefined;
                    if (cryptRequired && noChaChaMsg) {
                        doError(new Error(noChaChaMsg), callback);
                        return;
                    }
                    // Not required: go on unencrypted, as with a server that
                    // offers no usable plugin; should the server then insist
                    // on encryption, its attach error says why.
                    self._wireCryptNote = noChaChaMsg;
                    if (cryptRequired) {
                        var reqDesc = candidates.map(function(c) { return KNOWN_CRYPT_PLUGINS[c] || c; }).join(', ');
                        doError(new Error(
                            'Wire encryption plugin not supported by server (requested: ' + reqDesc +
                            ', server offered: ' + offeredDesc + ')'
                        ), callback);
                        return;
                    }
                    if (callback)
                        callback(undefined, ret);
                    return;
                }

                // Build the ciphers first: a failure (a cipher this runtime
                // cannot create) then fails the attach through its callback,
                // before op_crypt, instead of throwing out of the response
                // handler and ending the process (#492).
                var ciphers: { encrypt: any; decrypt: any };
                try {
                    ciphers = Socket.createCiphers(keyBuf, selectedPlugin, selectedIv);
                } catch (cipherErr) {
                    doError(new Error('Cannot enable wire encryption plugin ' + selectedPlugin + ': ' +
                        ((cipherErr as Error) && (cipherErr as Error).message || String(cipherErr))), callback);
                    return;
                }
                // Send op_crypt in plaintext; the server immediately switches
                // its stream to the chosen cipher before sending op_response,
                // so enable encryption right after writing op_crypt.
                self.sendOpCrypt(selectedPlugin);
                self._socket.installCiphers(ciphers);

                self._pending.push('crypt');
                self._queue.push(function(cryptErr?: Error | null) {
                    if (cryptErr) {
                        if (!self.error && cryptErr.message === 'Connection to Firebird server was lost.') {
                            cryptErr = new Error('Server refused wire encryption plugin ' + selectedPlugin);
                        }
                        doError(cryptErr, callback);
                        return;
                    }

                    if (callback)
                        callback(undefined, ret);
                });
                self._refreshWatchdog();
                return;
            }


            if (callback)
                callback(undefined, ret);
        }
    
        if (process.env.FIREBIRD_DEBUG) {
            console.log('[fb-debug] auth: op_connect sent plugin=%s t=%dms', pluginName, Date.now() - this._authStartTime);
        }
        this._queueEvent(cb);
    }


    attach(options: InternalOptions, callback?: Callback<Database>, db?: Database) {
        this._lowercase_keys = options.lowercase_keys || Const.DEFAULT_LOWERCASE_KEYS;
    
        var database = options.database || options.filename;
        if (database == null || database.length === 0) {
            doError(new Error('No database specified'), callback);
            return;
        }
    
        var user = options.user || Const.DEFAULT_USER;
        var password = options.password || Const.DEFAULT_PASSWORD;
        var role = options.role;
        var self = this;
        var msg = this._msg;
        var blr = this._blr;
        msg.pos = 0;
        blr.pos = 0;
    
        blr.addByte(Const.isc_dpb_version1);
        // charset names are sent verbatim — normalize case so encoding:
        // 'utf8'/'win1251' (e.g. from URI query params) is accepted
        blr.addString(Const.isc_dpb_lc_ctype, String(options.encoding || 'UTF8').toUpperCase(), Const.DEFAULT_ENCODING);
        
        // For Firebird 3+ (protocol 13+), add UTF-8 filename flag to ensure all DPB strings are handled with UTF-8
        if (this.accept.protocolVersion >= Const.PROTOCOL_VERSION13) {
            blr.addByte(Const.isc_dpb_utf8_filename);
            blr.addByte(0);
        }
        
        blr.addString(Const.isc_dpb_user_name, user, Const.DEFAULT_ENCODING);
        if (options.password && !this.accept.authData) {
            if (this.accept.protocolVersion < Const.PROTOCOL_VERSION13) {
                if (this.accept.protocolVersion === Const.PROTOCOL_VERSION10) {
                    blr.addString(Const.isc_dpb_password, password, Const.DEFAULT_ENCODING);
                } else {
                    blr.addString(Const.isc_dpb_password_enc, crypt.crypt(password, Const.LEGACY_AUTH_SALT).substring(2), Const.DEFAULT_ENCODING);
                }
            }
        }
    
        if (role)
            blr.addString(Const.isc_dpb_sql_role_name, role, Const.DEFAULT_ENCODING);
    
        blr.addBytes([Const.isc_dpb_process_id, 4]);
        blr.addInt32(process.pid);
    
        let processName  = process.title || "";
        blr.addString(Const.isc_dpb_process_name, processName.length > 255 ? processName.substring(processName.length - 255,  processName.length) : processName, Const.DEFAULT_ENCODING);
    
        if (this.accept.authData) {
            blr.addString(Const.isc_dpb_specific_auth_data, this.accept.authData, Const.DEFAULT_ENCODING);
        }

        if (options.sessionTimeZone) {
            blr.addString(Const.isc_dpb_session_time_zone, options.sessionTimeZone, Const.DEFAULT_ENCODING);
        }

        if (options.parallelWorkers !== undefined) {
            blr.addNumeric(Const.isc_dpb_parallel_workers, options.parallelWorkers);
        }

        if (options.maxInlineBlobSize !== undefined) {
            blr.addNumeric(Const.isc_dpb_max_inline_blob_size, options.maxInlineBlobSize);
        }

        // Firebird 6.0 SQL Schema parameters (Protocol 20+).
        if (this.accept.protocolVersion >= Const.PROTOCOL_VERSION20) {
            const sp = buildSchemaSearchPath(options);
            if (sp) {
                blr.addString(Const.isc_dpb_search_path, sp, Const.DEFAULT_ENCODING);
            }
        }

        msg.addInt(Const.op_attach);
        msg.addInt(0);  // Database Object ID
        msg.addString(database, Const.DEFAULT_ENCODING);
        msg.addBlr(this._blr);
    
        var cb: QueueCallback = function (err?: Error | null, ret?: Database & WireResponse) {
            if (err) {
                doError(self._annotateCryptError(err), callback);
                return;
            }
    
            self.dbhandle = ret!.handle;
            self._features = undefined;
            if (callback)
                callback(undefined, ret);
            if (!db && ret)
                ret.emit('attach', ret);
        };
    
        // For reconnect
        if (db) {
            db.connection = this;
            cb.response = db;
        } else {
            cb.response = new Database(this);
            cb.response.removeAllListeners('error');
            cb.response.on('error', noop);
        }
    
        this._queueEvent(cb);
    }


    detach(callback: Callback<WireResponse> | undefined) {

        var self = this;

        self._isUsed = false;
        self._isDetach = true;
        clearTimeout(self._retry_connection_id);

        if (self._isClosed) {
            delete(self.dbhandle);
            return this.throwClosed(callback);
        }
    
        var msg = self._msg;
    
        msg.pos = 0;
        msg.addInt(Const.op_detach);
        msg.addInt(0); // Database Object ID
    
        self._queueEvent(function(err?: Error | null, ret?: WireResponse) {
            clearTimeout(self._retry_connection_id);
            delete(self.dbhandle);
            if (callback)
                callback(err, ret);
        });
    }


    createDatabase(options: InternalOptions, callback: Callback<Database> | undefined) {
        // Mirror attach(): honour the lowercase_keys option so that db.query()
        // called on a freshly-created database returns the expected column case.
        this._lowercase_keys = options.lowercase_keys || Const.DEFAULT_LOWERCASE_KEYS;

        var database = options.database || options.filename;
        if (database == null || database.length === 0) {
            doError(new Error('No database specified'), callback);
            return;
        }
    
        var user = options.user || Const.DEFAULT_USER;
        var password = options.password || Const.DEFAULT_PASSWORD;
        var pageSize = options.pageSize || Const.DEFAULT_PAGE_SIZE;
        var role = options.role;
        var blr = this._blr;
    
        blr.pos = 0;
        blr.addByte(Const.isc_dpb_version1);
        // honour options.encoding on the CREATE path too — hardcoding UTF8
        // for lc_ctype made attachOrCreate silently ignore the requested
        // connection charset (issue #319: 'Malformed string' for codepage
        // text). The new database's DEFAULT charset follows the connection
        // encoding unless options.defaultCharset overrides it.
        blr.addString(Const.isc_dpb_set_db_charset,
            String(options.defaultCharset || options.encoding || 'UTF8').toUpperCase(), Const.DEFAULT_ENCODING);
        blr.addString(Const.isc_dpb_lc_ctype,
            String(options.encoding || 'UTF8').toUpperCase(), Const.DEFAULT_ENCODING);
        
        // For Firebird 3+ (protocol 13+), add UTF-8 filename flag to ensure all DPB strings are handled with UTF-8
        if (this.accept.protocolVersion >= Const.PROTOCOL_VERSION13) {
            blr.addByte(Const.isc_dpb_utf8_filename);
            blr.addByte(0);
        }
        
        blr.addString(Const.isc_dpb_user_name, user, Const.DEFAULT_ENCODING);
        if (this.accept.protocolVersion < Const.PROTOCOL_VERSION13) {
            if (this.accept.protocolVersion === Const.PROTOCOL_VERSION10) {
                blr.addString(Const.isc_dpb_password, password, Const.DEFAULT_ENCODING);
            } else {
                blr.addString(Const.isc_dpb_password_enc, crypt.crypt(password, Const.LEGACY_AUTH_SALT).substring(2), Const.DEFAULT_ENCODING);
            }
        }
        if (role)
            blr.addString(Const.isc_dpb_sql_role_name, role, Const.DEFAULT_ENCODING);
    
        blr.addBytes([Const.isc_dpb_process_id, 4]);
        blr.addInt32(process.pid);
    
        let processName  = process.title || "";
        blr.addString(Const.isc_dpb_process_name, processName.length > 255 ? processName.substring(processName.length - 255,  processName.length) : processName, Const.DEFAULT_ENCODING);
    
        if (this.accept.authData) {
            blr.addString(Const.isc_dpb_specific_auth_data, this.accept.authData, Const.DEFAULT_ENCODING);
        }

        if (options.sessionTimeZone) {
            blr.addString(Const.isc_dpb_session_time_zone, options.sessionTimeZone, Const.DEFAULT_ENCODING);
        }

        if (options.parallelWorkers !== undefined) {
            blr.addNumeric(Const.isc_dpb_parallel_workers, options.parallelWorkers);
        }

        if (options.maxInlineBlobSize !== undefined) {
            blr.addNumeric(Const.isc_dpb_max_inline_blob_size, options.maxInlineBlobSize);
        }

        // Firebird 6.0 SQL Schema parameters (Protocol 20+).
        if (this.accept.protocolVersion >= Const.PROTOCOL_VERSION20) {
            const sp = buildSchemaSearchPath(options);
            if (sp) {
                blr.addString(Const.isc_dpb_search_path, sp, Const.DEFAULT_ENCODING);
            }
        }

        if (options.owner) {
            // Firebird 6.0+ (issue #7718): create the database owned by a
            // different user (requires superuser rights). Older servers
            // ignore unknown DPB tags, so this is safe to always send.
            blr.addString(Const.isc_dpb_owner, options.owner, Const.DEFAULT_ENCODING);
        }
    
        blr.addNumeric(Const.isc_dpb_sql_dialect, 3);
        blr.addNumeric(Const.isc_dpb_force_write, 1);
        blr.addNumeric(Const.isc_dpb_overwrite, 1);
        blr.addNumeric(Const.isc_dpb_page_size, pageSize);
    
        var msg = this._msg;
        msg.pos = 0;
        msg.addInt(Const.op_create);  // op_create
        msg.addInt(0);          // Database Object ID
        msg.addString(database, Const.DEFAULT_ENCODING);
        msg.addBlr(blr);
    
        var self = this;
    
        var cb: QueueCallback = function (err?: Error | null, ret?: Database & WireResponse) {
    
            if (ret)
                self.dbhandle = ret.handle;
                self._features = undefined;

            if (callback)
                callback(err, ret);

            if (!err && ret)
                ret.emit('attach', ret);
        };
    
        cb.response = new Database(this);
        this._queueEvent(cb);
    }


    dropDatabase(callback: SimpleCallback | undefined) {
        var msg = this._msg;
        msg.pos = 0;
    
        msg.addInt(Const.op_drop_database);
        msg.addInt(this.dbhandle!);
    
        var self = this;
        this._queueEvent(function(err?: Error | null) {
            self.detach(function() {
                if (self.db) self.db._closeEventConnection();
                self.disconnect();
    
                if (callback)
                    callback(err);
            });
        });
    }


    throwClosed(callback: ((err: Error) => void) | BatchCb | undefined) {
        var err = new Error('Connection is closed.');
        // listeners only: the caller receives the error through its own
        // callback below either way
        this._emitError(err);
        if (callback)
            (callback as (err: Error) => void)(err);
        return this;
    }


    /** `options` is a resolved options object, a bare isolation array, or
     *  the callback itself when no options are given. */
    startTransaction(options: TransactionOptions | Isolation | QueueCallback | undefined, callback?: QueueCallback) {
    
        if (typeof(options) === 'function') {
            var tmp = options;
            options = callback as undefined;
            callback = tmp;
        }
    
        // Compatibility
        if (Array.isArray(options)) {
            options = {
                isolation: options,
                readOnly: (options === Const.ISOLATION_READ_COMMITTED_READ_ONLY),
            };
        }
    
        // A snapshot number only applies to SNAPSHOT isolation.
        if (options && options.snapshotNumber != null && !options.isolation)
            options = Object.assign({}, options, { isolation: Const.ISOLATION_REPEATABLE_READ });

        // Default options
        var resolvedOptions: TransactionOptions & Required<Omit<TransactionOptions, 'snapshotNumber' | 'autoReleaseTempBlobId' | 'reserving'>> = Object.assign({
            autoCommit: false,
            autoUndo: true,
            isolation: Const.ISOLATION_READ_COMMITTED,
            ignoreLimbo: false,
            //lock: [],
            readOnly: false,
            wait: true,
            waitTimeout: 0,
        }, options);
    
        if (hasTransactionSubscribers()) {
            const rawCallback = callback;
            const diagStart = nowMs();
            const endpointOpts = this.options;
            const wrapped: QueueCallback = function (err?: Error | null, tx?: Transaction) {
                publishTransaction('start', diagStart, endpointOpts, tx || wrapped.response, resolvedOptions, err || undefined);
                if (rawCallback) {
                    rawCallback(err, tx);
                }
            };
            callback = wrapped;
        }
    
        if (this._isClosed)
            return this.throwClosed(callback);
    
        // for auto detach
        this._pending.push('startTransaction');
    
        var blr = this._blr;
        var msg = this._msg;
    
        blr.pos = 0;
        msg.pos = 0;
    
        blr.addByte(Const.isc_tpb_version3);
        blr.addBytes(resolvedOptions.isolation);
        blr.addByte(resolvedOptions.readOnly ? Const.isc_tpb_read : Const.isc_tpb_write);
        if (resolvedOptions.wait) {
            blr.addByte(Const.isc_tpb_wait);
    
            if (resolvedOptions.waitTimeout) {
                blr.addNumeric(Const.isc_tpb_lock_timeout, resolvedOptions.waitTimeout);
            }
        } else {
            blr.addByte(Const.isc_tpb_nowait);
        }
        if (!resolvedOptions.autoUndo) {
            blr.addByte(Const.isc_tpb_no_auto_undo);
        }
        if (resolvedOptions.autoCommit) {
            blr.addByte(Const.isc_tpb_autocommit);
        }
        if (resolvedOptions.ignoreLimbo) {
            blr.addByte(Const.isc_tpb_ignore_limbo);
        }
        if (resolvedOptions.autoReleaseTempBlobId) {
            blr.addByte(Const.isc_tpb_auto_release_temp_blobid);
        }
        try {
            if (resolvedOptions.snapshotNumber != null) {
                var snapshot = BigInt(resolvedOptions.snapshotNumber);
                if (snapshot <= 0n || snapshot > 0xFFFFFFFFFFFFFFFFn)
                    throw new RangeError('snapshotNumber must be a positive 64-bit integer');
                blr.addByte(Const.isc_tpb_at_snapshot_number);
                blr.addByte(8);
                var snapshotBytes = Buffer.alloc(8);
                snapshotBytes.writeBigUInt64LE(snapshot);
                blr.addBytes(snapshotBytes);
            }
            addTableReservations(blr, resolvedOptions.reserving);
        } catch (e) {
            this._pending.pop();
            doError(e as Error, callback);
            return this;
        }
    
        msg.addInt(Const.op_transaction);
        msg.addInt(this.dbhandle!);
        msg.addBlr(blr);
        callback!.response = new Transaction(this);
    
        this.db.emit('transaction', resolvedOptions);
        this._queueEvent(callback);
    }


    _wrapTransactionDiag(action: TransactionLifecycleAction, transaction: Transaction, callback: QueueCallback | undefined): QueueCallback | undefined {
        if (!hasTransactionSubscribers()) {
            return callback;
        }
        const rawCallback = callback;
        const diagStart = nowMs();
        const endpointOpts = this.options;
        const wrapped: QueueCallback = function (err?: Error | null, obj?: unknown) {
            publishTransaction(action, diagStart, endpointOpts, transaction, undefined, err || undefined);
            if (rawCallback) {
                rawCallback(err, obj);
            }
        };
        if (rawCallback) {
            if (rawCallback.response !== undefined) wrapped.response = rawCallback.response;
            if (rawCallback.statement !== undefined) wrapped.statement = rawCallback.statement;
            if (rawCallback.lazy_count !== undefined) wrapped.lazy_count = rawCallback.lazy_count;
            if (rawCallback._timeoutMs !== undefined) wrapped._timeoutMs = rawCallback._timeoutMs;
        }
        return wrapped;
    }

    commit(transaction: Transaction, callback: QueueCallback | undefined) {
        callback = this._wrapTransactionDiag('commit', transaction, callback);
    
        if (this._isClosed)
            return this.throwClosed(callback);
    
        // for auto detach
        this._pending.push('commit');
    
        var msg = this._msg;
        msg.pos = 0;
        msg.addInt(Const.op_commit);
        msg.addInt(transaction.handle);
        this.db.emit('commit');
        this._queueEvent(callback);
    }


    rollback(transaction: Transaction, callback: QueueCallback | undefined) {
        callback = this._wrapTransactionDiag('rollback', transaction, callback);
    
        if (this._isClosed)
            return this.throwClosed(callback);
    
        // for auto detach
        this._pending.push('rollback');
    
        var msg = this._msg;
        msg.pos = 0;
        msg.addInt(Const.op_rollback);
        msg.addInt(transaction.handle);
        this.db.emit('rollback');
        this._queueEvent(callback);
    }


    commitRetaining(transaction: Transaction, callback: QueueCallback | undefined) {
        callback = this._wrapTransactionDiag('commitRetaining', transaction, callback);

        if (this._isClosed)
            return this.throwClosed(callback);
    
        // for auto detach
        this._pending.push('commitRetaining');
    
        var msg = this._msg;
        msg.pos = 0;
        msg.addInt(Const.op_commit_retaining);
        msg.addInt(transaction.handle);
        this._queueEvent(callback);
    }


    rollbackRetaining(transaction: Transaction, callback: QueueCallback | undefined) {
        callback = this._wrapTransactionDiag('rollbackRetaining', transaction, callback);
    
        if (this._isClosed)
            return this.throwClosed(callback);
    
        // for auto detach
        this._pending.push('rollbackRetaining');
    
        var msg = this._msg;
        msg.pos = 0;
        msg.addInt(Const.op_rollback_retaining);
        msg.addInt(transaction.handle);
        this._queueEvent(callback);
    }


    allocateStatement(callback: QueueCallback) {
    
        if (this._isClosed)
            return this.throwClosed(callback);
    
        // for auto detach
        this._pending.push('allocateStatement');
    
        var msg = this._msg;
        msg.pos = 0;
        msg.addInt(Const.op_allocate_statement);
        msg.addInt(this.dbhandle!);
        callback.response = new Statement(this);
        this._queueEvent(callback);
    }


    dropStatement(statement: Statement, callback: QueueCallback | undefined) {
    
        if (this._isClosed)
            return this.throwClosed(callback);
    
        // for auto detach
        this._pending.push('dropStatement');
    
        var msg = this._msg;
        msg.pos = 0;
        msg.addInt(Const.op_free_statement);
        msg.addInt(statement.handle);
        msg.addInt(Const.DSQL_drop);
    
        this._queueEvent(callback, true);
    }


    closeStatement(statement: Statement, callback: QueueCallback | undefined) {
    
        if (this._isClosed)
            return this.throwClosed(callback);
    
        // for auto detach
        this._pending.push('closeStatement');
    
        var msg = this._msg;
        msg.pos = 0;
        msg.addInt(Const.op_free_statement);
        msg.addInt(statement.handle);
        msg.addInt(Const.DSQL_close);
    
        this._queueEvent(callback, true);
    }


    allocateAndPrepareStatement(transaction: Transaction, query: string, plan: boolean, callback: Callback<Statement>) {
        var self = this;
        var mainCallback: QueueCallback = function(err?: Error | null, ret?: WireResponse) {
            if (err) {
                if (callback)
                    callback(err);
                return;
            }
            mainCallback.response.handle = ret!.handle;
            self._finishPrepare(mainCallback.response, ret!.buffer!, query, callback);
        };
    
        // for auto detach
        this._pending.push('allocateAndPrepareStatement');
    
        var msg = this._msg;
        var blr = this._blr;
    
        msg.pos = 0;
        blr.pos = 0;
    
        msg.addInt(Const.op_allocate_statement);
        msg.addInt(this.dbhandle!);
        mainCallback.lazy_count = 1;
    
        const describeBytes = this.accept.protocolVersion >= Const.PROTOCOL_VERSION20 ? Const.DESCRIBE_WITH_SCHEMA : Const.DESCRIBE;
        if (process.env.FIREBIRD_DEBUG) {
            console.log('[fb-debug] describeBytes:', describeBytes);
        }
        blr.addBytes(describeBytes);
        if (plan)
            blr.addByte(Const.isc_info_sql_get_plan);
    
        msg.addInt(Const.op_prepare_statement);
        msg.addInt(transaction.handle);
        msg.addInt(0xFFFF);
        msg.addInt(3); // dialect = 3
        // SQL text travels in the CONNECTION charset (codepage
        // connections encode via codec — greek/cyrillic literals included)
        msg.addStringBuffer(Xsql.encodeConnectionText(this.options, query));
        msg.addBlr(blr);
        msg.addInt(65535); // buffer_length
        if (this.accept.protocolVersion >= Const.PROTOCOL_VERSION20) {
            // p_sqlst_flags (IStatement::PREPARE_* bits, none needed) — the
            // server blocks reading this field if it is missing, which was
            // the protocol-20 "prepare hang"
            msg.addInt(0);
        }
        mainCallback.lazy_count += 1;
    
        mainCallback.response = new Statement(this);
        this._queueEvent(mainCallback);
    }


    prepare(transaction: Transaction, query: string, plan: boolean, callback: Callback<Statement>) {
        var self = this;
    
        if (this.accept.protocolMinimumType === Const.ptype_lazy_send) { // V11 Statement or higher
            self.allocateAndPrepareStatement(transaction, query, plan, callback);
        } else { // V10 Statement
            self.allocateStatement(function (err?: Error | null, statement?: Statement) {
                if (err) {
                    doError(err, callback);
                    return;
                }
    
                self.prepareStatement(transaction, statement!, query, plan, callback);
            });
        }
    }



    /** `plan` may be the callback itself when no plan flag is given. */
    prepareStatement(transaction: Transaction, statement: Statement, query: string, plan: boolean | Callback<Statement>, callback?: Callback<Statement>) {
    
        if (this._isClosed)
            return this.throwClosed(callback);
    
        var msg = this._msg;
        var blr = this._blr;
    
        msg.pos = 0;
        blr.pos = 0;
    
        if (plan instanceof Function) {
            callback = plan;
            plan = false;
        }
    
        const describeBytes = this.accept.protocolVersion >= Const.PROTOCOL_VERSION20 ? Const.DESCRIBE_WITH_SCHEMA : Const.DESCRIBE;
        blr.addBytes(describeBytes);
    
        if (plan)
            blr.addByte(Const.isc_info_sql_get_plan);
    
        msg.addInt(Const.op_prepare_statement);
        msg.addInt(transaction.handle);
        msg.addInt(statement.handle);
        msg.addInt(3); // dialect = 3
        // SQL text travels in the CONNECTION charset (codepage
        // connections encode via codec — greek/cyrillic literals included)
        msg.addStringBuffer(Xsql.encodeConnectionText(this.options, query));
        msg.addBlr(blr);
        msg.addInt(65535); // buffer_length
        if (this.accept.protocolVersion >= Const.PROTOCOL_VERSION20) {
            msg.addInt(0); // p_sqlst_flags (see allocateAndPrepareStatement)
        }
    
        var self = this;
        this._queueEvent(function(err?: Error | null, ret?: WireResponse) {
            if (err) {
                if (callback)
                    callback(err);
                return;
            }
            self._finishPrepare(statement, ret!.buffer!, query, callback);
        });
    
    }

    /**
     * Parse the describe buffer of a freshly-prepared statement, paging any
     * truncated select/bind variable descriptions via op_info_sql with
     * isc_info_sql_sqlda_start before delivering the Statement (issue #446).
     */
    _finishPrepare(statement: Statement, buffer: Buffer, query: string, callback?: Callback<Statement>) {
        var self = this;
        var withSchema = Boolean(this.accept && this.accept.protocolVersion >= Const.PROTOCOL_VERSION20);
        var prevSection = -1;
        var prevIndex = -1;

        function fail(err: Error) {
            self.dropStatement(statement, undefined);
            if (callback)
                callback(err);
        }

        function step(buf: Buffer) {
            var truncated: ReturnType<typeof describe>;
            try {
                truncated = describe(buf, statement);
            } catch (err) {
                fail(err as Error);
                return;
            }
            if (!truncated) {
                statement.query = query;
                self.db.emit('query', query);
                if (callback)
                    callback(undefined, statement);
                return;
            }
            // Guard against non-advancing truncation (e.g. a single variable
            // whose metadata somehow exceeds the 65535-byte info buffer).
            if (truncated.section === prevSection && truncated.nextIndex <= prevIndex) {
                fail(new Error('Statement metadata description was truncated'));
                return;
            }
            prevSection = truncated.section;
            prevIndex = truncated.nextIndex;
            var items = buildTruncatedDescribeRequest(truncated.section, truncated.nextIndex, withSchema);
            self.statementInfo(statement, items, function(err?: Error | null, info?: WireResponse) {
                if (err) {
                    fail(err);
                    return;
                }
                if (!info || !info.buffer || !info.buffer.length) {
                    fail(new Error('Statement metadata description was truncated'));
                    return;
                }
                step(info.buffer);
            });
        }

        step(buffer);
    }



    /**
     * Execute a statement once per row using the Firebird 4 batch API
     * (protocol 16+): op_batch_create + op_batch_msg(s) + op_batch_exec +
     * op_batch_rls, all pipelined in a single network flush. Every packet
     * gets an in-order response (op_batch_cs for exec), so the regular
     * response queue keeps everything in sync.
     *
     * rows: array of parameter arrays, one per record. BLOB columns accept
     * Buffers, strings, JSON-able objects or pre-created blob quad ids —
     * values are uploaded as transaction blobs first (all initiated
     * back-to-back so they pipeline) and the batch messages reference their
     * ids. ARRAY columns are not supported. The callback receives a
     * completion object: { recordCount, updateCounts, errors:
     * [{recordNumber, error}], errorRecordNumbers, success }.
     */
    executeBatch(transaction: Transaction, statement: Statement, rows: QueryParams[], callback: BatchCb | undefined, options?: BatchOptions) {
        options = options || {};

        if (this._isClosed)
            return this.throwClosed(callback);

        if (!this.accept || this.accept.protocolVersion < Const.PROTOCOL_VERSION16) {
            doError(new Error('executeBatch requires protocol 16+ (Firebird 4.0 or newer)'), callback);
            return;
        }

        var input = statement.input;
        if (!input || !input.length) {
            doError(new Error('executeBatch requires a statement with input parameters'), callback);
            return;
        }

        if (!Array.isArray(rows)) {
            doError(new Error('executeBatch expects an array of parameter rows'), callback);
            return;
        }

        if (rows.length === 0) {
            if (callback) callback(undefined, {
                recordCount: 0, updateCounts: [], errors: [], errorRecordNumbers: [], success: true,
            });
            return;
        }

        for (var i = 0; i < rows.length; i++) {
            if (!Array.isArray(rows[i]) || rows[i].length !== input.length) {
                doError(new Error('executeBatch row ' + i + ' must be an array of ' + input.length + ' values'), callback);
                return;
            }
        }

        // Validate fixed-point values before the BLOB pre-pass. Blob uploads
        // write immediately, so deferring numeric validation until message
        // encoding could leave transaction blob state behind for a batch that
        // can never be sent.
        try {
            validateBatchFixedPointRows(input, rows as unknown[][]);
        } catch (err) {
            doError(err as Error, callback);
            return;
        }

        var self = this;

        // BLOB pre-pass: upload every Buffer/string blob value as a
        // transaction blob and replace it (in a cloned row) with the quad
        // id the batch message will carry. All uploads are initiated
        // back-to-back, so the create/segment/close ops pipeline on the
        // wire instead of paying a round trip per blob.
        var blobCols: number[] = [];
        for (var bj = 0; bj < input.length; bj++) {
            var bt = input[bj].type;
            if (bt === Const.SQL_BLOB || bt === Const.SQL_QUAD) {
                blobCols.push(bj);
            }
        }

        // all-NULL blob columns are common — a large row set must not pay
        // for a full clone when there is nothing to upload or unwrap
        var needsBlobPass = false;
        if (blobCols.length) {
            outer:
            for (var ri = 0; ri < rows.length; ri++) {
                for (var ci = 0; ci < blobCols.length; ci++) {
                    var bv = (rows[ri] as unknown[])[blobCols[ci]];
                    if (bv !== null && bv !== undefined) {
                        needsBlobPass = true;
                        break outer;
                    }
                }
            }
        }

        if (needsBlobPass) {
            var cloned: unknown[][] = rows.map(function(r) { return (r as unknown[]).slice(); });
            var pendingBlobs = 1; // sentinel so zero uploads still settle
            var blobFailure: Error | null = null;
            var settleBlobs = function(err?: Error | null) {
                if (err && !blobFailure) {
                    blobFailure = err;
                }
                if (--pendingBlobs) {
                    return;
                }
                if (blobFailure) {
                    doError(blobFailure, callback);
                    return;
                }
                self._executeBatchEncoded(transaction, statement, cloned, callback, options);
            };

            cloned.forEach(function(row) {
                blobCols.forEach(function(j) {
                    var v = row[j];
                    if (v === null || v === undefined) {
                        return;
                    }
                    // a pre-created blob id (SQLParamQuad wrapper) passes
                    // through; plain {high, low} objects are deliberately NOT
                    // treated as ids — they are legitimate JSON blob content
                    // and would silently misroute to a bogus blob reference
                    if (v instanceof Xsql.SQLParamQuad) {
                        row[j] = v.value;
                        return;
                    }
                    pendingBlobs++;
                    self.uploadBlob(transaction, v, function(err?: Error | null, oid?: Quad) {
                        if (!err) {
                            row[j] = oid;
                        }
                        settleBlobs(err);
                    });
                });
            });
            settleBlobs();
            return;
        }

        this._executeBatchEncoded(transaction, statement, rows as unknown[][], callback, options);
    }


    /** Encode and send the batch packets (rows are fully materialized:
     *  blob values already replaced by quad ids by executeBatch). */
    _executeBatchEncoded(transaction: Transaction, statement: Statement, rows: unknown[][], callback: BatchCb | undefined, options: BatchOptions) {
        var input = statement.input;
        var built;
        try {
            built = buildBatchEncoders(input, Object.assign({}, this.options, options));
        } catch (err) {
            doError(err as Error, callback);
            return;
        }

        var self = this;
        var encoders = built.encoders;
        var chunkSize = options.chunkSize && options.chunkSize > 0 ? options.chunkSize : 500;
        var chunkCount = Math.ceil(rows.length / chunkSize);

        var failure: Error | null = null;
        var completion: BatchCompletionState | null = null;
        var remaining = 2 + chunkCount; // create + msg chunks + exec

        function settle(err?: Error | null) {
            if (err && !failure)
                failure = err;
            remaining--;
            if (remaining > 0)
                return;

            if (failure) {
                doError(failure, callback);
                return;
            }

            var detailed = completion ? completion.detailedErrors : [];
            var errorRecordNumbers = detailed.map(function(e) { return e.recordNumber; })
                .concat(completion ? completion.errorRecordNumbers : []);

            if (callback) callback(undefined, {
                recordCount: completion ? completion.recordCount : 0,
                updateCounts: completion ? completion.updateCounts : [],
                errors: detailed,
                errorRecordNumbers: errorRecordNumbers,
                success: errorRecordNumbers.length === 0,
            });
        }

        var msg = this._msg;
        var blr = this._blr;

        // Build every packet before writing anything: an encoding failure
        // (e.g. an oversized CHAR/VARCHAR value) must abort the batch before
        // a single byte hits the wire, or the response queue desyncs.
        var packets: Buffer[] = [];
        try {
            // 1. op_batch_create — the BLR is the statement's own described
            // input format: the engine requires batch messages to match it
            // exactly (a value-derived format is rejected with SQLDA errors).
            msg.pos = 0;
            blr.pos = 0;
            CalcBlr(blr, input);

            msg.addInt(Const.op_batch_create);
            msg.addInt(statement.handle);
            msg.addBlr(blr);
            msg.addInt(built.msglen);
            var pb = buildBatchPb(options);
            msg.addInt(pb.length);
            msg.addParamBuffer(pb);
            packets.push(Buffer.from(msg.getData()));

            // 2. op_batch_msg — packed messages (null bitmap + non-null
            // values), exactly the op_execute protocol-13 message encoding.
            for (var c = 0; c < chunkCount; c++) {
                var start = c * chunkSize;
                var end = Math.min(start + chunkSize, rows.length);

                msg.pos = 0;
                msg.addInt(Const.op_batch_msg);
                msg.addInt(statement.handle);
                msg.addInt(end - start);

                for (var i = start; i < end; i++) {
                    // validated as an array of input.length values above
                    var row = rows[i];

                    var nullBits = new BitSet();
                    for (var j = 0; j < input.length; j++) {
                        nullBits.set(j, row[j] === null || row[j] === undefined ? 1 : 0);
                    }
                    var nullBuffer = nullBits.toBuffer();
                    var requireBytes = Math.floor((input.length + 7) / 8);
                    var remainingBytes = requireBytes - nullBuffer.length;

                    if (nullBuffer.length) {
                        msg.addBuffer(nullBuffer);
                    }
                    if (remainingBytes > 0) {
                        msg.addBuffer(Buffer.alloc(remainingBytes));
                    }
                    msg.addAlignment(requireBytes);

                    for (var j = 0; j < input.length; j++) {
                        if (row[j] !== null && row[j] !== undefined) {
                            encoders[j](msg, row[j]);
                        }
                    }
                }

                packets.push(Buffer.from(msg.getData()));
            }

            // 3. op_batch_exec — answered with op_batch_cs.
            msg.pos = 0;
            msg.addInt(Const.op_batch_exec);
            msg.addInt(statement.handle);
            msg.addInt(transaction.handle);
            packets.push(Buffer.from(msg.getData()));

            // 4. op_batch_rls — free the server-side batch.
            msg.pos = 0;
            msg.addInt(Const.op_batch_rls);
            msg.addInt(statement.handle);
            packets.push(Buffer.from(msg.getData()));
        } catch (err) {
            doError(err as Error, callback);
            return;
        }

        // Pipeline everything: the server answers each packet in order
        // (op_response for create/msg, op_batch_cs for exec), so one queued
        // callback per packet keeps the response stream in sync. The server
        // DEFERS the responses to create/msg/rls (PORT_lazy send_partial) —
        // they only hit the wire when a flushing send occurs, which the
        // op_batch_cs answer to exec provides. The rls response however is
        // deferred past our last packet and arrives with the NEXT flushed
        // response (commit, query, detach…), so completion must not wait
        // for it: its queued callback is a no-op that just keeps the
        // response stream aligned.
        var execIndex = packets.length - 2;
        for (var p = 0; p < packets.length; p++) {
            this._pending.push('executeBatch');
            if (p === execIndex) {
                this._queueEventBuffer(packets[p], function(err?: Error | null, ret?: { batchCompletion?: BatchCompletionState }) {
                    if (!err && ret && ret.batchCompletion) {
                        completion = ret.batchCompletion;
                        settle();
                    } else {
                        settle(err || new Error('op_batch_exec did not return a completion state'));
                    }
                });
            } else if (p === packets.length - 1) {
                this._queueEventBuffer(packets[p], function() {});
            } else {
                this._queueEventBuffer(packets[p], function(err?: Error | null) { settle(err); });
            }
        }
    }


    /** `params` may be the callback itself when the statement has no parameters. */
    executeStatement(transaction: Transaction, statement: Statement, params: QueryParams | QueueCallback | undefined, callback?: QueueCallback, custom?: InternalQueryOptions) {
    
        if (this._isClosed)
            return this.throwClosed(callback);
    
        if (typeof params === 'function') {
            callback = params as QueueCallback;
            params = undefined;
        }

        // checked before any row is read: a decoder must not throw mid-packet
        const temporalError = temporalUnavailable(custom && custom.temporal !== undefined ? custom : this.options);
        if (temporalError) {
            if (callback) callback(temporalError);
            return;
        }
    
        // for auto detach
        this._pending.push('executeStatement');
    
        var self = this;
    
        var op = Const.op_execute;
        if (
            statement.type === Const.isc_info_sql_stmt_exec_procedure &&
            statement.output.length
        ) {
            // op_execute2 returns output parameters via op_sql_response for all
            // supported protocol versions (including V10/V11/V12 / Firebird 1.5–2.5).
            // Using op_execute for procedures with outputs on legacy protocols caused
            // the fallback fetch path to return 0 rows and deliver undefined to the
            // caller (issue #424).
            op = Const.op_execute2;
        }
    
        function PrepareParams(params: unknown[], input: Xsql.SQLVarBase[], callback: (prms: Xsql.SQLParamValue[]) => void, onError: (err: Error) => void) {

            var value: unknown, meta: Xsql.SQLVarBase;
            var ret: Xsql.SQLParamValue[] = new Array(params.length);

            function putBlobData(index: number, value: unknown, callback: () => void) {
    
                self.createBlob2(transaction, function(err?: Error | null, blob?: BlobHandle) {
    
                    var b: Buffer | undefined;
                    var streamValue = value as {
                        readable?: boolean;
                        on(event: 'data', cb: (chunk: Buffer) => void): void;
                        on(event: 'end', cb: () => void): void;
                        pause(): void;
                        resume(): void;
                    };
                    var isStream = Boolean(streamValue && streamValue.readable);
    
                    if (Buffer.isBuffer(value))
                        b = value;
                    else if (typeof(value) === 'string')
                        b = Xsql.encodeConnectionText(self.options, value);
                    else if (!isStream)
                        b = Xsql.encodeConnectionText(self.options, JSON.stringify(value));
    
                    // Use configured transfer size or default to 1024
                    var chunkSize = self.options.blobChunkSize || 1024;
    
                    if (Buffer.isBuffer(b)) {
                        bufferReader(b, chunkSize, function (b, next) {
                            self.batchSegments(blob!, b, next);
                        }, function() {
                            ret[index] = new Xsql.SQLParamQuad(blob!.oid);
                            self.closeBlob(blob!, callback, false);
                        });
                        return;
                    }

                    var isReading = false;
                    var isEnd = false;

                    streamValue.on('data', function(chunk: Buffer) {
                        // Optimization: If chunk is smaller than transfer size, send directly
                        if (chunk.length <= chunkSize) {
                            self.batchSegments(blob!, chunk, function () {
                                if (isEnd && !isReading) {
                                    ret[index] = new Xsql.SQLParamQuad(blob!.oid);
                                    self.closeBlob(blob!, callback, false);
                                }
                            });
                            return;
                        }

                        streamValue.pause();
                        isReading = true;
                        bufferReader(chunk, chunkSize, function (b, next) {
                            self.batchSegments(blob!, b, next);
                        }, function() {
                            isReading = false;

                            if (isEnd) {
                                ret[index] = new Xsql.SQLParamQuad(blob!.oid);
                                self.closeBlob(blob!, callback, false);
                            } else
                                streamValue.resume();
                        });
                    });

                    streamValue.on('end', function() {
                        isEnd = true;
                        if (isReading)
                            return;
                        // If we are not currently reading (paused), close immediately
                        // If we are reading, the callback in batchSegments/bufferReader will handle closure
                        if (!isReading) {
                            ret[index] = new Xsql.SQLParamQuad(blob!.oid);
                            self.closeBlob(blob!, callback, false);
                        }
                    });
                });
            }
    
            // Convert parameter i into ret[i]. Returns true for a BLOB, which is
            // uploaded asynchronously instead. May throw on a value it cannot
            // convert (e.g. one whose valueOf() throws).
            function convert(i: number): boolean {
                value = params[i];
                meta = input[i];

                if (statement.connection.options && statement.connection.options.jsonAsObject && value !== null && value !== undefined && typeof value === 'object' && !(value instanceof Date) && !(value instanceof Buffer) && !isTemporalObject(value)) {
                    if (typeof (value as { pipe?: unknown }).pipe !== 'function') {
                        value = JSON.stringify(value);
                    }
                }

                if (value === null || value === undefined) {
                    switch (meta.type) {
                        case Const.SQL_VARYING:
                        case Const.SQL_NULL:
                        case Const.SQL_TEXT:
                            ret[i] = new Xsql.SQLParamString(null);
                            break;
                        case Const.SQL_DOUBLE:
                        case Const.SQL_FLOAT:
                        case Const.SQL_D_FLOAT:
                            ret[i] = new Xsql.SQLParamDouble(null);
                            break;
                        case Const.SQL_TYPE_DATE:
                        case Const.SQL_TYPE_TIME:
                        case Const.SQL_TIMESTAMP:
                            ret[i] = new Xsql.SQLParamDate(null);
                            break;
                        case Const.SQL_TIME_TZ:
                        case Const.SQL_TIME_TZ_EX:
                            ret[i] = new Xsql.SQLParamTimeTz(null);
                            break;
                        case Const.SQL_TIMESTAMP_TZ:
                        case Const.SQL_TIMESTAMP_TZ_EX:
                            ret[i] = new Xsql.SQLParamTimeStampTz(null);
                            break;
                        case Const.SQL_BLOB:
                        case Const.SQL_ARRAY:
                        case Const.SQL_QUAD:
                            ret[i] = new Xsql.SQLParamQuad(null);
                            break;
                        case Const.SQL_LONG:
                        case Const.SQL_SHORT:
                        case Const.SQL_INT64:
                        case Const.SQL_BOOLEAN:
                            ret[i] = new Xsql.SQLParamInt(null);
                            break;
                        case Const.SQL_DEC16:
                            ret[i] = new Xsql.SQLParamDecFloat16(null);
                            break;
                        case Const.SQL_DEC34:
                            ret[i] = new Xsql.SQLParamDecFloat34(null);
                            break;
                        default:
                            ret[i] = new Xsql.SQLParamString(null);
                    }
                    return false;
                } else {
                    var tkind = meta.type === Const.SQL_BLOB ? null : temporalKind(value);
                    if (tkind) {
                        ret[i] = temporalParam(self.options, value, tkind, meta.type);
                        return false;
                    }
                    switch (meta.type) {
                        case Const.SQL_BLOB:
                            return true;

                        case Const.SQL_DEC16:
                        case Const.SQL_DEC34: {
                            const isDec16 = meta.type === Const.SQL_DEC16;
                            if (typeof value === 'number' || typeof value === 'bigint') {
                                ret[i] = isDec16
                                    ? new Xsql.SQLParamDecFloat16(value)
                                    : new Xsql.SQLParamDecFloat34(value);
                            } else if (Buffer.isBuffer(value) && value.length === (isDec16 ? 8 : 16)) {
                                ret[i] = isDec16
                                    ? new Xsql.SQLParamDecFloat16(value as unknown as string)
                                    : new Xsql.SQLParamDecFloat34(value as unknown as string);
                            } else {
                                // Send strings in the connection charset so Firebird applies
                                // its session DECFLOAT ROUND / TRAPS settings when parsing.
                                ret[i] = textParam(self.options, String(value));
                            }
                            return false;
                        }

                        case Const.SQL_TIMESTAMP:
                        case Const.SQL_TYPE_DATE:
                        case Const.SQL_TYPE_TIME:
                            if (value instanceof Date || typeof(value) === 'string')
                                ret[i] = new Xsql.SQLParamDate(value);
                            else
                                ret[i] = new Xsql.SQLParamDate(new Date(value as number));

                            return false;

                        case Const.SQL_TIME_TZ:
                        case Const.SQL_TIME_TZ_EX:
                            if (value instanceof Date)
                                ret[i] = new Xsql.SQLParamTimeTz(value);
                            else if (typeof(value) === 'number')
                                ret[i] = new Xsql.SQLParamTimeTz(new Date(value));
                            else
                                ret[i] = textParam(self.options, String(value));

                            return false;

                        case Const.SQL_TIMESTAMP_TZ:
                        case Const.SQL_TIMESTAMP_TZ_EX:
                            if (value instanceof Date)
                                ret[i] = new Xsql.SQLParamTimeStampTz(value);
                            else if (typeof(value) === 'number')
                                ret[i] = new Xsql.SQLParamTimeStampTz(new Date(value));
                            else
                                ret[i] = textParam(self.options, String(value));

                            return false;

                        default:
                            if (Buffer.isBuffer(value)) {
                                ret[i] = new Xsql.SQLParamOctets(value);
                            } else {
                                switch (typeof value) {
                                    case 'bigint':
                                        // blr_int128 exists from protocol 16 (Firebird 4):
                                        // an older server drops the connection on it
                                        if (self.accept.protocolVersion >= Const.PROTOCOL_VERSION16) {
                                            ret[i] = new Xsql.SQLParamInt128(value);
                                        } else if (value >= INT64_MIN && value <= INT64_MAX) {
                                            ret[i] = new Xsql.SQLParamInt64(value);
                                        } else {
                                            ret[i] = textParam(self.options, value.toString());
                                        }
                                        break;
                                    case 'number':
                                        if (value % 1 === 0) {
                                            if (value >= Const.MIN_INT && value <= Const.MAX_INT)
                                                ret[i] = new Xsql.SQLParamInt(value);
                                            else
                                                ret[i] = new Xsql.SQLParamInt64(value);
                                        } else
                                            ret[i] = new Xsql.SQLParamDouble(value);
                                        break;
                                    case 'string':
                                        ret[i] = textParam(self.options, value);
                                        break;
                                    case 'boolean':
                                        // metadata-directed: BOOLEAN targets get a
                                        // real blr_bool (issue #122); smallint
                                        // targets keep the legacy 0/1 (BOOLEAN
                                        // does not convert to numbers)
                                        ret[i] = new Xsql.SQLParamBool(value, meta.type === Const.SQL_BOOLEAN);
                                        break;
                                    default:
                                        //throw new Error('Unexpected parametter: ' + JSON.stringify(params) + ' - ' + JSON.stringify(input));
                                        ret[i] = textParam(self.options, String(value));
                                        break;
                                }
                            }
                            return false;
                    }
                }
            }

            function step(i: number) {
                if (i === params.length) {
                    callback(ret);
                    return;
                }

                // A value the driver cannot convert fails this query, instead of
                // throwing out of the socket handler and crashing the process.
                var isBlob: boolean;
                try {
                    isBlob = convert(i);
                } catch (err) {
                    onError(err instanceof Error ? err : new Error(String(err)));
                    return;
                }

                if (isBlob)
                    putBlobData(i, value, function() { step(i + 1); });
                else
                    step(i + 1);
            }

            step(0);
        }
    
        var input = statement.input;
    
        if (input.length) {
            var paramArray: unknown[];
            var inputNames = input.map(function(p) { return p.field || ''; });
            if (!(params instanceof Array)) {
                if (isNamedParamsObject(params) && inputNames.every(Boolean)) {
                    // Firebird 6 server-side named parameters: bind a
                    // values-by-name object by the names in the input
                    // metadata (a ':name' key is accepted too).
                    var record = params as Record<string, unknown>;
                    var byName: Record<string, unknown> = {};
                    for (var key of Object.keys(record)) {
                        Xsql.setCell(byName, key.charAt(0) === ':' ? key.substring(1) : key, record[key]);
                    }
                    try {
                        paramArray = bindNamedParams(inputNames, byName, true);
                    } catch (err) {
                        self._pending.pop();
                        callback!(err as Error);
                        return;
                    }
                } else if (params !== undefined) {
                    paramArray = [params];
                } else {
                    paramArray = [];
                }
            } else {
                paramArray = params;
            }
    
            if (paramArray.length !== input.length) {
                self._pending.pop();
                callback!(new Error('Expected parameters: (params=' + paramArray.length + ' vs. expected=' + input.length + ') - ' + statement.query));
                return;
            }
    
            PrepareParams(paramArray, input, function(prms: Xsql.SQLParamValue[]) {
                self.sendExecute(op, statement, transaction, callback, prms);
            }, function(err: Error) {
                self._pending.pop();
                callback!(err);
            });
    
            return;
        }
    
        this.sendExecute(op, statement, transaction, callback);
    }


    sendExecute(op: number, statement: Statement, transaction: Transaction, callback: QueueCallback | undefined, parameters?: Xsql.SQLParamValue[]) {
        var msg = this._msg;
        var blr = this._blr;
        msg.pos = 0;
        blr.pos = 0;
    
        msg.addInt(op);
        msg.addInt(statement.handle);
        msg.addInt(transaction.handle);
    
        if (parameters && parameters.length) {
            CalcBlr(blr, parameters);
            msg.addBlr(blr);    // params blr
            msg.addInt(0); // message number
            msg.addInt(1); // param count
    
            if (this.accept.protocolVersion >= Const.PROTOCOL_VERSION13) {
                // start with null indicator bitmap
                var nullBits = new BitSet();
    
                for (var i = 0; i < parameters.length; i++) {
                    nullBits.set(i, parameters[i].value === null ? 1 : 0);
                }
    
                var nullBuffer = nullBits.toBuffer();
                var requireBytes = Math.floor((parameters.length + 7) / 8);
                var remainingBytes = requireBytes - nullBuffer.length;
    
                if (nullBuffer.length) {
                    msg.addBuffer(nullBuffer);
                }
                if (remainingBytes > 0) {
                    msg.addBuffer(Buffer.alloc(remainingBytes));
                }
                msg.addAlignment(requireBytes);
    
                for(var i = 0; i < parameters.length; i++) {
                    if (parameters[i].value !== null) {
                        parameters[i].encode(msg);
                    }
                }
            } else {
                for(var i = 0; i < parameters.length; i++) {
                    parameters[i].encode(msg);
                    if (parameters[i].value !== null) {
                        msg.addInt(0);
                    }
                }
            }
        } else {
            msg.addBlr(blr);    // empty
            msg.addInt(0); // message number
            msg.addInt(0); // param count
        }
    
        if (op === Const.op_execute2) {
            var outputBlr = new BlrWriter(32);
    
            if (statement.output && statement.output.length) {
                CalcBlr(outputBlr, statement.output, true);
                msg.addBlr(outputBlr);
            } else {
                msg.addBlr(outputBlr); // empty
            }
            msg.addInt(0); // out_message_number = out_message_type
        }

        if (this.accept.protocolVersion >= Const.PROTOCOL_VERSION16) {
            // TODO impl statement timout
            msg.addInt(statement.options?.timeout || 0); // p_sqldata_timeout
        }

        if (this.accept.protocolVersion >= Const.PROTOCOL_VERSION18) {
            msg.addInt(statement.options?.scrollable ? 1 : 0); // p_sqldata_cursor_flags (1 = CURSOR_TYPE_SCROLLABLE)
        }

        if (this.accept.protocolVersion >= Const.PROTOCOL_VERSION19) {
            msg.addInt(statement.options?.maxInlineBlobSize !== undefined ? statement.options.maxInlineBlobSize : (this.options?.maxInlineBlobSize || 0)); // p_sqldata_inline_blob_size
        }
    
        callback!.statement = statement;
        this._queueEvent(callback);

        // Pipeline the cursor's first op_fetch behind op_execute, as fbclient
        // does with lazy send: both go out in one write and the server
        // answers them in order, which saves a round trip per SELECT. If
        // the execute fails, the server rejects the fetch too and fetchAll
        // never runs, so that second error is dropped with the batch.
        //
        // Only when this execute is the connection's only outstanding
        // request: otherwise the fetch would overtake requests issued while
        // the execute is in flight (another transaction's commit, say). On
        // Firebird 3, a read-committed fetch waits for an uncommitted row,
        // so a fetch queued ahead of that row's commit on the same
        // connection would never be answered.
        statement._prefetch = null;
        if (statement._prefetchNext && op === Const.op_execute && !this._isClosed && this._queue.length === 1) {
            const batch: PrefetchedBatch = { settled: false, waiter: null };
            statement._prefetch = batch;
            this.fetch(statement, transaction, resolveFetchSize(statement, this.options), function(err?: Error | null, ret?: any) {
                batch.settled = true;
                batch.err = err;
                batch.ret = ret;
                const waiter = batch.waiter;
                batch.waiter = null;
                if (waiter) waiter(err, ret);
            });
        }
        statement._prefetchNext = false;
    }




    /** `count` may be the callback itself when no fetch size is given. */
    fetch(statement: Statement, transaction: Transaction, count: number | string | QueueCallback | undefined, callback?: QueueCallback) {
    
        var msg = this._msg;
        var blr = this._blr;
    
        msg.pos = 0;
        blr.pos = 0;
    
        if (typeof count === 'function') {
            callback = count;
            count = undefined;
        }
    
        msg.addInt(Const.op_fetch);
        msg.addInt(statement.handle);
        CalcBlr(blr, statement.output, true);
        msg.addBlr(blr);
        msg.addInt(0); // message number
        msg.addInt((typeof count === 'number' ? count : Number(count)) || resolveFetchSize(statement, this.options)); // fetch count
    
        callback!.statement = statement;
        this._queueEvent(callback);
    }


    fetchScroll(statement: Statement, transaction: Transaction, direction: string | number, offset: number | QueueCallback | undefined, count?: number | QueueCallback, callback?: QueueCallback) {
        if (typeof count === 'function') {
            callback = count;
            count = undefined;
        }
        if (typeof offset === 'function') {
            callback = offset;
            offset = undefined;
            count = undefined;
        }

        var msg = this._msg;
        var blr = this._blr;
    
        msg.pos = 0;
        blr.pos = 0;
    
        let dirInt = 0;
        if (typeof direction === 'number') {
            dirInt = direction;
        } else if (typeof direction === 'string') {
            const dirUpper = direction.toUpperCase();
            switch (dirUpper) {
                case 'NEXT':     dirInt = 0; break;
                case 'PRIOR':    dirInt = 1; break;
                case 'FIRST':    dirInt = 2; break;
                case 'LAST':     dirInt = 3; break;
                case 'ABSOLUTE': dirInt = 4; break;
                case 'RELATIVE': dirInt = 5; break;
                default:
                    throw new Error('Invalid fetch direction: ' + direction);
            }
        }

        const offsetVal = offset || 0;
        const fetchCount = count || 1;

        msg.addInt(Const.op_fetch_scroll);
        msg.addInt(statement.handle);
        CalcBlr(blr, statement.output, true);
        msg.addBlr(blr);
        msg.addInt(0); // message number
        msg.addInt(fetchCount); // fetch count
        msg.addInt(dirInt); // fetch operation
        msg.addInt(offsetVal); // fetch position (offset)
    
        callback!.statement = statement;
        this._queueEvent(callback);
    }


    /**
     * The fb_feature_* bytes the server reports for this attachment
     * (fb_info_features). Asked once per connection with op_info_database,
     * and only on Protocol 16+ (Firebird 4): older servers answer an empty
     * list without a round trip. A failed probe also answers an empty list.
     */
    features(callback: (features: number[]) => void) {
        if (this._features !== undefined) {
            callback(this._features);
            return;
        }
        if (!this.accept || this.accept.protocolVersion < Const.PROTOCOL_VERSION16 || this._isClosed) {
            callback([]);
            return;
        }
        var waiters = this._featuresWaiters;
        if (waiters) {
            waiters.push(callback);
            return;
        }
        waiters = this._featuresWaiters = [callback];
        var self = this;
        this.databaseInfo([Const.fb_info_features, Const.isc_info_end], function(err?: Error | null, info?: WireResponse) {
            var features = err ? [] : parseInfoBytes(info && info.buffer, Const.fb_info_features);
            self._features = features;
            self._featuresWaiters = undefined;
            for (var i = 0; i < waiters!.length; i++)
                waiters![i](features);
        });
    }

    /**
     * Whether the server parses `:name` parameters itself (Firebird 6,
     * fb_feature_named_parameters). Servers older than Protocol 20 answer
     * false without a round trip; a failed probe also means false, since the
     * client-side rewrite works everywhere.
     */
    supportsNamedParameters(callback: (supported: boolean) => void) {
        if (!this.accept || this.accept.protocolVersion < Const.PROTOCOL_VERSION20) {
            callback(false);
            return;
        }
        this.features(function(features) {
            callback(features.indexOf(Const.fb_feature_named_parameters) !== -1);
        });
    }

    /**
     * Whether the server supports ALTER SESSION RESET (Firebird 4+,
     * fb_feature_session_reset).
     */
    supportsSessionReset(callback: (supported: boolean) => void) {
        this.features(function(features) {
            callback(features.indexOf(Const.fb_feature_session_reset) !== -1);
        });
    }

    /** op_info_database with the given info items. */
    databaseInfo(items: number[], callback?: QueueCallback) {
        if (this._isClosed)
            return this.throwClosed(callback);

        this._pending.push('databaseInfo');

        var msg = this._msg;
        var blr = this._blr;
        msg.pos = 0;
        blr.pos = 0;

        blr.addBytes(items);

        msg.addInt(Const.op_info_database);
        msg.addInt(this.dbhandle || 0);
        msg.addInt(0); // incarnation
        msg.addBlr(blr);
        msg.addInt(1024); // buffer_length

        this._queueEvent(callback);
    }


    /**
     * Query runtime information about a prepared statement via op_info_sql
     * (e.g. Const.RECORDS_INFO for the per-verb DML row counts). The
     * response is a plain op_response whose buffer holds the info clusters.
     */
    statementInfo(statement: Statement, items: number[], callback?: QueueCallback) {
        if (this._isClosed)
            return this.throwClosed(callback);

        this._pending.push('statementInfo');

        var msg = this._msg;
        var blr = this._blr;
        msg.pos = 0;
        blr.pos = 0;

        blr.addBytes(items);

        msg.addInt(Const.op_info_sql);
        msg.addInt(statement.handle);
        msg.addInt(0); // incarnation
        msg.addBlr(blr);
        msg.addInt(65535); // buffer_length

        this._queueEvent(callback);
    }


    /**
     * Resolve the pending blobAsText fetches of a decoded row batch
     * (ret.arrBlob) and write the text back into ret.data. Reads run
     * sequentially to respect Firebird's per-connection open-blob-handle
     * limit (issue #387). Used by fetchAll for cursors and by
     * transaction.execute for op_execute2 singletons (EXECUTE PROCEDURE /
     * RETURNING — issue #305, whose blobs never resolved before).
     */
    resolveTextBlobs(transaction: Transaction, ret: FetchResult | undefined, callback: (err?: Error | null) => void) {
        const self = this;
        const fns: PendingTextBlobResolver[] = (ret && ret.arrBlob) || [];
        if (!fns.length) {
            return callback();
        }
        const read = (index: number) => {
            if (index >= fns.length) {
                return callback();
            }
            fns[index](transaction).then((blob: ResolvedTextBlobInfo) => {
                // nestTables === true rows: the value lives in the
                // per-table sub-object, not on the row itself
                Xsql.setCell(Xsql.nestCell(ret!.data[blob.row] as Record<string, unknown>, blob.table), blob.column, applyTypeCast(
                    self.options, blob.meta || {},
                    parseValueIfJson(blob.value, self.options)));
                read(index + 1);
            }, callback);
        };
        read(0);
    }


    fetchAll(statement: Statement, transaction: Transaction, callback: Callback<unknown[]>) {
        const self = this;
        const custom = statement.options || {};
        const asStream = custom.asStream && custom.on;
        const fetchSize = resolveFetchSize(statement, this.options);
        const data: unknown[] | null = asStream ? null : [];
        let streamIndex = 0;
        const loop = (err?: Error | null, ret?: FetchResult) => {
            if (err) {
                callback(err);
                return;
            }

            if (ret && ret.data && ret.data.length) {
                self.resolveTextBlobs(transaction, ret, (blobErr?: Error | null) => {
                    if (blobErr) {
                        callback(blobErr);
                        return;
                    }

                    doSynchronousLoop(ret.data, (row, _i, next) => {
                        const pos = asStream ? streamIndex++ : (data!.push(row) - 1);
                        if (asStream) {
                            executeStreamRow(custom, row, pos, statement.output, next);
                        } else {
                            next();
                        }
                    }, (streamErr) => {
                        if (streamErr) {
                            callback(streamErr);
                            return;
                        }

                        if (ret.fetched) {
                            callback(undefined, data || []);
                        } else {
                            self.fetch(statement, transaction, fetchSize, loop);
                        }
                    });
                });
                return;
            }

            if (ret && ret.fetched) {
                callback(undefined, data || []);
            } else {
                self.fetch(statement, transaction, fetchSize, loop);
            }
        };

        const prefetched = statement._prefetch;
        statement._prefetch = null;
        if (prefetched) {
            if (prefetched.settled) loop(prefetched.err, prefetched.ret);
            else prefetched.waiter = loop;
            return;
        }
        this.fetch(statement, transaction, fetchSize, loop);
    }



    openBlob(blob: Quad, transaction: Transaction, callback: QueueCallback) {
        var msg = this._msg;
        msg.pos = 0;
        msg.addInt(Const.op_open_blob);
        msg.addInt(transaction.handle);
        msg.addQuad(blob);
        this._queueEvent(callback);
    }


    closeBlob(blob: { handle: number }, callback?: QueueCallback, defer = true) {
        var msg = this._msg;
        msg.pos = 0;
        msg.addInt(Const.op_close_blob);
        msg.addInt(blob.handle);
        this._queueEvent(callback, defer);
    }


    getSegment(blob: { handle: number }, callback: QueueCallback) {
        var msg = this._msg;
        msg.pos = 0;
        msg.addInt(Const.op_get_segment);
        msg.addInt(blob.handle);
        msg.addInt(this.options.blobReadChunkSize || 1024); // buffer length (max 65535)
        msg.addInt(0); // ???
        this._queueEvent(callback);
    }


    createBlob2(transaction: Transaction, callback: QueueCallback) {
        var msg = this._msg;
        msg.pos = 0;
        msg.addInt(Const.op_create_blob2);
        msg.addInt(0);
        msg.addInt(transaction.handle);
        msg.addInt(0);
        msg.addInt(0);
        this._queueEvent(callback);
    }


    batchSegments(blob: { handle: number }, buffer: Buffer, callback: QueueCallback) {
        var msg = this._msg;
        var blr = this._blr;
        msg.pos = 0;
        blr.pos = 0;
        msg.addInt(Const.op_batch_segments);
        msg.addInt(blob.handle);
        msg.addInt(buffer.length + 2);
        blr.addBuffer(buffer);
        msg.addBlr(blr);
        this._queueEvent(callback);
    }


    /**
     * Create a transaction blob, upload `value` (Buffer, string, or a
     * JSON-able object) and deliver its quad id. executeBatch's blob
     * pre-pass uses this: batch messages reference pre-created transaction
     * blobs (the batch parameter buffer's default BLOB_NONE policy), just
     * like the classic execute path stores blob params.
     */
    uploadBlob(transaction: Transaction, value: unknown, callback: (err?: Error | null, oid?: Quad) => void) {
        var self = this;
        var b: Buffer;
        if (Buffer.isBuffer(value)) {
            b = value;
        } else if (typeof value === 'string') {
            b = Xsql.encodeConnectionText(this.options, value);
        } else {
            b = Xsql.encodeConnectionText(this.options, JSON.stringify(value));
        }

        self.createBlob2(transaction, function(err?: Error | null, blob?: BlobHandle) {
            if (err) {
                return callback(err);
            }
            var chunkSize = self.options.blobChunkSize || 1024;
            // bufferReader's next() drops errors — capture the first segment
            // failure so a truncated upload is never reported as success
            var segmentError: Error | null = null;
            bufferReader(b, chunkSize, function(part, next) {
                self.batchSegments(blob!, part, function(segErr?: Error | null) {
                    if (segErr && !segmentError) {
                        segmentError = segErr;
                    }
                    next();
                });
            }, function() {
                self.closeBlob(blob!, function(closeErr?: Error | null) {
                    callback(segmentError || closeErr, blob!.oid);
                }, false);
            });
        });
    }


    svcattach(options: InternalOptions, callback?: Callback<ServiceManager>, svc?: ServiceManager) {
        this._lowercase_keys = options.lowercase_keys || Const.DEFAULT_LOWERCASE_KEYS;
        var database = options.database || options.filename;
        var user = options.user || Const.DEFAULT_USER;
        var password = options.password || Const.DEFAULT_PASSWORD;
        var role = options.role;
        var msg = this._msg;
        var blr = this._blr;
        msg.pos = 0;
        blr.pos = 0;
    
        blr.addBytes([Const.isc_dpb_version2, Const.isc_dpb_version2]);
        blr.addString(Const.isc_dpb_lc_ctype, 'UTF8', Const.DEFAULT_ENCODING);
        
        // For Firebird 3+ (protocol 13+), add UTF-8 filename flag to ensure all DPB strings are handled with UTF-8
        if (this.accept.protocolVersion >= Const.PROTOCOL_VERSION13) {
            blr.addByte(Const.isc_dpb_utf8_filename);
            blr.addByte(0);
        }
        
        blr.addString(Const.isc_dpb_user_name, user, Const.DEFAULT_ENCODING);
        // Protocol 13+ (Firebird 3+) authenticated in op_connect; sending the
        // password again here would put it on the wire in clear whenever wire
        // encryption is off. Older servers still need it, as in attach().
        if (this.accept.protocolVersion < Const.PROTOCOL_VERSION13) {
            if (this.accept.protocolVersion === Const.PROTOCOL_VERSION10) {
                blr.addString(Const.isc_dpb_password, password, Const.DEFAULT_ENCODING);
            } else {
                blr.addString(Const.isc_dpb_password_enc, crypt.crypt(password, Const.LEGACY_AUTH_SALT).substring(2), Const.DEFAULT_ENCODING);
            }
        }
        blr.addByte(Const.isc_dpb_dummy_packet_interval);
        blr.addByte(4);
        blr.addBytes([120, 10, 0, 0]); // FROM DOT NET PROVIDER
        if (role)
            blr.addString(Const.isc_dpb_sql_role_name, role, Const.DEFAULT_ENCODING);
    
        msg.addInt(Const.op_service_attach);
        msg.addInt(0);
        msg.addString(Const.DEFAULT_SVC_NAME, Const.DEFAULT_ENCODING); // only local for moment
        msg.addBlr(this._blr);
    
        var self = this;
    
        var cb: QueueCallback = function (err?: Error | null, ret?: ServiceManager & WireResponse) {
    
            if (err) {
                doError(err, callback);
                return;
            }
    
            self.svchandle = ret!.handle;
            if (callback)
                callback(undefined, ret);
        };
    
        // For reconnect
        if (svc) {
            svc.connection = this;
            cb.response = svc;
        } else {
            cb.response = new ServiceManager(this);
            cb.response.removeAllListeners('error');
            cb.response.on('error', noop);
        }
    
        this._queueEvent(cb);
    }


    svcstart(spbaction: BlrWriter, callback: QueueCallback | undefined) {
        var msg = this._msg;
        var blr = this._blr;
        msg.pos = 0;
        msg.addInt(Const.op_service_start);
        msg.addInt(this.svchandle!);
        msg.addInt(0)
        msg.addBlr(spbaction);
        this._queueEvent(callback);
    }


    svcquery(spbquery: number[], resultbuffersize: number, timeout: number | undefined, callback: QueueCallback | undefined) {
        if (resultbuffersize > Const.MAX_BUFFER_SIZE) {
            doError(new Error('Buffer is too big'), callback);
            return;
        }
    
        var msg = this._msg;
        var blr = this._blr;
        msg.pos = 0;
        blr.pos = 0;
        blr.addByte(Const.isc_spb_current_version);
        //blr.addByteInt32(Const.isc_info_svc_timeout, timeout);
        msg.addInt(Const.op_service_info);
        msg.addInt(this.svchandle!);
        msg.addInt(0);
        msg.addBlr(blr);
        blr.pos = 0
        blr.addBytes(spbquery);
        msg.addBlr(blr);
        msg.addInt(resultbuffersize);
        this._queueEvent(callback);
    }


    svcdetach(callback: Callback<WireResponse> | undefined, _force?: boolean) {
        var self = this;

        self._isUsed = false;
        self._isDetach = true;

        if (self._isClosed) {
            delete (self.svchandle);
            doError(new Error('Connection is closed.'), callback);
            return;
        }
    
        var msg = self._msg;
    
        msg.pos = 0;
        msg.addInt(Const.op_service_detach);
        msg.addInt(this.svchandle!); // Database Object ID
    
        self._queueEvent(function (err?: Error | null, ret?: WireResponse) {
            delete (self.svchandle);
            if (callback)
                callback(err, ret);
        });
    }



    auxConnection(eventid: number | Callback<AuxSocketInfo>, callback?: Callback<AuxSocketInfo>) {
        if (typeof eventid === 'function') {
            // Preserve the older auxConnection(callback) call shape; plain
            // auxiliary connections historically used event id 0.
            callback = eventid;
            eventid = 0;
        }
        var self = this;
        if (self._isClosed)
            return this.throwClosed(callback);
        var msg = self._msg;
        msg.pos = 0;
        msg.addInt(Const.op_connect_request);
        msg.addInt(1); // async
        msg.addInt(self.dbhandle!);
        msg.addInt(eventid);
        if (process.env.FIREBIRD_DEBUG) {
            console.log('[fb-debug] auxConnection: sending op_connect_request(53) dbhandle=%d eventid=%d queue_before=%d xdr_saved=%s',
                self.dbhandle, eventid, self._queue.length, Boolean(self._xdr));
        }
        function cb(err?: Error | null, ret?: WireResponse) {
    
            if (err) {
                if (process.env.FIREBIRD_DEBUG) {
                    console.log('[fb-debug] auxConnection: op_connect_request error: %s queue=%d', err.message, self._queue.length);
                }
                doError(err, callback);
                return;
            }
            var buf = ret!.buffer!;
            var socket_info: AuxSocketInfo;
            if (self.options.socketPath) {
                // Over a Unix domain socket the server answers with the path
                // of a second socket it listens on for this event channel
                // (fb_event.<pid>.<n> next to RemoteServiceUnixSocket).
                // The path is in the server's filesystem view; Firebird always
                // puts it in the directory of the main socket, so resolve the
                // name against the directory of our own socketPath (which
                // also works when the socket is bind-mounted from a
                // container under another path).
                var advertised = buf.toString('utf8');
                var name = advertised.slice(Math.max(advertised.lastIndexOf('/'), advertised.lastIndexOf('\\')) + 1);
                socket_info = { family: 0, port: 0, host: '', path: path.join(path.dirname(self.options.socketPath), name) };
            } else {
                socket_info = {
                    family: buf.readInt16BE(0),
                    port: buf.readUInt16BE(2),
                    host: buf.readUInt8(4) + '.' + buf.readUInt8(5) + '.' + buf.readUInt8(6) + '.' + buf.readUInt8(7)
                };
            }

            if (process.env.FIREBIRD_DEBUG) {
                console.log('[fb-debug] auxConnection: op_response ok → aux family=%d port=%d host=%s queue=%d',
                    socket_info.family, socket_info.port, socket_info.host, self._queue.length);
            }
    
            callback!(undefined, socket_info);
        }
        this._queueEvent(cb);
    }


    queEvents(events: Record<string, number>, eventid: number, callback: Callback<WireResponse>) {
        var self = this;
        if (this._isClosed)
            return this.throwClosed(callback);
        var msg = this._msg;
        var blr = this._blr;
        blr.pos = 0;
        msg.pos = 0;
        msg.addInt(Const.op_que_events);
        msg.addInt(this.dbhandle!);
        // prepare EPB
        blr.addByte(1) // epb_version
        for (var event in events) {
            var event_buffer = Buffer.from(event, 'utf8');
            if (event_buffer.length < 1 || event_buffer.length > 127) {
                doError(new Error('Firebird event names must be between 1 and 127 UTF-8 bytes.'), callback);
                return;
            }
            blr.addByte(event_buffer.length);
            blr.addBytes(event_buffer);
            blr.addInt32(events[event]);
        }
        msg.addBlr(blr);    // epb    
        msg.addInt(0);    // ast
        msg.addInt(0);   // args
        msg.addInt(eventid);
        
        function cb(err?: Error | null, ret?: WireResponse) {
            if (err) {
                doError(err, callback);
                return;
            }
            
            callback(null, ret);
        }
        
        this._queueEvent(cb);
    }


    closeEvents(eventid: number, callback: Callback<WireResponse>) {
        var self = this;
        if (this._isClosed)
            return this.throwClosed(callback);
        var msg = self._msg;
        msg.pos = 0;
        msg.addInt(Const.op_cancel_events);
        msg.addInt(self.dbhandle!);
        msg.addInt(eventid);
    
        function cb(err?: Error | null, _ret?: WireResponse) {
            if (err) {
                doError(err, callback);
                return;
            }
    
            callback(null);
        }
    
        this._queueEvent(cb);
    }

}

// Reverse-lookup table: opcode number → name for FIREBIRD_DEBUG trace logging.
const opcodeNames = Object.fromEntries(
    Object.entries(Const).filter(([k]) => k.startsWith('op_')).map(([k, v]) => [v, k])
);

export type DecodedWirePacket = WireResponse & FetchResult & {
    _isOpEvent?: boolean;
    batchCompletion?: BatchCompletionState;
};

export type PipeableBlobEmitter = Events.EventEmitter & {
    pipe: (stream: NodeJS.WritableStream) => void;
};

export type BlobFetchCallback = (
    err: Error | null | undefined,
    name?: string | number,
    emitter?: PipeableBlobEmitter,
    row?: number
) => void;

function decodeResponse(
    data: XdrReader,
    callback: QueueCallback | undefined,
    cnx: Connection,
    lowercase_keys: boolean | undefined,
    cb: (err?: Error | null, obj?: Partial<DecodedWirePacket> | AcceptPacket) => void
) {
    // Once the response has been handed to cb, a RangeError reaching the
    // catch below was thrown by the callback chain, not by reading a
    // truncated packet, and must not be reported as an incomplete packet.
    let delivered = false;
    const deliver = cb;
    cb = function (err?: Error | null, obj?: Partial<DecodedWirePacket> | AcceptPacket) {
        delivered = true;
        return deliver(err, obj);
    };

    try {
        do {
            var r = data.r || data.readInt();
            if (data.r) {
                data.r = null;
            }
            if (r === Const.op_dummy) {
                continue;
            }
            if (r === Const.op_inline_blob) {
                readInlineBlob(data, cnx);
                r = Const.op_dummy; // Continue loop to read next opcode
            }
        } while (r === Const.op_dummy);

        if (process.env.FIREBIRD_DEBUG) {
            console.log('[fb-debug] decodeResponse: opcode=%d(%s) pos=%d buflen=%d',
                r, opcodeNames[r] || 'unknown', data.pos, data.buffer.length);
        }

        var item: Xsql.SQLVarBase, op: number, response: WireResponse;
        // Service-manager attachments hardcode isc_dpb_lc_ctype = UTF8, so only
        // database connections decode status-vector strings in options.encoding.
        const textOptions = cnx && cnx.options && !cnx.svc && !cnx.options.manager
            ? cnx.options
            : undefined;

        switch (r) {
            case Const.op_reject: {
                var errReject = new Error('Connection rejected by Firebird server');
                doError(errReject, callback);
                return cb(errReject);
            }
            case Const.op_response:

                if (callback) {
                    response = callback.response || {};
                } else {
                    response = {};
                }

                let loop = function (err?: Error | null) {
                    if (err) {
                        return cb(err);
                    } else {
                        if (callback && callback.lazy_count) {
                            callback.lazy_count--;
                            if (callback.lazy_count > 0) {
                                r = data.readInt(); // Read new op
                                parseOpResponse(data, response, loop, textOptions);
                            } else {
                                cb(null, response);
                            }
                        } else {
                            cb(null, response);
                        }
                    }
                };
                // Parse normal and lazy response
                return parseOpResponse(data, response, loop, textOptions);
            case Const.op_batch_cs: {
                // Batch completion state (response to op_batch_exec):
                // statement, reccount, updates count, vectors count, errors
                // count, then the update-count array, the (recnum + status
                // vector) pairs and finally the status-less error recnums.
                var statementHandle = data.readInt();
                var recordCount = data.readInt();
                var updatesCount = data.readInt();
                var vectorsCount = data.readInt();
                var simpleErrorsCount = data.readInt();

                var updateCounts: number[] = new Array(updatesCount);
                for (var bi = 0; bi < updatesCount; bi++) {
                    updateCounts[bi] = data.readInt();
                }

                var detailedErrors: Array<{ recordNumber: number; error: Error }> = [];
                for (var bi = 0; bi < vectorsCount; bi++) {
                    var recordNumber = data.readInt();
                    var vector = readStatusVector(data, textOptions);
                    var recordError: FbError = new Error(lookupMessages(vector.status) || 'Batch record failed');
                    if (vector.status.length) {
                        recordError.gdscode = vector.status[0].gdscode;
                        recordError.gdsparams = vector.status[0].params;
                    }
                    if (vector.sqlcode !== undefined) {
                        recordError.sqlcode = vector.sqlcode;
                    }
                    detailedErrors.push({ recordNumber: recordNumber, error: recordError });
                }

                var errorRecordNumbers: number[] = [];
                for (var bi = 0; bi < simpleErrorsCount; bi++) {
                    errorRecordNumbers.push(data.readInt());
                }

                var completion: BatchCompletionState = {
                    statementHandle,
                    recordCount,
                    updateCounts,
                    detailedErrors,
                    errorRecordNumbers
                };

                return cb(null, { batchCompletion: completion });
            }
            case Const.op_fetch_response:
            case Const.op_sql_response: {
                // fetch/sql_response entries always carry their statement
                var statement = callback!.statement!;
                var output = statement.output;
                var custom = statement.options || {};
                var isOpFetch = r === Const.op_fetch_response;
                statement.nbrowsfetched = statement.nbrowsfetched || 0;

                // Resumable decode (roadmap A1). A fetch response for a large
                // batch spans many TCP chunks. When the buffer runs out mid-row,
                // the decode suspends at the start of that row (or of the
                // header that follows a complete row): the rows decoded so far
                // stay on the reader, and the 'data' handler keeps only the
                // bytes from that checkpoint on. The next chunk resumes there
                // instead of re-decoding (and re-copying) the whole packet, so
                // each row is decoded, emitted and counted exactly once.
                var resume = data.fresume;
                var arrBlob: PendingTextBlobResolver[];
                var sqlResponseTrailerPending = false;

                if (resume) {
                    arrBlob = data.farrblob!;
                } else {
                    // Decode state left by an earlier packet in the same data
                    // event (e.g. fstatus=100 / fcount=0 from a completed
                    // fetch) must not leak into this one (issue #341).
                    delete data.fcols;
                    delete data.ftables;
                    arrBlob = [];
                    data.fstatus = isOpFetch ? data.readInt() : 0;
                    data.fcount = data.readInt();
                    data.frows = [];

                    if (custom.asObject) {
                        const nest = Xsql.resolveNestTables(custom, cnx.options);
                        const transform = Xsql.resolveKeyTransform(custom, cnx.options);
                        const columnKeys = Xsql.computeColumnKeys(output, nest, lowercase_keys, transform);
                        data.fcols = columnKeys.map((k) => k.key);
                        if (nest === true) {
                            // computeColumnKeys always sets table when nesting
                            data.ftables = columnKeys.map((k) => k.table!);
                        }
                    }

                    // op_sql_response (op_execute2) is always followed by an
                    // op_response carrying the execute status vector. The row
                    // loop below consumes it after the last row, but with zero
                    // rows (e.g. INSERT ... RETURNING failing on a constraint)
                    // it stays in the buffer, shifting every later response to
                    // the wrong callback and poisoning the connection (#341).
                    sqlResponseTrailerPending = !isOpFetch && !data.fcount;
                }
                data.fresume = undefined;
                data.fcheckpoint = undefined;
                data.farrblob = undefined;

                const frows = data.frows!;
                const fcols = data.fcols;
                const ftables = data.ftables;
                const lowerV13 = statement.connection.accept.protocolVersion <  Const.PROTOCOL_VERSION13;
                const nullBitsLen = (output.length + 7) >>> 3;
                const decodeOptions = custom.dateStrings !== undefined || custom.temporal !== undefined
                    ? Object.assign({}, cnx.options,
                        custom.dateStrings !== undefined ? { dateStrings: custom.dateStrings } : null,
                        custom.temporal !== undefined ? { temporal: custom.temporal } : null)
                    : cnx.options;

                // Park the decode at `at` and report an incomplete packet. The
                // blob resolvers pushed by a partially decoded row are dropped:
                // the row is decoded again, whole, on resume.
                const suspend = function (at: number, phase: 'row' | 'trailer', blobMark: number) {
                    arrBlob.length = blobMark;
                    data.pos = at;
                    data.r = r;
                    data.fresume = phase;
                    data.fcheckpoint = at;
                    data.farrblob = arrBlob;
                    return cb(new RangeError('Packet is not complete'));
                };

                var phase = resume || 'row';
                var checkpoint: number;

                while (true) {
                    if (phase === 'row') {
                        if (!data.fcount || data.fstatus === 100) {
                            break;
                        }

                        checkpoint = data.pos;
                        const blobMark = arrBlob.length;
                        const rowIndex = frows.length;
                        const frow: any = custom.asObject ? {} : new Array(output.length);
                        // inline blob data used by this row, released once the row is complete
                        let inlineUsed: string[] | undefined;

                        try {
                            let nullBitSet;
                            if (!lowerV13) {
                                nullBitSet = new BitSet(data.readBuffer(nullBitsLen, false)!);
                                data.readBuffer((4 - nullBitsLen) & 3, false); // Skip padding
                            }

                            for (let column = 0, length = output.length; column < length; column++) {
                                item = output[column];
                                const key = custom.asObject ? fcols![column] : column;

                                if (!lowerV13 && nullBitSet!.get(column)) {
                                    // ftables is only set when nestTables === true, so
                                    // the default path writes straight into the row
                                    Xsql.setCell(ftables ? Xsql.nestCell(frow, ftables[column]) : frow, key,
                                        applyTypeCast(cnx.options, item, null));
                                    continue;
                                }

                                let value: unknown = item.decode(data, lowerV13, decodeOptions);
                                // text blobs resolved by blobAsText run through the
                                // typeCast hook once the text arrives (see fetchAll),
                                // not here where the value is still a pending fetch
                                let pendingTextBlob = false;

                                if (item.type === Const.SQL_BLOB && value !== null) {
                                    const blobQuad = value as Quad;
                                    let inline: Buffer | undefined;
                                    if (cnx._inlineBlobs && cnx._inlineBlobs.size) {
                                        const inlineKey = blobQuad.high + ':' + blobQuad.low;
                                        inline = cnx._inlineBlobs.get(inlineKey);
                                        if (inline) {
                                            (inlineUsed || (inlineUsed = [])).push(inlineKey);
                                        }
                                    }
                                    if (item.subType === Const.isc_blob_text && cnx.options.blobAsText) {
                                        const textBlobFn = fetch_blob_async_transaction(statement, blobQuad, key, rowIndex, item,
                                            ftables && ftables[column], inline);
                                        arrBlob.push(textBlobFn);
                                        value = textBlobFn;
                                        pendingTextBlob = true;
                                    } else {
                                        value = fetch_blob_async(statement, blobQuad, key, rowIndex, inline);
                                    }
                                }

                                Xsql.setCell(ftables ? Xsql.nestCell(frow, ftables[column]) : frow, key, pendingTextBlob
                                    ? value
                                    : applyTypeCast(cnx.options, item, parseValueIfJson(value, cnx.options)));
                            }
                        } catch (e) {
                            // incomplete packet read
                            return suspend(checkpoint, 'row', blobMark);
                        }

                        // Opaque reads (VARCHAR, arrays) slice silently past the
                        // end of a short buffer: a row that ran over it is truncated.
                        if (data.pos > data.buffer.length) {
                            return suspend(checkpoint, 'row', blobMark);
                        }

                        // ToDo: emit "row" with blob subtype string decoded
                        // use: frow['fieldBlob'](transaction?).then(({ value }) => console.log(value))
                        // arg "transaction" is optional
                        if (inlineUsed) {
                            // kept until the row is complete: a suspended row
                            // is decoded again on resume and needs them again
                            for (const k of inlineUsed) {
                                cnx._inlineBlobs!.delete(k);
                            }
                        }
                        statement.connection.db.emit('row', frow, statement.nbrowsfetched, custom.asObject);
                        frows.push(frow);
                        statement.nbrowsfetched++;
                        phase = 'trailer';
                    }

                    // the header after a row: the next row's status and count
                    // (op_fetch_response), or the execute status (op_sql_response)
                    checkpoint = data.pos;
                    try {
                        op = data.readInt();
                        // the server sends a row's inline blobs right before
                        // the row, so they also arrive between the rows of a batch
                        while (op === Const.op_inline_blob) {
                            readInlineBlob(data, cnx);
                            op = data.readInt();
                        }
                        if (isOpFetch) {
                            if (op === Const.op_response) {
                                return parseOpResponse(data, {}, cb, textOptions);
                            }
                            const fstatus = data.readInt();
                            data.fcount = data.readInt();
                            data.fstatus = fstatus;
                        } else {
                            if (op === Const.op_response) {
                                parseOpResponse(data, {}, undefined, textOptions);
                            }
                            data.fcount!--;
                        }
                    } catch (e) {
                        if (delivered) {
                            // thrown by cb above (trailing op_response), not a short read
                            throw e;
                        }
                        return suspend(checkpoint, 'trailer', arrBlob.length);
                    }
                    phase = 'row';
                }

                if (sqlResponseTrailerPending) {
                    op = data.readInt();
                    if (op === Const.op_response) {
                        response = {};
                        parseOpResponse(data, response, undefined, textOptions);
                        if (response.status) {
                            return cb(null, response);
                        }
                    }
                }

                // ToDo: emit "result" with blob subtype string decoded
                statement.connection.db.emit('result', frows, arrBlob);
                return cb(null, {data: frows, fetched: Boolean(!isOpFetch || data.fstatus === 100), arrBlob});
            }
            case Const.op_accept:
            case Const.op_cond_accept:
            case Const.op_accept_data:
                let accept: AcceptPacket = {
                    protocolVersion: data.readInt(),
                    protocolArchitecture: data.readInt(),
                    protocolMinimumType: data.readInt(),
                    compress: false,
                    pluginName: '',
                    authData: '',
                    sessionKey: ''
                };

                accept.compress = (accept.protocolMinimumType & Const.pflag_compress) !== 0;
                accept.protocolMinimumType = accept.protocolMinimumType & Const.ptype_mask;
                //accept.compress = (accept.acceptType & pflag_compress) !== 0; // TODO Handle zlib compression
                if (accept.protocolVersion < 0) {
                    accept.protocolVersion = (accept.protocolVersion & Const.FB_PROTOCOL_MASK) | Const.FB_PROTOCOL_FLAG;
                }

                if (r === Const.op_cond_accept || r === Const.op_accept_data) {
                    var d = new BlrReader(data.readArray()!);
                    accept.pluginName = data.readString(Const.DEFAULT_ENCODING);
                    var is_authenticated = data.readInt();
                    var keys = data.readArray(); // keys (clumplet buffer with plugin names + binary ChaCha IVs)
                    if (keys && keys.length) {
                        accept.keys = keys;
                    }

                    if (is_authenticated === 0) {
                        if (cnx._authPlugins && cnx._authPlugins.indexOf(accept.pluginName) === -1) {
                            var errRefused = authPluginRefused(accept.pluginName, cnx._authPlugins);
                            doError(errRefused, callback);
                            return cb(errRefused);
                        }
                        if (cnx.options.pluginName && cnx.options.pluginName !== accept.pluginName) {
                            var errPlugin = new Error('Server don\'t accept plugin : ' + cnx.options.pluginName + ', but support : ' + accept.pluginName);
                            doError(errPlugin, callback);
                            return cb(errPlugin);
                        }

                        if (Const.AUTH_PLUGIN_SRP_LIST.indexOf(accept.pluginName) !== -1 && !cnx.clientKeys) {
                            var errPlugin = new Error('Server accepted plugin : ' + accept.pluginName + ', but client did not initialize SRP keys');
                            doError(errPlugin, callback);
                            return cb(errPlugin);
                        }

                        if (Const.AUTH_PLUGIN_SRP_LIST.indexOf(accept.pluginName) !== -1) {
                            var crypto: Record<string, string> = {
                                Srp: 'sha1',
                                Srp256: 'sha256',
                                Srp384: 'sha384',
                                Srp512: 'sha512'
                            };
                            accept.srpAlgo = crypto[accept.pluginName];

                            if (!d.buffer) {
                                cnx._pendingAccept = accept;
                                cnx.sendOpContAuth(
                                    cnx.clientKeys!.public.toString(16),
                                    Const.DEFAULT_ENCODING,
                                    accept.pluginName
                                );
                                return;
                            }

                            // Check buffer contains salt
                            var saltLen = d.buffer.readUInt16LE(0);
                            if (saltLen > 32 * 2) {
                                console.log('salt to long'); // TODO : Throw error
                            }

                            // Check buffer contains key
                            if (d.buffer.length < saltLen + 4) {
                                var errBuf = new Error('Invalid buffer size for ' + accept.pluginName + ' login');
                                doError(errBuf, callback);
                                return cb(errBuf);
                            }
                            // Layout is [u16 saltLen][salt][u16 keyLen][B], unpadded:
                            // Firebird strips leading zeros from the salt, so it is
                            // not always 64 chars and B must not be 4-byte aligned.
                            var keyLen = d.buffer.readUInt16LE(saltLen + 2);
                            var keyStart = saltLen + 4;

                            // Server keys
                            cnx.serverKeys = {
                                salt: d.buffer.slice(2, saltLen + 2).toString('utf8'),
                                public: BigInt('0x' + d.buffer.slice(keyStart, keyStart + keyLen).toString('utf8')),
                                pluginName: accept.pluginName
                            };

                            if (process.env.FIREBIRD_DEBUG) {
                                console.log('--- DEBUG SRP Handshake ---');
                                console.log('salt:', cnx.serverKeys!.salt);
                                console.log('server public key:', cnx.serverKeys!.public.toString(16));
                                console.log('client public key:', cnx.clientKeys!.public.toString(16));
                                console.log('hashAlgo:', accept.srpAlgo);
                            }

                            const _t1 = Date.now();
                            var proof = srp.clientProof(
                                cnx.options.user!.toUpperCase(),
                                cnx.options.password!,
                                cnx.serverKeys!.salt,
                                cnx.clientKeys!.public,
                                cnx.serverKeys!.public,
                                cnx.clientKeys!.private,
                                accept.srpAlgo
                            );

                            if (process.env.FIREBIRD_DEBUG) {
                                // Never log the private key or the session key: the
                                // session key is the wire-encryption key material.
                                console.log('client proof M1:', proof.authData.toString(16));
                            }

                            if (process.env.FIREBIRD_DEBUG) {
                                console.log('[fb-debug] srp.clientProof(%s): %dms', accept.srpAlgo, Date.now() - _t1);
                            }

                            accept.authData = proof.authData.toString(16);
                            accept.sessionKey = proof.clientSessionKey;
                        } else if (accept.pluginName === Const.AUTH_PLUGIN_LEGACY) {
                            accept.authData = crypt.crypt(cnx.options.password!, Const.LEGACY_AUTH_SALT).substring(2);
                        } else {
                            var errUnknownPlugin = new Error('Unknow auth plugin : ' + accept.pluginName);
                            doError(errUnknownPlugin, callback);
                            return cb(errUnknownPlugin);
                        }
                    } else {
                        accept.authData = '';
                        accept.sessionKey = '';
                    }
                }

                if (accept.compress) {
                    cnx._socket.enableCompression();
                }

                if (process.env.FIREBIRD_DEBUG) {
                    console.log('[fb-debug] auth: %s received plugin=%s proto=%d t=%dms',
                        r === Const.op_cond_accept ? 'op_cond_accept' : r === Const.op_accept_data ? 'op_accept_data' : 'op_accept',
                        accept.pluginName, accept.protocolVersion,
                        cnx._authStartTime ? Date.now() - cnx._authStartTime : -1);
                }

                // For op_cond_accept: send op_cont_auth and wait for response
                if (r === Const.op_cond_accept && accept.authData) {
                    cnx._pendingAccept = accept;
                    if (process.env.FIREBIRD_DEBUG) {
                        console.log('[fb-debug] auth: sending op_cont_auth plugin=%s t=%dms',
                            accept.pluginName, cnx._authStartTime ? Date.now() - cnx._authStartTime : -1);
                    }
                    cnx.sendOpContAuth(
                        accept.authData,
                        Const.DEFAULT_ENCODING,
                        accept.pluginName
                    );
                    return; // Don't call cb - queue stays for op_response
                }

                return cb(undefined, accept);
            case Const.op_cont_auth:
                var d = new BlrReader(data.readArray()!);
                var pluginName = data.readString(Const.DEFAULT_ENCODING);
                if (cnx._authPlugins && pluginName && cnx._authPlugins.indexOf(pluginName) === -1) {
                    // Answer nothing: a switch to a plugin the caller refused
                    // fails before any credential for it leaves the client.
                    var errContRefused = authPluginRefused(pluginName, cnx._authPlugins);
                    doError(errContRefused, callback);
                    return cb(errContRefused);
                }
                data.readString(Const.DEFAULT_ENCODING); // plist
                var pkey = data.readArray(); // pkey
                if (pkey && pkey.length && cnx._pendingAccept) {
                    cnx._pendingAccept.keys = pkey;
                }

                if (process.env.FIREBIRD_DEBUG) {
                    console.log('[fb-debug] auth: op_cont_auth received plugin=%s pendingAccept=%s t=%dms',
                        pluginName,
                        cnx._pendingAccept ? cnx._pendingAccept.pluginName : 'none',
                        cnx._authStartTime ? Date.now() - cnx._authStartTime : -1);
                }

                // During SRP mutual authentication, the server sends op_cont_auth
                // with its proof (M2) after receiving the client's proof (M1).
                // When we have an active auth exchange for this plugin:
                if (cnx._pendingAccept && (cnx._pendingAccept.pluginName === pluginName || Const.AUTH_PLUGIN_SRP_LIST.indexOf(pluginName) !== -1)) {
                    if (cnx._pendingAccept.pluginName !== pluginName) {
                        cnx._pendingAccept.pluginName = pluginName;
                    }
                    // The server can switch SRP hash variants mid-handshake: after
                    // the client answers with e.g. Srp256, some accounts make the
                    // server come back with a fresh op_cont_auth naming a different
                    // SRP plugin (e.g. plain Srp/sha1), reusing the same salt/B.
                    // That must be treated as a brand-new challenge - recomputing
                    // the proof with the new plugin's hash algorithm - rather than
                    // as the server's M2 proof, otherwise the client silently waits
                    // forever for an op_accept the server will never send (#254).
                    if (!cnx.serverKeys || cnx.serverKeys!.pluginName !== pluginName) {
                        // An empty op_cont_auth naming an SRP plugin means the
                        // server has moved on to that plugin in its AuthServer
                        // chain (e.g. `Legacy_Auth, Srp256, Srp` after Legacy_Auth
                        // failed) and asks the client to start it: answer with our
                        // public key A, then the server replies with salt + B (#438).
                        if (!d.buffer || d.buffer.length === 0) {
                            if (!cnx.clientKeys) {
                                cnx.clientKeys = srp.clientSeed();
                            }
                            cnx.serverKeys = undefined;
                            if (process.env.FIREBIRD_DEBUG) {
                                console.log('[fb-debug] auth: server switched to %s, sending client public key t=%dms',
                                    pluginName,
                                    cnx._authStartTime ? Date.now() - cnx._authStartTime : -1);
                            }
                            cnx.sendOpContAuth(
                                cnx.clientKeys!.public.toString(16),
                                Const.DEFAULT_ENCODING,
                                pluginName
                            );
                            return; // wait for op_cont_auth carrying salt + B
                        }

                        // Check buffer contains salt
                        if (d.buffer.length < 4) {
                            var errShort = new Error('Invalid buffer size for ' + pluginName + ' login');
                            doError(errShort, callback);
                            return cb(errShort);
                        }
                        var saltLen = d.buffer.readUInt16LE(0);
                        if (saltLen > 32 * 2) {
                            console.log('salt to long'); // TODO : Throw error
                        }

                        // Check buffer contains key
                        if (d.buffer.length < saltLen + 4) {
                            var errBuf = new Error('Invalid buffer size for ' + pluginName + ' login');
                            doError(errBuf, callback);
                            return cb(errBuf);
                        }
                        // Unpadded [u16 saltLen][salt][u16 keyLen][B], see op_cond_accept
                        var keyLen = d.buffer.readUInt16LE(saltLen + 2);
                        var keyStart = saltLen + 4;

                        // Server keys
                        cnx.serverKeys = {
                            salt: d.buffer.slice(2, saltLen + 2).toString('utf8'),
                            public: BigInt('0x' + d.buffer.slice(keyStart, keyStart + keyLen).toString('utf8')),
                            pluginName: pluginName
                        };

                        var crypto: Record<string, string> = {
                            Srp: 'sha1',
                            Srp256: 'sha256',
                            Srp384: 'sha384',
                            Srp512: 'sha512'
                        };
                        var srpAlgo = crypto[pluginName];

                        if (process.env.FIREBIRD_DEBUG) {
                            console.log('--- DEBUG SRP Handshake ---');
                            console.log('salt:', cnx.serverKeys!.salt);
                            console.log('server public key:', cnx.serverKeys!.public.toString(16));
                            console.log('client public key:', cnx.clientKeys!.public.toString(16));
                            console.log('hashAlgo:', srpAlgo);
                        }

                        const _t1 = Date.now();
                        var proof = srp.clientProof(
                            cnx.options.user!.toUpperCase(),
                            cnx.options.password!,
                            cnx.serverKeys!.salt,
                            cnx.clientKeys!.public,
                            cnx.serverKeys!.public,
                            cnx.clientKeys!.private,
                            srpAlgo
                        );

                        if (process.env.FIREBIRD_DEBUG) {
                            console.log('[fb-debug] srp.clientProof(%s): %dms', srpAlgo, Date.now() - _t1);
                        }

                        cnx._pendingAccept.authData = proof.authData.toString(16);
                        cnx._pendingAccept.sessionKey = proof.clientSessionKey;

                        cnx.sendOpContAuth(
                            cnx._pendingAccept.authData,
                            Const.DEFAULT_ENCODING,
                            pluginName
                        );
                        return; // wait for server SRP proof (M2) and/or op_accept
                    } else {
                        if (process.env.FIREBIRD_DEBUG) {
                            console.log('[fb-debug] auth: server SRP proof (M2) received, waiting for op_accept t=%dms',
                                cnx._authStartTime ? Date.now() - cnx._authStartTime : -1);
                        }
                        return; // Server SRP proof received - wait for op_accept
                    }
                }

                // Firebird 4/5 (protocols 16/17) chained-auth: after the client sends
                // the SRP M1 proof, the server sends op_cont_auth with Legacy_Auth.
                // SRP has already established the session key; the server additionally
                // requires a Legacy_Auth verification step before sending op_accept.
                // Respond with Legacy_Auth credentials and wait for op_accept.
                if (cnx._pendingAccept && pluginName === Const.AUTH_PLUGIN_LEGACY) {
                    if (process.env.FIREBIRD_DEBUG) {
                        console.log('[fb-debug] auth: SRP+Legacy_Auth chained-auth (proto %d), sending Legacy_Auth credentials t=%dms',
                            cnx._pendingAccept.protocolVersion,
                            cnx._authStartTime ? Date.now() - cnx._authStartTime : -1);
                    }
                    var legacyAuthData = crypt.crypt(cnx.options.password!, Const.LEGACY_AUTH_SALT).substring(2);
                    cnx.sendOpContAuth(legacyAuthData, Const.DEFAULT_ENCODING, pluginName);
                    return; // wait for op_accept
                }

                if (!cnx.options.pluginName) {
                    if (cnx.accept && cnx.accept.pluginName === pluginName) {
                        // Erreur plugin not able to connect
                        var errUnablePlugin = new Error("Unable to connect with plugin " + cnx.accept.pluginName);
                        doError(errUnablePlugin, callback);
                        return cb(errUnablePlugin);
                    }

                    if (pluginName === Const.AUTH_PLUGIN_LEGACY) { // Fallback to LegacyAuth
                        cnx.accept.pluginName = pluginName;
                        cnx.accept.authData = crypt.crypt(cnx.options.password!, Const.LEGACY_AUTH_SALT).substring(2);

                        cnx.sendOpContAuth(
                            cnx.accept.authData,
                            Const.DEFAULT_ENCODING,
                            pluginName
                        );

                        return {error: new Error('login')};
                    }
                }

                // Server sent op_cont_auth but we don't know how to handle it.
                if (process.env.FIREBIRD_DEBUG) {
                    console.warn('[fb-debug] auth: op_cont_auth unhandled plugin=%s pendingAccept=%s options.plugin=%s t=%dms',
                        pluginName,
                        cnx._pendingAccept ? cnx._pendingAccept.pluginName : 'none',
                        cnx.options.pluginName || 'none',
                        cnx._authStartTime ? Date.now() - cnx._authStartTime : -1);
                }
                var errUnhandledContAuth = new Error('Unhandled server op_cont_auth for plugin: ' + pluginName);
                doError(errUnhandledContAuth, callback);
                return cb(errUnhandledContAuth);
            case Const.op_crypt_key_callback:
                // Database encryption key callback
                // Read server data (plugin data sent by server)
                var serverPluginData = data.readArray();
                data.readInt(); // p_cc_reply
                
                // Get client response from dbCryptConfig option
                var clientPluginData = parseDbCryptConfig(cnx.options.dbCryptConfig);
                
                // Create a BlrWriter to send the response
                // Note: BlrWriter needs initial buffer size allocation
                var responseBlr = new BlrWriter(clientPluginData.length + 4);
                responseBlr.addBytes(clientPluginData);
                
                // Send the response back to the server
                cnx.sendOpCryptKeyCallback(responseBlr);
                
                // Don't call cb - wait for next operation (likely op_response or another op_crypt_key_callback)
                return;
            case Const.op_event:
                // op_event may occasionally arrive on the main connection
                // (e.g. Firebird routing an async notification here instead of
                // the dedicated aux socket).  Consume all its fields so the
                // buffer position advances correctly, then signal the data
                // handler to skip queue manipulation for this frame.
                //
                // Firebird wire protocol – op_event payload (remote protocol):
                //   p_event_database : Int32  – database handle
                //   p_event_items    : Array  – event parameter block (EPB)
                //   p_event_ast      : Int64  – AST routine pointer (0 for remote)
                //   p_event_rid      : Int32  – remote event ID
                {
                    const evtDb = data.readInt();    // p_event_database
                    data.readArray();               // p_event_items (EPB buffer)
                    data.readInt64();               // p_event_ast
                    const evtRid = data.readInt();  // p_event_rid
                    if (process.env.FIREBIRD_DEBUG) {
                        console.log('[fb-debug] op_event on main connection: db=%d rid=%d (consumed, not queued)', evtDb, evtRid);
                    }
                }
                return cb(null, { _isOpEvent: true });
            case Const.op_response_piggyback:
                // Firebird 5 (Protocol 16/17) sends op_response_piggyback (72)
                // as an unsolicited cleanup notification after certain operations
                // (e.g. after the EventConnection aux socket is torn down).
                // It has the same wire layout as op_response but does NOT
                // correspond to any queued client request.  Parse and discard it
                // so that the xdr buffer position advances correctly, then signal
                // the data handler to skip queue manipulation.
                //
                // Wire layout (identical to op_response):
                //   handle  : Int32
                //   object  : Quad (2x Int32)
                //   data    : Array
                //   status  : status-vector ending with isc_arg_end
                parseOpResponse(data, {}, function(err) {
                    if (process.env.FIREBIRD_DEBUG) {
                        if (err) {
                            console.warn('[fb-debug] op_response_piggyback parse error:', err.message);
                        } else {
                            console.log('[fb-debug] op_response_piggyback consumed (unsolicited Firebird 5 cleanup)');
                        }
                    }
                }, textOptions);
                return cb(null, { _isOpEvent: true });
            default:
                if (process.env.FIREBIRD_DEBUG) {
                    console.warn('[fb-debug] unknown opcode=%d at pos=%d buflen=%d queue=%d',
                        r, data.pos, data.buffer.length, cnx && cnx._queue ? cnx._queue.length : 0);
                }
                return cb(new Error('Unexpected:' + r));
        }
    } catch (err) {
        if (process.env.FIREBIRD_DEBUG) {
            console.warn('[fb-debug] decodeResponse exception: %s (RangeError=%s) pos=%d buflen=%d',
                (err as Error).message, err instanceof RangeError, data.pos, data.buffer.length);
        }
        if (err instanceof RangeError && !delivered) {
            return cb(err);
        }
        throw err;
    }
}

const EMPTY_STATUS_BUFFER = Buffer.alloc(0);
const INT64_MIN = -(2n ** 63n);
const INT64_MAX = 2n ** 63n - 1n;

/**
 * Decode an XDR string item from a Firebird status vector using the
 * connection's negotiated character set (issue #447). Firebird sends
 * status-vector strings (user-defined exceptions, dynamic exception text,
 * identifier parameters, interpreted messages) in `isc_dpb_lc_ctype`.
 */
function readStatusString(data: XdrReader, options?: Xsql.TextEncodingOptions | null): string {
    const state = Xsql.resolveTextState(options);
    return state.codec
        ? state.codec.decode(data.readArray() || EMPTY_STATUS_BUFFER)
        : data.readString(state.enc);
}

/**
 * Read one XDR status vector (as in op_response / op_batch_cs error
 * vectors): a stream of isc_arg_* items terminated by isc_arg_end.
 */
function readStatusVector(data: XdrReader, options?: Xsql.TextEncodingOptions | null): { status: FbStatusItem[]; warnings?: FbStatusItem[]; sqlcode?: number } {
    var result: { status: FbStatusItem[]; warnings?: FbStatusItem[]; sqlcode?: number } = { status: [] };
    var item: FbStatusItem = { gdscode: 0 };

    while (true) {
        var op = data.readInt();

        switch (op) {
            case Const.isc_arg_end:
                return result;
            case Const.isc_arg_gds:
                var num = data.readInt();
                if (!num) {
                    break;
                }
                item = { gdscode: num };
                result.status.push(item);
                break;
            case Const.isc_arg_string:
            case Const.isc_arg_interpreted:
            case Const.isc_arg_sql_state:
                var str = readStatusString(data, options);
                (item.params = item.params || []).push(str);
                break;
            case Const.isc_arg_number:
                var n = data.readInt();
                (item.params = item.params || []).push(n);
                if (item.gdscode === Const.isc_sqlerr) {
                    result.sqlcode = n;
                }
                break;
            case Const.isc_arg_warning:
                // A warning attached to a SUCCESS vector (e.g. "parallel
                // workers value capped"). Keep it out of `status` so the
                // operation is not mistaken for a failure; later string/
                // number items attach to the warning entry.
                var wnum = data.readInt();
                item = { gdscode: wnum };
                if (wnum) {
                    (result.warnings = result.warnings || []).push(item);
                }
                break;
            default:
                throw new Error('Unexpected status vector item: ' + op);
        }
    }
}

function parseOpResponse(data: XdrReader, response: WireResponse, cb?: (err?: Error | null, response?: WireResponse) => void, options?: Xsql.TextEncodingOptions | null) {
    var handle = data.readInt();

    if (!response.handle) {
        response.handle = handle;
    }

    var oid = data.readQuad();
    if (oid.low || oid.high) {
        response.oid = oid;
    }

    var buf = data.readArray();
    if (buf) {
        response.buffer = buf;
    }

    var num: number, op: number, item: FbStatusItem = { gdscode: 0 };
    while (true) {
        op = data.readInt();

        switch (op) {
            case Const.isc_arg_end:
                return cb ? cb(undefined, response) : response;
            case Const.isc_arg_gds:
                num = data.readInt();
                if (!num) {
                    break;
                }

                item = {gdscode: num};

                if (response.status) {
                    response.status.push(item);
                } else {
                    response.status = [item];
                }

                break;
            case Const.isc_arg_string:
            case Const.isc_arg_interpreted:
            case Const.isc_arg_sql_state:
                var str = readStatusString(data, options);
                if (item.params) {
                    item.params.push(str);
                } else {
                    item.params = [str];
                }

                break;
            case Const.isc_arg_number:
                num = data.readInt();

                if (item.params) {
                    item.params.push(num);
                } else {
                    item.params = [num];
                }

                if (item.gdscode === Const.isc_sqlerr) {
                    response.sqlcode = num;
                }

                break;
            case Const.isc_arg_warning:
                // A warning attached to a SUCCESS response (e.g. Firebird's
                // "parallel workers value capped" on attach). Keep it out of
                // `status` so the response is not mistaken for an error;
                // later string/number items attach to the warning entry.
                num = data.readInt();
                item = { gdscode: num };
                if (num) {
                    (response.warnings = response.warnings || []).push(item);
                }
                break;
            default:
                // Stop parsing: continuing the loop after an unknown item
                // re-read the same bytes forever (the caller resets the
                // reader position when the error is delivered).
                if (cb) {
                    return cb(new Error('Unexpected: ' + op));
                }
                throw new Error('Unexpected: ' + op);
        }
    }
}

/**
 * Return the data bytes of info item `item` in an info response buffer
 * (clusters of item byte, 2-byte little-endian length, data), or [] when
 * it is absent or the server reported it as unknown (isc_info_error).
 */
function parseInfoBytes(buffer: Buffer | undefined, item: number): number[] {
    if (!buffer)
        return [];
    var pos = 0;
    while (pos < buffer.length) {
        var code = buffer[pos++];
        if (code === Const.isc_info_end || code === Const.isc_info_truncated || pos + 2 > buffer.length)
            break;
        var len = buffer.readUInt16LE(pos);
        pos += 2;
        if (code === item)
            return Array.from(buffer.subarray(pos, pos + len));
        pos += len;
    }
    return [];
}

/**
 * Build the op_info_sql request items to resume a truncated statement
 * metadata description from 1-based variable index `startIndex` (issue #446).
 */
function buildTruncatedDescribeRequest(section: number, startIndex: number, withSchema: boolean): number[] {
    const startLo = startIndex & 0xFF;
    const startHi = (startIndex >> 8) & 0xFF;
    const bindBlock = [
        Const.isc_info_sql_bind,
        Const.isc_info_sql_describe_vars,
        Const.isc_info_sql_sqlda_seq,
        Const.isc_info_sql_type,
        Const.isc_info_sql_sub_type,
        Const.isc_info_sql_scale,
        Const.isc_info_sql_length,
    ];
    if (withSchema) {
        bindBlock.push(Const.isc_info_sql_field); // Firebird 6 parameter names
    }
    bindBlock.push(Const.isc_info_sql_describe_end);
    if (section === Const.isc_info_sql_select) {
        const selectBlock = [
            Const.isc_info_sql_sqlda_start, 2, startLo, startHi,
            Const.isc_info_sql_select,
            Const.isc_info_sql_describe_vars,
            Const.isc_info_sql_sqlda_seq,
            Const.isc_info_sql_type,
            Const.isc_info_sql_sub_type,
            Const.isc_info_sql_scale,
            Const.isc_info_sql_length,
            Const.isc_info_sql_field,
            Const.isc_info_sql_relation,
        ];
        if (withSchema) {
            selectBlock.push(Const.isc_info_sql_relation_schema);
        }
        selectBlock.push(
            Const.isc_info_sql_relation_alias,
            Const.isc_info_sql_alias,
            Const.isc_info_sql_describe_end
        );
        return selectBlock.concat(bindBlock);
    }
    return [
        Const.isc_info_sql_sqlda_start, 2, startLo, startHi,
    ].concat(bindBlock);
}

function describe(buff: Buffer, statement: Statement): { section: number; nextIndex: number } | null {
    var br = new BlrReader(buff);
    var parameters: Xsql.SQLVarBase[] | null = null;
    var currentSection = 0;
    var type: number, param: Xsql.SQLVarBase | null = null;

    while (br.pos < br.buffer.length) {
        switch (br.readByteCode()) {
            case Const.isc_info_sql_stmt_type:
                statement.type = br.readInt()!;
                break;
            case Const.isc_info_sql_get_plan:
                statement.plan = br.readString(Const.DEFAULT_ENCODING);
                break;
            case Const.isc_info_sql_select:
                currentSection = Const.isc_info_sql_select;
                parameters = statement.output = statement.output || [];
                break;
            case Const.isc_info_sql_bind:
                currentSection = Const.isc_info_sql_bind;
                parameters = statement.input = statement.input || [];
                break;
            case Const.isc_info_sql_num_variables:
                br.readInt(); // eat int
                break;
            case Const.isc_info_sql_describe_vars:
                if (!parameters) {return null;}
                br.readInt(); // eat int ?
                var finishDescribe = false;
                var num = 0;
                var inVar = false;
                param = null;
                while (!finishDescribe && br.pos < br.buffer.length){
                    switch (br.readByteCode()) {
                        case Const.isc_info_sql_describe_end:
                            inVar = false;
                            param = null;
                            break;
                        case Const.isc_info_sql_sqlda_seq:
                            // describe output always encodes the sequence as a
                            // 1/2/4-byte int, so readInt cannot return undefined
                            num = br.readInt()!;
                            inVar = true;
                            break;
                        case Const.isc_info_sql_type:
                            type = br.readInt()!;
                            switch (type&~1) {
                                case Const.SQL_VARYING:   param = new Xsql.SQLVarString(); break;
                                case Const.SQL_NULL:      param = new Xsql.SQLVarNull(); break;
                                case Const.SQL_TEXT:      param = new Xsql.SQLVarText(); break;
                                case Const.SQL_DOUBLE:    param = new Xsql.SQLVarDouble(); break;
                                case Const.SQL_FLOAT:
                                case Const.SQL_D_FLOAT:   param = new Xsql.SQLVarFloat(); break;
                                case Const.SQL_TYPE_DATE: param = new Xsql.SQLVarDate(); break;
                                case Const.SQL_TYPE_TIME: param = new Xsql.SQLVarTime(); break;
                                case Const.SQL_TIMESTAMP: param = new Xsql.SQLVarTimeStamp(); break;
                                case Const.SQL_TIME_TZ:   param = new Xsql.SQLVarTimeTz(); break;
                                case Const.SQL_TIME_TZ_EX: param = new Xsql.SQLVarTimeTzEx(); break;
                                case Const.SQL_TIMESTAMP_TZ: param = new Xsql.SQLVarTimeStampTz(); break;
                                case Const.SQL_TIMESTAMP_TZ_EX: param = new Xsql.SQLVarTimeStampTzEx(); break;
                                case Const.SQL_BLOB:      param = new Xsql.SQLVarBlob(); break;
                                case Const.SQL_ARRAY:     param = new Xsql.SQLVarArray(); break;
                                case Const.SQL_QUAD:      param = new Xsql.SQLVarQuad(); break;
                                case Const.SQL_LONG:      param = new Xsql.SQLVarInt(); break;
                                case Const.SQL_SHORT:     param = new Xsql.SQLVarShort(); break;
                                case Const.SQL_INT64:     param = new Xsql.SQLVarInt64(); break;
                                case Const.SQL_INT128:     param = new Xsql.SQLVarInt128(); break;
                                case Const.SQL_DEC16:     param = new Xsql.SQLVarDecFloat16(); break;
                                case Const.SQL_DEC34:     param = new Xsql.SQLVarDecFloat34(); break;
                                case Const.SQL_BOOLEAN:   param = new Xsql.SQLVarBoolean(); break;
                                default:
                                    throw new Error('Unexpected');
                            }
                            // isc_info_sql_sqlda_seq always precedes the type
                            // item in the describe stream, so num is set here
                            parameters[num-1] = param;
                            param.type = type;
                            param.nullable = Boolean(param.type & 1);
                            param.type &= ~1;
                            break;
                        case Const.isc_info_sql_sub_type:
                            param!.subType = br.readInt()!;
                            break;
                        case Const.isc_info_sql_scale:
                            param!.scale = br.readInt()!;
                            break;
                        case Const.isc_info_sql_length:
                            param!.length = br.readInt()!;
                            break;
                        case Const.isc_info_sql_null_ind:
                            param!.nullable = Boolean(br.readInt());
                            break;
                        case Const.isc_info_sql_field:
                            param!.field = br.readString(Const.DEFAULT_ENCODING);
                            break;
                        case Const.isc_info_sql_relation:
                            param!.relation = br.readString(Const.DEFAULT_ENCODING);
                            break;
                        case Const.isc_info_sql_relation_schema:
                            // Firebird 6.0 (Protocol 20+): schema that owns the
                            // source relation.  Empty string means the default
                            // (PUBLIC) schema or a non-schema-aware server.
                            param!.relationSchema = br.readString(Const.DEFAULT_ENCODING);
                            break;
                        case Const.isc_info_sql_owner:
                            param!.owner = br.readString(Const.DEFAULT_ENCODING);
                            break;
                        case Const.isc_info_sql_alias:
                            param!.alias = br.readString(Const.DEFAULT_ENCODING);
                            break;
                        case Const.isc_info_sql_relation_alias:
                            param!.relationAlias = br.readString(Const.DEFAULT_ENCODING);
                            break;
                        case Const.isc_info_truncated:
                            // If truncation happened before any variable in this
                            // section was completed (or mid-variable before
                            // isc_info_sql_describe_end), re-request that
                            // variable; if it happened right after describe_end,
                            // resume at the next variable (num + 1).
                            if (inVar && param !== null && num > 0) {
                                parameters.length = num - 1;
                            }
                            return {
                                section: currentSection || Const.isc_info_sql_select,
                                nextIndex: inVar ? (num || 1) : (num ? num + 1 : parameters.length + 1),
                            };
                        default:
                            finishDescribe = true;
                            br.pos--;
                    }
                }
                break;
            case Const.isc_info_truncated:
                return {
                    section: currentSection || Const.isc_info_sql_select,
                    nextIndex: (parameters ? parameters.length : 0) + 1,
                };
        }
    }

    function unpackCharSetCollation(params: Xsql.SQLVarBase[] | undefined) {
        if (!params) return;
        for (let i = 0; i < params.length; i++) {
            const p = params[i];
            if (p && (p.type === Const.SQL_TEXT || p.type === Const.SQL_VARYING)) {
                if (p.subType !== undefined) {
                    p.charSetId = p.subType & 0xFF;
                    p.collationId = p.subType >> 8;
                }
            }
        }
    }
    unpackCharSetCollation(statement.input);
    unpackCharSetCollation(statement.output);
    scaleOutputLengths(statement.output, statement.connection && statement.connection.options);
    return null;
}

/**
 * Widen declared OUTPUT byte lengths for text columns whose charset the
 * server did NOT transliterate in the describe. Under a UTF8 connection
 * the server rewrites known charsets (a WIN1251 VARCHAR(15) is described
 * as UTF8 with length 60) — but NONE (and any untransliterated charset)
 * keeps its native length, and the engine's fetch-time capacity check
 * then treats those bytes as connection-charset characters: VARCHAR(15)
 * NONE declared as 15 bytes only fits floor(15/4) = 3 characters and
 * longer values fail with "string right truncation" (issue #422).
 * Declaring charCapacity × connectionWidth bytes makes the check pass;
 * the width-based trim in the text decoders restores the column's true
 * character capacity. The native length is preserved for metadata.
 */
function scaleOutputLengths(output: Xsql.SQLVarBase[] | undefined, options: InternalOptions | undefined) {
    if (!output || !output.length) return;
    const connWidth = Xsql.getFirebirdCharsetWidth(options && options.encoding);
    if (connWidth <= 1) return;

    for (let i = 0; i < output.length; i++) {
        const p = output[i];
        if (!p || (p.type !== Const.SQL_TEXT && p.type !== Const.SQL_VARYING)) continue;
        // OCTETS (id 1) is binary and never transliterated
        if (p.charSetId === undefined || p.charSetId === 1) continue;
        // Guard against scaling twice if describe() is called more than once
        if (p.nativeLength !== undefined) continue;
        const colWidth = charsetWidthById(p.charSetId);
        if (colWidth >= connWidth) continue;

        p.nativeLength = p.length;
        // BLR encodes the length as a 16-bit word — cap the widened value
        // (a >16KB single-byte column keeps its full byte capacity, it just
        // can't be over-declared four-fold)
        p.length = Math.min(
            Math.floor(p.length / colWidth) * connWidth,
            Math.floor(0xFFFF / connWidth) * connWidth);
    }
}

function scaleBatchFixedPoint(value: unknown, meta: Xsql.SQLVarBase, bits: 16 | 32 | 64 | 128, column: number): bigint {
    try {
        return Xsql.toScaledInteger(value as number | bigint | string, meta.scale, bits);
    } catch (err) {
        var message = err instanceof Error ? err.message : String(err);
        throw new Error('Invalid fixed-point batch value for column ' + column +
            ' (' + (meta.field || '?') + '): ' + message);
    }
}

/** Validate values whose batch wire representation is metadata-directed.
 * This runs before BLOB uploads, which may write to the transaction as soon
 * as executeBatch starts its asynchronous pre-pass. */
function validateBatchFixedPointRows(input: Xsql.SQLVarBase[], rows: unknown[][]): void {
    for (var i = 0; i < rows.length; i++) {
        for (var j = 0; j < input.length; j++) {
            var value = rows[i][j];
            if (value === null || value === undefined) continue;

            var bits: 16 | 32 | 64 | 128 | undefined = undefined;
            switch (input[j].type) {
                case Const.SQL_SHORT: bits = 16; break;
                case Const.SQL_LONG: bits = 32; break;
                case Const.SQL_INT64: bits = 64; break;
                case Const.SQL_INT128: bits = 128; break;
            }
            if (bits !== undefined) {
                scaleBatchFixedPoint(value, input[j], bits, j + 1);
            }
        }
    }
}

/** The Temporal target family of a described parameter type. */
function temporalTarget(type: number): TemporalTarget {
    switch (type) {
        case Const.SQL_TYPE_DATE: return 'DATE';
        case Const.SQL_TYPE_TIME: return 'TIME';
        case Const.SQL_TIMESTAMP: return 'TIMESTAMP';
        case Const.SQL_TIME_TZ:
        case Const.SQL_TIME_TZ_EX: return 'TIME_TZ';
        case Const.SQL_TIMESTAMP_TZ:
        case Const.SQL_TIMESTAMP_TZ_EX: return 'TIMESTAMP_TZ';
        default: return 'OTHER';
    }
}

/** Firebird { date, time } wall-clock parts of a Temporal value. */
function temporalWallParts(value: any, kind: TemporalKind): { date: number; time: number } {
    var f = wallFields(value, kind);
    return {
        date: f.year !== undefined ? Xsql.encodeFirebirdDate(f.year, f.month!, f.day!) : 40587,
        time: f.hour !== undefined ? ((f.hour * 3600 + f.minute! * 60 + f.second!) * 10000 + f.ticks!) : 0,
    };
}

/**
 * Encode a Temporal parameter (see src/temporal.ts for what each value means
 * for each type). Wall-clock values and instants are sent in binary, exact to
 * 100 µs; a ZonedDateTime (its zone) or a plain value (the session zone)
 * for a WITH TIME ZONE type is sent as text for the server to resolve.
 */
function temporalParam(options: InternalOptions, value: any, kind: TemporalKind, type: number): any {
    var target = temporalTarget(type);
    checkTemporalTarget(kind, target);
    switch (target) {
        case 'DATE':
        case 'TIME':
        case 'TIMESTAMP':
            return new Xsql.SQLParamDate(temporalWallParts(value, kind));
        case 'TIME_TZ':
            if (kind === 'Instant') return new Xsql.SQLParamTimeTz(utcParts(value));
            return textParam(options, temporalText(value, kind, target));
        case 'TIMESTAMP_TZ':
            if (kind === 'Instant') return new Xsql.SQLParamTimeStampTz(utcParts(value));
            return textParam(options, temporalText(value, kind, target));
        default:
            return textParam(options, temporalText(value, kind, target));
    }
}

/**
 * Batch support: the engine requires every batch message to use EXACTLY the
 * statement's described input format (unlike op_execute, where the client
 * may declare its own format and the server converts). The BLR is therefore
 * CalcBlr(statement.input), and this helper returns one value encoder per
 * column that writes the wire representation mirroring the corresponding
 * SQLVar* decode, including scale. Returns { encoders, msglen } where
 * encoders[j](msg, value) writes a non-null value and msglen is the
 * unpacked message length sent with op_batch_create.
 */
function buildBatchEncoders(input: Xsql.SQLVarBase[], options: InternalOptions) {
    var encoders: Array<(msg: XdrWriter, v: unknown) => void> = [];
    var offset = 0;
    var align = function(a: number) { offset = (offset + a - 1) & ~(a - 1); };

    var jsonAsObject = options && options.jsonAsObject;
    var toText = function(v: unknown): string {
        if (typeof v === 'string') return v;
        if (v instanceof Date) return v.toString();
        if (isTemporalObject(v)) return String(v);
        if (typeof v === 'object' && v !== null && !Buffer.isBuffer(v)) return jsonAsObject ? JSON.stringify(v) : v.toString();
        return String(v);
    };
    var toBytes = function(v: unknown, meta: Xsql.SQLVarBase, column: number): Buffer {
        var b = Buffer.isBuffer(v) ? v : Xsql.encodeConnectionText(options, toText(v));
        if (b.length > meta.length) {
            throw new Error('Batch value for column ' + column + ' is ' + b.length +
                ' bytes but the column accepts at most ' + meta.length + ' (' + (meta.field || '?') + ')');
        }
        return b;
    };
    var toDateParts = function(v: unknown, target: TemporalTarget): { date: number; time: number } {
        var kind = temporalKind(v);
        if (kind) {
            checkTemporalTarget(kind, target);
            return temporalWallParts(v, kind);
        }
        if (v instanceof Date || typeof v === 'string' || typeof v === 'number') {
            return Xsql.parseDateTimeParts(v);
        }
        return Xsql.parseDateTimeParts(String(v));
    };
    // a batch message is binary: a WITH TIME ZONE value must be an instant
    // (it is sent in UTC), since the session time zone is the server's
    var toUtcTzParts = function(v: unknown, target: TemporalTarget): { date: number; time: number } {
        var kind = temporalKind(v);
        if (kind) {
            checkTemporalTarget(kind, target);
            if (kind === 'Instant' || kind === 'ZonedDateTime') return utcParts(v);
            throw new TypeError('Temporal.' + kind + ' cannot be sent as a ' + target.replace('_TZ', ' WITH TIME ZONE') +
                ' batch parameter: use a ZonedDateTime or an Instant');
        }
        return Xsql.encodeUtcDateTimeParts(toUtcTzDate(v));
    };
    var toUtcTzDate = function(v: unknown): Date {
        if (v instanceof Date) return v;
        if (typeof v === 'number') return new Date(v);
        if (typeof v === 'string') {
            var trimmed = v.trim();
            // Normalise Firebird 'YYYY-MM-DD HH:MM:SS.fff UTC' / 'GMT' / '±HH:MM' for Date.parse
            var fbUtc = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2}(?:\.\d+)?)\s*(?:UTC|GMT|Etc\/UTC|Etc\/GMT)$/i.exec(trimmed);
            if (fbUtc) return new Date(fbUtc[1] + 'T' + fbUtc[2] + 'Z');
            var fbOff = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2}(?:\.\d+)?)\s*([+-]\d{2}:\d{2})$/.exec(trimmed);
            if (fbOff) return new Date(fbOff[1] + 'T' + fbOff[2] + fbOff[3]);
            var timeUtc = /^(\d{2}:\d{2}:\d{2}(?:\.\d+)?)\s*(?:UTC|GMT|Etc\/UTC|Etc\/GMT|Z)$/i.exec(trimmed);
            if (timeUtc) return new Date('1970-01-01T' + timeUtc[1] + 'Z');
            var timeOff = /^(\d{2}:\d{2}:\d{2}(?:\.\d+)?)\s*([+-]\d{2}:\d{2})$/.exec(trimmed);
            if (timeOff) return new Date('1970-01-01T' + timeOff[1] + timeOff[2]);
            var parsed = new Date(trimmed);
            if (!Number.isNaN(parsed.getTime())) return parsed;
            return parseDate(trimmed);
        }
        return new Date(String(v));
    };
    for (var j = 0; j < input.length; j++) {
        var meta = input[j];
        var column = j + 1;

        switch (meta.type) {
            case Const.SQL_TEXT: // CHAR: fixed meta.length bytes, space-padded
                encoders.push((function(m, col) {
                    return function(msg: XdrWriter, v: unknown) {
                        var b = toBytes(v, m, col);
                        if (b.length < m.length) {
                            b = Buffer.concat([b, Buffer.alloc(m.length - b.length, 0x20)]);
                        }
                        msg.addParamBuffer(b);
                    };
                })(meta, column));
                offset += meta.length;
                break;

            case Const.SQL_VARYING:
            case Const.SQL_NULL:
                encoders.push((function(m, col) {
                    return function(msg: XdrWriter, v: unknown) {
                        var b = toBytes(v, m, col);
                        msg.addInt(b.length);
                        msg.addParamBuffer(b);
                    };
                })(meta, column));
                align(2); offset += 2 + meta.length;
                break;

            case Const.SQL_SHORT:
                // 2 bytes in the message struct (msglen), 4 on the XDR wire
                encoders.push((function(m, col) {
                    return function(msg: XdrWriter, v: unknown) { msg.addInt(Number(scaleBatchFixedPoint(v, m, 16, col))); };
                })(meta, column));
                align(2); offset += 2;
                break;

            case Const.SQL_LONG:
                encoders.push((function(m, col) {
                    return function(msg: XdrWriter, v: unknown) { msg.addInt(Number(scaleBatchFixedPoint(v, m, 32, col))); };
                })(meta, column));
                align(4); offset += 4;
                break;

            case Const.SQL_INT64:
                encoders.push((function(m, col) {
                    return function(msg: XdrWriter, v: unknown) {
                        msg.addInt64(scaleBatchFixedPoint(v, m, 64, col));
                    };
                })(meta, column));
                align(8); offset += 8;
                break;

            case Const.SQL_INT128:
                encoders.push((function(m, col) {
                    return function(msg: XdrWriter, v: unknown) { msg.addInt128(scaleBatchFixedPoint(v, m, 128, col)); };
                })(meta, column));
                align(8); offset += 16;
                break;

            case Const.SQL_FLOAT:
            case Const.SQL_D_FLOAT:
                encoders.push(function(msg: XdrWriter, v: unknown) { msg.addFloat(Number(v)); });
                align(4); offset += 4;
                break;

            case Const.SQL_DOUBLE:
                encoders.push(function(msg: XdrWriter, v: unknown) { msg.addDouble(Number(v)); });
                align(8); offset += 8;
                break;

            case Const.SQL_DEC16:
                encoders.push(function(msg: XdrWriter, v: unknown) { msg.addDecFloat16(v as string | number | bigint); });
                align(8); offset += 8;
                break;

            case Const.SQL_DEC34:
                encoders.push(function(msg: XdrWriter, v: unknown) { msg.addDecFloat34(v as string | number | bigint); });
                align(8); offset += 16;
                break;

            case Const.SQL_BOOLEAN:
                // xdr_datum sends booleans as a 1-byte opaque (value byte
                // first, then 3 pad bytes), not as a big-endian int.
                encoders.push(function(msg: XdrWriter, v: unknown) {
                    msg.addBuffer(Buffer.from([v ? 1 : 0]));
                    msg.addAlignment(1);
                });
                offset += 1;
                break;

            case Const.SQL_TIMESTAMP:
                encoders.push(function(msg: XdrWriter, v: unknown) {
                    var parts = toDateParts(v, 'TIMESTAMP');
                    msg.addInt(parts.date);
                    msg.addUInt(parts.time);
                });
                align(4); offset += 8;
                break;

            case Const.SQL_TYPE_DATE:
                encoders.push(function(msg: XdrWriter, v: unknown) {
                    msg.addInt(toDateParts(v, 'DATE').date);
                });
                align(4); offset += 4;
                break;

            case Const.SQL_TYPE_TIME:
                encoders.push(function(msg: XdrWriter, v: unknown) {
                    msg.addUInt(toDateParts(v, 'TIME').time);
                });
                align(4); offset += 4;
                break;

            case Const.SQL_TIMESTAMP_TZ:
                encoders.push(function(msg: XdrWriter, v: unknown) {
                    var parts = toUtcTzParts(v, 'TIMESTAMP_TZ');
                    msg.addInt(parts.date);
                    msg.addUInt(parts.time);
                    msg.addInt(Xsql.UTC_TIME_ZONE_WIRE);
                });
                align(4); offset += meta.length || 12;
                break;

            case Const.SQL_TIMESTAMP_TZ_EX:
                encoders.push(function(msg: XdrWriter, v: unknown) {
                    var parts = toUtcTzParts(v, 'TIMESTAMP_TZ');
                    msg.addInt(parts.date);
                    msg.addUInt(parts.time);
                    msg.addInt(Xsql.UTC_TIME_ZONE_WIRE);
                    msg.addInt(0);
                });
                align(4); offset += meta.length || 16;
                break;

            case Const.SQL_TIME_TZ:
                encoders.push(function(msg: XdrWriter, v: unknown) {
                    var parts = toUtcTzParts(v, 'TIME_TZ');
                    msg.addUInt(parts.time);
                    msg.addInt(Xsql.UTC_TIME_ZONE_WIRE);
                });
                align(4); offset += meta.length || 8;
                break;

            case Const.SQL_TIME_TZ_EX:
                encoders.push(function(msg: XdrWriter, v: unknown) {
                    var parts = toUtcTzParts(v, 'TIME_TZ');
                    msg.addUInt(parts.time);
                    msg.addInt(Xsql.UTC_TIME_ZONE_WIRE);
                    msg.addInt(0);
                });
                align(4); offset += meta.length || 12;
                break;

            case Const.SQL_BLOB:
            case Const.SQL_QUAD:
                // the value is a transaction blob quad id — placed by
                // executeBatch's uploadBlob pre-pass, or passed by the
                // caller directly. ISC_QUAD: two longs, align 4.
                encoders.push((function(col) {
                    return function(msg: XdrWriter, v: unknown) {
                        var q = v as Quad | null | undefined;
                        if (!q || typeof q.high !== 'number' || typeof q.low !== 'number') {
                            throw new Error('Batch value for BLOB column ' + col +
                                ' must be a Buffer, string, object, or blob quad id');
                        }
                        msg.addInt(q.high);
                        msg.addInt(q.low);
                    };
                })(column));
                align(4); offset += 8;
                break;

            default:
                throw new Error('executeBatch does not support the type of parameter ' + column +
                    ' yet (' + (meta.field || '?') + ', SQL type ' + meta.type + ')');
        }

        // null indicator short that CalcBlr appends per parameter
        align(2); offset += 2;
    }

    // msglen must EXACTLY match the length the server computes from the BLR
    // (MsgMetadata::makeOffsets — no trailing alignment), or op_batch_create
    // fails with -804 SQLDA errors.
    return { encoders: encoders, msglen: offset };
}

/**
 * Build the batch parameter buffer (p_batch_pb): a wide-tagged clumplet
 * buffer — version byte, then per clumplet a tag byte, int32 LE length and
 * the value (ints are 4-byte LE).
 */
function buildBatchPb(options: BatchOptions | undefined): Buffer {
    var parts: number[] = [Const.BATCH_VERSION1];

    var addIntClumplet = function(tag: number, value: number) {
        parts.push(tag, 4, 0, 0, 0, value & 0xFF, (value >> 8) & 0xFF, (value >> 16) & 0xFF, (value >> 24) & 0xFF);
    };

    addIntClumplet(Const.BATCH_TAG_RECORD_COUNTS, 1);
    if (!options || options.multiError !== false) {
        addIntClumplet(Const.BATCH_TAG_MULTIERROR, 1);
    }
    if (options && options.bufferSize) {
        addIntClumplet(Const.BATCH_TAG_BUFFER_BYTES_SIZE, options.bufferSize);
    }
    if (options && options.detailedErrors !== undefined) {
        addIntClumplet(Const.BATCH_TAG_DETAILED_ERRORS, options.detailedErrors);
    }

    return Buffer.from(parts);
}

/**
 * Message BLR for a parameter list or a statement's output. `output` marks
 * a message the server sends (fetch / execute2 rows): its BLOB fields are
 * described as blobs (see SQLVarBlob.calcOutputBlr), input messages keep
 * the opaque blr_quad the batch and parameter paths rely on.
 */
function CalcBlr(blr: BlrWriter, xsqlda: Array<{ calcBlr(blr: BlrWriter): void; calcOutputBlr?(blr: BlrWriter): void }>, output = false) {
    blr.addBytes([Const.blr_version5, Const.blr_begin, Const.blr_message, 0]); // + message number
    blr.addWord(xsqlda.length * 2);

    for (var i = 0, length = xsqlda.length; i < length; i++) {
        const item = xsqlda[i];
        if (output && item.calcOutputBlr) {
            item.calcOutputBlr(blr);
        } else {
            item.calcBlr(blr);
        }
        blr.addByte(Const.blr_short);
        blr.addByte(0);
    }

    blr.addByte(Const.blr_end);
    blr.addByte(Const.blr_eoc);
}

/**
 * Read an op_inline_blob packet (protocol 19+, after its opcode) and stage
 * its data for the row that follows it. Wire layout (remote/protocol.cpp):
 *   p_tran_id   : transaction handle
 *   p_blob_id   : blob id (quad)
 *   p_blob_info : opaque, the blob's info items (segments, size, type)
 *   p_blob_data : opaque, the blob as segments, each one a little-endian
 *                 USHORT length followed by that many bytes
 * The entry is keyed by blob id: the row decode takes it for the blob value
 * it belongs to and drops it once that row is complete, so a temporary
 * blob id reused later (they restart at 0:1) never sees stale data.
 */
function readInlineBlob(data: XdrReader, cnx: Connection) {
    data.readInt(); // p_tran_id
    const blobId = data.readQuad();
    data.readArray(); // p_blob_info
    const segments = data.readArray();
    if (data.pos > data.buffer.length) {
        // truncated packet: let the caller wait for the rest
        throw new RangeError('Packet is not complete');
    }
    const blob = joinBlobSegments(segments);
    if (process.env.FIREBIRD_DEBUG) {
        console.log('[fb-debug] op_inline_blob: blob=%d:%d bytes=%s', blobId.high, blobId.low,
            blob ? blob.length : 'malformed');
    }
    if (!blob) {
        // unexpected layout: skip it, the blob is read with op_open_blob instead
        return;
    }
    if (!cnx._inlineBlobs) {
        cnx._inlineBlobs = new Map();
    }
    cnx._inlineBlobs.set(blobId.high + ':' + blobId.low, blob);
}

/**
 * Concatenate a segmented blob buffer ([USHORT LE length][bytes]...).
 * Returns undefined when the buffer is not a whole number of segments.
 */
function joinBlobSegments(buffer: Buffer | undefined): Buffer | undefined {
    if (!buffer || !buffer.length) {
        return Buffer.alloc(0);
    }
    const parts: Buffer[] = [];
    let pos = 0;
    while (pos + 2 <= buffer.length) {
        const len = buffer.readUInt16LE(pos);
        pos += 2;
        if (pos + len > buffer.length) {
            break;
        }
        parts.push(buffer.subarray(pos, pos + len));
        pos += len;
    }
    if (pos !== buffer.length) {
        return undefined;
    }
    return parts.length === 1 ? Buffer.from(parts[0]) : Buffer.concat(parts);
}

function fetch_blob_async_transaction(statement: Statement, id: Quad, column: string | number, row: number, meta?: Xsql.SQLVarBase, table?: string, inline?: Buffer): PendingTextBlobResolver {
    const infoValue: ResolvedTextBlobInfo = { row, column, value: '', meta, table };
    // decode ONCE from the concatenated bytes: per-segment toString() both
    // ignored the connection charset (#301 — cyrillic mojibake) and could
    // split a multi-byte UTF-8 character across segment boundaries
    const chunks: Buffer[] = [];

    return (transactionArg?: Transaction): Promise<ResolvedTextBlobInfo> => {
        if (inline) {
            // sent inline with the row (protocol 19+): no op_open_blob round trips
            infoValue.value = Xsql.decodeConnectionText(statement.connection.options, inline);
            return Promise.resolve(infoValue);
        }

        const singleTransaction = transactionArg === undefined;

        let promiseTransaction: Promise<Transaction>;
        if (singleTransaction) {
            promiseTransaction = new Promise((resolve, reject) => {
                statement.connection.startTransaction(Const.ISOLATION_READ_UNCOMMITTED, (err?: Error | null, transaction?: Transaction) => {
                    if (err) {
                        return reject(err);
                    }
                    resolve(transaction!);
                });
            });
        } else {
            promiseTransaction = Promise.resolve(transactionArg);
        }

        return promiseTransaction.then((transaction) => {
            return new Promise<ResolvedTextBlobInfo>((resolve, reject) => {
                statement.connection._pending.push('openBlob');
                statement.connection.openBlob(id, transaction, (err?: Error | null, blob?: WireResponse) => {

                    if (err) {
                        reject(err);
                        return;
                    }

                    const read = () => {
                        statement.connection.getSegment(blob as { handle: number }, (err?: Error | null, ret?: WireResponse) => {

                            if (err) {
                                if (singleTransaction) {
                                    transaction.rollback(() => reject(err));
                                } else {
                                    reject(err);
                                }
                                return;
                            }

                            if (ret && ret.buffer) {
                                const blr = new BlrReader(ret.buffer);
                                chunks.push(blr.readSegment());
                            }

                            if (!ret || ret.handle !== 2) {
                                read();
                                return;
                            }

                            infoValue.value = Xsql.decodeConnectionText(
                                statement.connection.options, Buffer.concat(chunks));
                            statement.connection.closeBlob(blob as { handle: number });
                            if (singleTransaction) {
                                transaction.commit((err?: Error | null) => {
                                    if (err) {
                                        reject(err);
                                    } else {
                                        resolve(infoValue);
                                    }
                                });
                            } else {
                                resolve(infoValue);
                            }
                        });
                    };

                    read();
                });
            });
        });
    };
}

function fetch_blob_async(statement: Statement, id: Quad, name: string | number, row: number, inline?: Buffer) {
    const cbTransaction = (transaction: Transaction, close: boolean, callback: BlobFetchCallback) => {
        statement.connection._pending.push('openBlob');
        statement.connection.openBlob(id, transaction, (err?: Error | null, blob?: WireResponse) => {
            let e: PipeableBlobEmitter | null = Object.assign(new Events.EventEmitter(), {
                pipe: (stream: NodeJS.WritableStream) => {
                    e!.on('data', (chunk: Buffer) => {
                        stream.write(chunk);
                    });
                    e!.on('end', () => {
                        stream.end();
                    });
                }
            });

            if (err) {
                return callback(err, name, e, row);
            }

            const read = () => {
                statement.connection.getSegment(blob as { handle: number }, (err?: Error | null, ret?: WireResponse) => {

                    if (err) {
                        transaction.rollback(() => {
                            if (e) e.emit('error', err);
                        });
                        return;
                    }

                    if (ret && ret.buffer) {
                        const blr = new BlrReader(ret.buffer);
                        const data = blr.readSegment();

                        if (e) e.emit('data', data);
                    }

                    if (!ret || ret.handle !== 2) {
                        read();
                        return;
                    }

                    statement.connection.closeBlob(blob as { handle: number });
                    if (close) {
                        transaction.commit((err?: Error | null) => {
                            if (err) {
                                if (e) e.emit('error', err);
                            } else {
                                if (e) e.emit('end');
                            }
                            e = null;
                        });
                    } else {
                        if (e) e.emit('end');
                        e = null;
                    }
                });
            };

            callback(err, name, e, row);
            read();
        });
    };

    return (transaction: Transaction | BlobFetchCallback, callback?: BlobFetchCallback) => {
        // callback(error, nameField, eventEmitter, row)
        const singleTransaction = callback === undefined;
        const actualCallback: BlobFetchCallback = singleTransaction ? (transaction as BlobFetchCallback) : callback;

        if (inline) {
            // sent inline with the row (protocol 19+): no op_open_blob round trips
            const data = inline;
            const e: PipeableBlobEmitter = Object.assign(new Events.EventEmitter(), {
                pipe: (stream: NodeJS.WritableStream) => {
                    e.on('data', (chunk: Buffer) => {
                        stream.write(chunk);
                    });
                    e.on('end', () => {
                        stream.end();
                    });
                }
            });

            actualCallback(null, name, e, row);

            setImmediate(() => {
                if (data) {
                    e.emit('data', data);
                }
                e.emit('end');
            });
            return;
        }

        if (singleTransaction) {
            statement.connection.startTransaction(Const.ISOLATION_READ_UNCOMMITTED, (err?: Error | null, startedTx?: Transaction) => {
                if (err) {
                    actualCallback(err);
                    return;
                }
                cbTransaction(startedTx!, singleTransaction, actualCallback);
            });
        } else {
            cbTransaction(transaction as Transaction, singleTransaction, actualCallback);
        }
    };
}

/**
 * Rows requested per op_fetch: the per-query `fetchSize` option, else the
 * connection one, else DEFAULT_FETCHSIZE. Anything but a positive integer
 * falls back to the default; values above MAX_FETCHSIZE are clamped (the
 * wire field is 16-bit).
 */
function resolveFetchSize(statement: Statement, options: InternalOptions | undefined): number {
    const size = Number(statement.options?.fetchSize ?? options?.fetchSize);
    if (Number.isInteger(size) && size > 0) {
        return Math.min(size, Const.MAX_FETCHSIZE);
    }
    return Const.DEFAULT_FETCHSIZE;
}

/**
 * Run processData(row, index, next) over every row in order, then done().
 * Iterative rather than recursive: a next() called synchronously from
 * processData only flags the row as handled and the while loop moves on,
 * so a large batch of synchronous rows no longer grows the stack by a few
 * frames per row (RangeError: Maximum call stack size exceeded). A next()
 * called later (asynchronous consumer) resumes the loop. Each row gets its
 * own next(); only its first call counts.
 */
function doSynchronousLoop<T = unknown>(
    data: T[],
    processData: (row: T, index: number, next: (err?: Error | null) => void) => void,
    done: (err?: Error | null) => void
) {
    if (!data || !data.length) {
        done();
        return;
    }

    let index = 0;
    let finished = false;

    const run = () => {
        while (index < data.length) {
            let called = false;
            let inCall = true;
            let advanced = false;

            const next = (err?: Error | null) => {
                if (called || finished) {
                    return;
                }
                called = true;
                if (err) {
                    finished = true;
                    done(err);
                    return;
                }
                index++;
                if (inCall) {
                    // synchronous next(): let the while loop continue
                    advanced = true;
                    return;
                }
                run();
            };

            try {
                processData(data[index], index, next);
            } finally {
                inCall = false;
            }
            if (!advanced) {
                // failed, or next() will be called asynchronously
                return;
            }
        }
        finished = true;
        done();
    };

    run();
}

function executeStreamRow(
    custom: InternalQueryOptions,
    row: unknown,
    index: number,
    output: Xsql.SQLVarBase[],
    next: (err?: Error | null) => void
) {
    let done = false;
    const finish = (err?: Error | null) => {
        if (done) {
            return;
        }
        done = true;
        next(err);
    };

    try {
        const ret = custom.on!(row, index, output, finish) as PromiseLike<unknown> | void;
        if (custom.on!.length < 4) {
            if (ret && typeof ret.then === 'function') {
                ret.then(() => finish(), finish);
            } else {
                finish();
            }
        } else if (ret && typeof ret.then === 'function') {
            ret.then(undefined, finish);
        }
    } catch (err) {
        finish(err as Error);
    }
}

function bufferReader(buffer: Buffer, max: number, writer: (b: Buffer, next: () => void) => void, cb: () => void, beg?: number, end?: number) {

    if (!beg)
        beg = 0;

    if (!end)
        end = max;

    if (end >= buffer.length)
        end = undefined;

    var b = buffer.slice(beg, end);

    writer(b, function() {

        if (end === undefined) {
            cb();
            return;
        }

        bufferReader(buffer, max, writer, cb, beg + max, end + max);
    });
}

/**
 * Parse dbCryptConfig option and convert to bytes.
 * Supports:
 * - "base64:<value>" - decodes base64 to bytes
 * - plain string - encodes as UTF-8
 * - undefined/null/empty - returns empty buffer
 */
function parseDbCryptConfig(config: string | null | undefined): Buffer {
    if (!config) {
        return Buffer.alloc(0);
    }

    // Check if it's a base64 encoded value
    if (config.startsWith('base64:')) {
        const base64Value = config.substring(7);
        try {
            return Buffer.from(base64Value, 'base64');
        } catch (e) {
            console.error('Failed to decode base64 dbCryptConfig, returning empty buffer:', e);
            return Buffer.alloc(0);
        }
    }

    // Plain string - encode as UTF-8
    return Buffer.from(config, 'utf8');
}

Connection.decodeResponse = decodeResponse;
Connection.fetch_blob_async_transaction = fetch_blob_async_transaction;
Connection.fetch_blob_async = fetch_blob_async;
Connection.joinBlobSegments = joinBlobSegments;
Connection.parseValueIfJson = parseValueIfJson;
Connection.describe = describe;
Connection.doSynchronousLoop = doSynchronousLoop;
Connection.parseCryptKeys = parseCryptKeys;
Connection.clearAuthPluginCache = clearAuthPluginCache;
Connection.resetLegacyAuthWarning = resetLegacyAuthWarning;
export = Connection;
