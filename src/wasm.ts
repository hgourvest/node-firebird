/***************************************
 *
 *   Optional embedded WebAssembly engine (`firebird-wasm`)
 *
 *   `{ wasm: true }` runs the Firebird engine in-process, compiled to
 *   WebAssembly by the optional `firebird-wasm` package: no server, no
 *   `libfbclient`, no native addon. The `Database` / `Transaction` API is
 *   the same one the wire protocol and the native adapter expose.
 *
 ***************************************/

import Events from 'events';
import fs from 'fs';
import path from 'path';
import { fromCallback, toError, type Callback, type SimpleCallback } from './callback';
import Const from './wire/const';
import { buildSchemaSearchPath, escape, resetSessionByQuery, wireOnlyTransactionOptions } from './utils';
import { parseNamedPlaceholders } from './named-params';
import { hasCredentialFunctions, resolveCredentials } from './credentials';
import { temporalKind, temporalText, wantsTemporal, requireTemporal, type TemporalTarget } from './temporal';
import { makeSqlTag, type SqlTag } from './sql-template';
import { resolveKeyTransform, setCell } from './wire/xsqlvar';
import Pool from './pool';
import { normalizeOptions } from './uri';
import {
    hasQuerySubscribers,
    publishQueryStart,
    publishQueryEnd,
    publishQueryError,
    hasTransactionSubscribers,
    nowMs,
    publishTransaction,
} from './diagnostics';
import type {
    BatchOptions,
    BatchResult,
    ConnectionPool,
    Database,
    DatabaseCallback,
    Isolation,
    Options,
    QueryOptions,
    QueryParams,
    TransactionCallback,
    TransactionOptions,
} from './types';

/** URI prefix of a database that lives only in memory. */
export const WASM_MEMORY_PREFIX = 'memory://';

/* Firebird SQL type codes, as `firebird-wasm` reports them in `fields`. */
const SQL_VARYING = 448;
const SQL_TEXT = 452;
const SQL_DOUBLE = 480;
const SQL_FLOAT = 482;
const SQL_LONG = 496;
const SQL_SHORT = 500;
const SQL_TIMESTAMP = 510;
const SQL_BLOB = 520;
const SQL_TYPE_TIME = 560;
const SQL_TYPE_DATE = 570;
const SQL_INT64 = 580;
const SQL_INT128 = 32752;
const SQL_TIMESTAMP_TZ_EX = 32748;
const SQL_TIME_TZ_EX = 32750;
const SQL_TIMESTAMP_TZ = 32754;
const SQL_TIME_TZ = 32756;

const SQL_TYPE_NAMES: Record<number, string> = {
    [SQL_VARYING]: 'VARYING',
    [SQL_TEXT]: 'TEXT',
    [SQL_DOUBLE]: 'DOUBLE',
    [SQL_FLOAT]: 'FLOAT',
    [SQL_LONG]: 'LONG',
    [SQL_SHORT]: 'SHORT',
    [SQL_TIMESTAMP]: 'TIMESTAMP',
    [SQL_BLOB]: 'BLOB',
    [SQL_TYPE_TIME]: 'TIME',
    [SQL_TYPE_DATE]: 'DATE',
    [SQL_INT64]: 'INT64',
    [SQL_INT128]: 'INT128',
    [SQL_TIMESTAMP_TZ_EX]: 'TIMESTAMP_TZ_EX',
    [SQL_TIME_TZ_EX]: 'TIME_TZ_EX',
    [SQL_TIMESTAMP_TZ]: 'TIMESTAMP_TZ',
    [SQL_TIME_TZ]: 'TIME_TZ',
};

const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);

let cachedWasmModule: any = undefined;

/**
 * Attempt to load the optional `firebird-wasm` package.
 * Checks `process.env.FIREBIRD_WASM_PATH` (if set), then standard Node
 * module resolution. Returns `null` when it is not installed.
 */
export function loadWasmDriver(): any | null {
    if (cachedWasmModule !== undefined) {
        return cachedWasmModule;
    }
    const candidates: string[] = [];
    if (process.env.FIREBIRD_WASM_PATH) {
        candidates.push(process.env.FIREBIRD_WASM_PATH);
    }
    candidates.push('firebird-wasm');

    for (const candidate of candidates) {
        try {
            // eslint-disable-next-line @typescript-eslint/no-require-imports
            const mod = require(candidate);
            if (mod && typeof mod.FirebirdBrowser === 'function') {
                cachedWasmModule = mod;
                return mod;
            }
        } catch {
            // try next candidate
        }
    }
    cachedWasmModule = null;
    return null;
}

/** Returns `true` when the optional `firebird-wasm` package can be loaded. */
export function hasWasmDriver(): boolean {
    return loadWasmDriver() !== null;
}

function requireWasmDriver(): any {
    const mod = loadWasmDriver();
    if (!mod) {
        throw new Error(
            'Optional WebAssembly engine "firebird-wasm" is not installed. ' +
                'Install it with: npm install firebird-wasm'
        );
    }
    return mod;
}

/* ------------------------------------------------------------------ */
/*  Engine registry: one in-process engine per database                */
/* ------------------------------------------------------------------ */

type PersistMode = 'commit' | 'detach' | 'manual';

interface EngineEntry {
    key: string;
    fb: any;
    refs: number;
    /** Absolute path of the backing `.fdb` file; undefined for `memory://`. */
    file?: string;
    persistMode: PersistMode;
    /** Serializes writes of the database image to disk. */
    persistChain: Promise<void>;
    /** Per-SQL input parameter types, only looked up when a Date is bound. */
    paramTypes: Map<string, number[]>;
    /** Single-writer lock, see acquireWriteLock(). */
    writeLock: WriteLock;
    /**
     * The engine runs one session for every attachment to the database, so
     * a connection's searchPath / defaultSchema is applied to that session
     * before each of its statements: this is the path set last, `null` for
     * the server default.
     */
    searchPath: string | null;
    /** Whether the engine has time zone region data (else regions act as UTC). */
    zoneRegions: boolean;
    closed: boolean;
}

interface WriteLock {
    held: boolean;
    waiters: Array<() => void>;
}

const engines = new Map<string, EngineEntry>();
let engineSeq = 0;

type OpenMode = 'attach' | 'create' | 'attachOrCreate';

function resolveTarget(opts: any): { key: string; file?: string } {
    let db: string = opts.database || opts.filename || WASM_MEMORY_PREFIX;
    if (db.startsWith(WASM_MEMORY_PREFIX)) {
        return { key: db };
    }
    if (db.startsWith('file://')) {
        db = new URL(db).pathname;
    }
    const file = path.resolve(db);
    return { key: 'file:' + file, file };
}

function ioError(message: string): Error {
    const err: any = new Error(message);
    err.gdscode = 335544344; // isc_io_error
    return err;
}

function persistMode(opts: any): PersistMode {
    const mode = opts.wasmPersist || 'commit';
    if (mode !== 'commit' && mode !== 'detach' && mode !== 'manual') {
        throw new Error('Invalid wasmPersist option: ' + mode + ' (expected "commit", "detach" or "manual")');
    }
    return mode;
}

async function openEngine(opts: any, mode: OpenMode): Promise<EngineEntry> {
    const mod = requireWasmDriver();
    const { key, file } = resolveTarget(opts);

    const existing = engines.get(key);
    if (existing && !existing.closed) {
        if (mode === 'create') {
            throw ioError('Database ' + (file || key) + ' already exists (it is open in this process)');
        }
        existing.refs++;
        return existing;
    }

    let seed: Uint8Array | undefined;
    if (file) {
        const exists = fs.existsSync(file);
        if (exists && mode === 'create') {
            throw ioError('Database ' + file + ' already exists');
        }
        if (!exists && mode === 'attach') {
            throw ioError('I/O error during "open" operation for file "' + file + '": file does not exist');
        }
        if (exists) {
            const bytes = fs.readFileSync(file);
            seed = new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        }
    }

    const userOpts = opts.wasmOptions || {};
    const fbOptions: any = {
        ...userOpts,
        // Binary BLOBs as bytes rather than base64; everything else is
        // converted by this adapter to node-firebird's own conventions.
        types: { ...userOpts.types, binary: true },
    };
    if (seed) {
        fbOptions.loadDataDir = seed;
    }
    // memory:// names are kept so two engines never share a file name; a
    // file-backed database runs on an in-memory image of the .fdb file.
    const engineName = file ? `${WASM_MEMORY_PREFIX}node-firebird-${process.pid}-${++engineSeq}` : key;
    const fb = new mod.FirebirdBrowser(engineName, fbOptions);
    let zoneRegions = true;
    try {
        await fb.query('SELECT 1 FROM RDB$DATABASE');
        try {
            // fails when the engine was built without ICU time zone data
            await fb.query('SELECT RDB$TIME_ZONE_UTIL.DATABASE_VERSION() FROM RDB$DATABASE');
        } catch {
            zoneRegions = false;
        }
    } catch (err) {
        try {
            await fb.close();
        } catch {
            // ignore
        }
        throw err;
    }

    const entry: EngineEntry = {
        key,
        fb,
        refs: 1,
        file,
        persistMode: persistMode(opts),
        persistChain: Promise.resolve(),
        paramTypes: new Map(),
        writeLock: { held: false, waiters: [] },
        searchPath: null,
        zoneRegions,
        closed: false,
    };
    engines.set(key, entry);
    if (file && !seed) {
        // a freshly created file-backed database exists on disk at once
        await persistEngine(entry);
    }
    return entry;
}

/**
 * firebird-wasm starts every transaction in WAIT mode, and its engine runs
 * synchronously on this thread. A statement that waits for a row lock held by
 * another transaction of the same process would therefore block the event
 * loop forever, because nothing can run to release that lock. To avoid this,
 * writers take turns, as in SQLite: one read-write transaction (or
 * autocommitted write) at a time per database. The others queue, and fail
 * with a lock conflict after `wasmLockTimeout` ms. Readers never queue.
 */
const DEFAULT_LOCK_TIMEOUT = 10000;

function lockConflict(timeoutMs: number): Error {
    const err: any = new Error(
        'lock conflict on no wait transaction: another read-write transaction on this embedded WASM database ' +
            'is still open after ' + timeoutMs + ' ms (wasmLockTimeout). Writers take turns; ' +
            'commit or roll back the open transaction, or do this write inside it.'
    );
    err.gdscode = 335544345; // isc_lock_conflict
    err.code = 'ELOCKED';
    return err;
}

function acquireWriteLock(entry: EngineEntry, timeoutMs: number): Promise<() => void> {
    const lock = entry.writeLock;
    let released = false;
    const release = () => {
        if (released) return;
        released = true;
        const next = lock.waiters.shift();
        if (next) next();
        else lock.held = false;
    };
    if (!lock.held) {
        lock.held = true;
        return Promise.resolve(release);
    }
    if (timeoutMs <= 0) {
        return Promise.reject(lockConflict(0));
    }
    return new Promise((resolve, reject) => {
        const grant = () => {
            clearTimeout(timer);
            resolve(release);
        };
        const timer = setTimeout(() => {
            const i = lock.waiters.indexOf(grant);
            if (i >= 0) lock.waiters.splice(i, 1);
            reject(lockConflict(timeoutMs));
        }, timeoutMs);
        lock.waiters.push(grant);
    });
}

function persistEngine(entry: EngineEntry): Promise<void> {
    if (!entry.file || entry.closed) {
        return entry.persistChain;
    }
    const file = entry.file;
    entry.persistChain = entry.persistChain
        .catch(() => undefined)
        .then(async () => {
            const bytes: Uint8Array = await entry.fb.dumpDataDir();
            const tmp = file + '.' + process.pid + '.tmp';
            await fs.promises.writeFile(tmp, bytes);
            await fs.promises.rename(tmp, file);
        });
    return entry.persistChain;
}

async function releaseEngine(entry: EngineEntry, drop: boolean): Promise<void> {
    if (entry.closed) {
        return;
    }
    entry.refs--;
    if (entry.refs > 0 && !drop) {
        return;
    }
    if (!drop && entry.persistMode !== 'manual') {
        await persistEngine(entry);
    } else {
        await entry.persistChain.catch(() => undefined);
    }
    entry.closed = true;
    if (engines.get(entry.key) === entry) {
        engines.delete(entry.key);
    }
    await entry.fb.close();
    if (drop && entry.file) {
        await fs.promises.rm(entry.file, { force: true });
    }
}

/* ------------------------------------------------------------------ */
/*  Value conversion: firebird-wasm  <->  node-firebird conventions    */
/* ------------------------------------------------------------------ */

function pad(n: number, width = 2): string {
    return String(n).padStart(width, '0');
}

function isTimeZoneType(type: number | undefined): boolean {
    return type === SQL_TIMESTAMP_TZ || type === SQL_TIMESTAMP_TZ_EX || type === SQL_TIME_TZ || type === SQL_TIME_TZ_EX;
}

/** The Temporal target family of a described parameter type. */
function temporalTarget(type: number | undefined): TemporalTarget {
    switch (type) {
        case SQL_TYPE_DATE: return 'DATE';
        case SQL_TYPE_TIME: return 'TIME';
        case SQL_TIMESTAMP: return 'TIMESTAMP';
        case SQL_TIME_TZ:
        case SQL_TIME_TZ_EX: return 'TIME_TZ';
        case SQL_TIMESTAMP_TZ:
        case SQL_TIMESTAMP_TZ_EX: return 'TIMESTAMP_TZ';
        default: return 'OTHER';
    }
}

function formatDateParam(d: Date, type: number | undefined): string {
    if (isTimeZoneType(type)) {
        // the instant itself, as the wire protocol sends it, whatever the session time zone
        const iso = d.toISOString(); // YYYY-MM-DDTHH:MM:SS.mmmZ (or ±YYYYYY-...)
        const t = iso.indexOf('T');
        const time = iso.slice(t + 1, -1) + ' UTC';
        return type === SQL_TIME_TZ || type === SQL_TIME_TZ_EX ? time : iso.slice(0, t) + ' ' + time;
    }
    const date = d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
    const time = pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds()) + '.' + pad(d.getMilliseconds(), 3);
    if (type === SQL_TYPE_DATE) return date;
    if (type === SQL_TYPE_TIME) return time;
    return date + ' ' + time;
}

function parseDateParts(text: string): Date | string {
    // fast path for the common 'YYYY-MM-DD' / 'YYYY-MM-DDTHH:MM:SS.ffff' (years 1000-9999)
    if ((text.length === 10 || text.length === 24) && text.charCodeAt(4) === 45 && text.charCodeAt(0) !== 48) {
        const y = +text.slice(0, 4);
        const mo = +text.slice(5, 7) - 1;
        const d = +text.slice(8, 10);
        if (text.length === 10) return new Date(y, mo, d);
        return new Date(y, mo, d, +text.slice(11, 13), +text.slice(14, 16), +text.slice(17, 19), +text.slice(20, 23));
    }
    // 'YYYY-MM-DD', 'HH:MM:SS.ffff' or 'YYYY-MM-DDTHH:MM:SS.ffff'
    const m = /^(?:(-?\d{4,})-(\d{2})-(\d{2}))?[T ]?(?:(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,4}))?)?$/.exec(text);
    if (!m) return text;
    const [, y, mo, d, h, mi, s, frac] = m;
    const ms = frac ? Math.floor(Number(frac.padEnd(4, '0')) / 10) : 0;
    if (y === undefined) {
        return new Date(1970, 0, 1, Number(h), Number(mi), Number(s), ms);
    }
    const date = new Date(Number(y), Number(mo) - 1, Number(d), Number(h || 0), Number(mi || 0), Number(s || 0), ms);
    if (Number(y) < 100) date.setFullYear(Number(y));
    return date;
}

/* Offsets of IANA time zone regions, through Intl (cached formatter per zone). */
const zoneFormats = new Map<string, Intl.DateTimeFormat | null>();

function zoneFormat(zone: string): Intl.DateTimeFormat | null {
    let fmt = zoneFormats.get(zone);
    if (fmt === undefined) {
        try {
            fmt = new Intl.DateTimeFormat('en-US', {
                timeZone: zone,
                hourCycle: 'h23',
                year: 'numeric',
                month: 'numeric',
                day: 'numeric',
                hour: 'numeric',
                minute: 'numeric',
                second: 'numeric',
            });
        } catch {
            fmt = null; // a region this runtime's ICU does not know
        }
        zoneFormats.set(zone, fmt);
    }
    return fmt;
}

/** Offset in ms of `zone` (a region name or ±HH:MM) at the UTC instant `ms`. */
function zoneOffset(zone: string, ms: number): number | null {
    const m = /^([+-])(\d{1,2}):?(\d{2})$/.exec(zone);
    if (m) {
        const off = (Number(m[2]) * 60 + Number(m[3])) * 60000;
        return m[1] === '-' ? -off : off;
    }
    if (zone === 'UTC' || zone === 'GMT') return 0;
    const fmt = zoneFormat(zone);
    if (!fmt) return null;
    const p: Record<string, number> = {};
    for (const part of fmt.formatToParts(new Date(ms))) {
        if (part.type !== 'literal' && part.type !== 'era') p[part.type] = Number(part.value);
    }
    const wall = new Date(0);
    wall.setUTCFullYear(p.year, p.month - 1, p.day);
    wall.setUTCHours(p.hour, p.minute, p.second, 0);
    return wall.getTime() - (ms - (((ms % 1000) + 1000) % 1000));
}

/** The UTC instant of wall-clock time `wall` (ms, as if UTC) in `zone`. */
function wallToInstant(wall: number, zone: string): number | null {
    const first = zoneOffset(zone, wall);
    if (first === null) return null;
    const guess = wall - first;
    const second = zoneOffset(zone, guess);
    return second === null || second === first ? guess : wall - second;
}

/**
 * TIMESTAMP / TIME WITH TIME ZONE arrive as text with the zone
 * ('2024-03-10T12:34:56.7890 Europe/Bucharest', '12:34:56.7890 +02:00'). The
 * wire protocol gives the UTC instant as a Date (for TIME, on 1970-01-01
 * UTC), whatever dateStrings says: so does this. A TIME in a zone region uses
 * that region's offset on 2020-01-01, as Firebird does. A region is resolved
 * through Intl, unless the engine itself has no time zone data (then it
 * reads every region as UTC, and so must we to agree with it). Text that does
 * not parse, or a region Intl does not know, is returned unchanged.
 */
function parseZoned(text: string, zoneRegions: boolean): Date | string {
    const m = /^(?:(-?\d{4,})-(\d{2})-(\d{2})[T ])?(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,4}))? (\S+)$/.exec(text);
    if (!m) return text;
    const [, y, mo, d, h, mi, s, frac, zone] = m;
    const ms = frac ? Math.floor(Number(frac.padEnd(4, '0')) / 10) : 0;
    const wall = new Date(0);
    wall.setUTCFullYear(y === undefined ? 2020 : Number(y), y === undefined ? 0 : Number(mo) - 1, y === undefined ? 1 : Number(d));
    wall.setUTCHours(Number(h), Number(mi), Number(s), ms);
    // an engine built without time zone data treats every region as UTC
    const instant = zoneRegions || /^[+-]/.test(zone) ? wallToInstant(wall.getTime(), zone) : wall.getTime();
    if (instant === null) return text;
    if (y !== undefined) return new Date(instant);
    const day = 86400000;
    return new Date((((instant - Date.UTC(2020, 0, 1)) % day) + day) % day);
}

function wantsDateString(kind: string, options: any): boolean {
    const ds = options && options.dateStrings;
    if (!ds) return false;
    if (ds === true) return true;
    return Array.isArray(ds) && ds.some((t: string) => String(t).toUpperCase() === kind);
}

function convertNumeric(value: any, type: number, mode: string): any {
    if (mode === 'string') {
        return typeof value === 'string' ? value : String(value);
    }
    if (typeof value === 'number') {
        return value;
    }
    const text = String(value);
    if (mode === 'lossy' && type !== SQL_INT128) {
        return Number(text);
    }
    // 'safe', and INT128 in 'lossy': a number only when it is exact
    const digits = text.replace(/[-.]/g, '');
    try {
        if (BigInt(digits) <= MAX_SAFE) return Number(text);
    } catch {
        // not a plain decimal: keep the string
    }
    return text;
}

interface Converter {
    (value: any): any;
}

/**
 * Temporal results (the `temporal` option) from the engine's text: DATE,
 * TIME and TIMESTAMP as Plain types, TIMESTAMP WITH TIME ZONE as a
 * ZonedDateTime of its wall clock in its zone (a wall time repeated by a
 * DST fold resolves to the earlier instant: the text does not say which),
 * and TIME WITH TIME ZONE as the text itself. Text that does not parse is
 * returned unchanged.
 */
function temporalConverter(type: number, zoneRegions: boolean): Converter | null {
    const T = requireTemporal();
    const guard = (fn: (text: string) => any): Converter => (v: any) => {
        if (typeof v !== 'string') return v;
        try {
            return fn(v);
        } catch {
            return v;
        }
    };
    switch (type) {
        case SQL_TYPE_DATE:
            return guard((v) => T.PlainDate.from(v));
        case SQL_TYPE_TIME:
            return guard((v) => T.PlainTime.from(v));
        case SQL_TIMESTAMP:
            return guard((v) => T.PlainDateTime.from(v.replace(' ', 'T')));
        case SQL_TIMESTAMP_TZ:
        case SQL_TIMESTAMP_TZ_EX:
            return guard((v) => {
                const m = /^(\S+)[T ](\S+) (\S+)$/.exec(v);
                if (!m) return v;
                // an engine built without time zone data reads every region as UTC
                const zone = zoneRegions || /^[+-]/.test(m[3]) ? m[3] : 'UTC';
                return T.PlainDateTime.from(m[1] + 'T' + m[2]).toZonedDateTime(zone, { disambiguation: 'earlier' });
            });
        default:
            return null; // TIME WITH TIME ZONE: the text as it is
    }
}

function buildConverters(fields: any[], options: any, zoneRegions: boolean): Array<Converter | null> {
    const mode = (options && options.numericMode) || Const.NUMERIC_MODE_LOSSY;
    const temporal = wantsTemporal(options);
    return fields.map((f) => {
        const type = f.type;
        if (temporal) {
            switch (type) {
                case SQL_TYPE_DATE:
                case SQL_TYPE_TIME:
                case SQL_TIMESTAMP:
                    if (wantsDateString(type === SQL_TYPE_DATE ? 'DATE' : type === SQL_TYPE_TIME ? 'TIME' : 'TIMESTAMP', options)) break;
                    return temporalConverter(type, zoneRegions);
                case SQL_TIMESTAMP_TZ:
                case SQL_TIMESTAMP_TZ_EX:
                case SQL_TIME_TZ:
                case SQL_TIME_TZ_EX:
                    return temporalConverter(type, zoneRegions);
            }
        }
        switch (type) {
            case SQL_SHORT:
            case SQL_LONG:
            case SQL_INT64:
            case SQL_INT128:
                if (type !== SQL_INT128 && !f.scale && mode === 'lossy') {
                    return (v: any) => (typeof v === 'number' ? v : Number(v));
                }
                return (v: any) => convertNumeric(v, type, mode);
            case SQL_TYPE_DATE:
                return wantsDateString('DATE', options) ? null : (v: any) => parseDateParts(v);
            case SQL_TYPE_TIME:
                return wantsDateString('TIME', options) ? null : (v: any) => parseDateParts(v);
            case SQL_TIMESTAMP:
                return wantsDateString('TIMESTAMP', options)
                    ? (v: any) => String(v).replace('T', ' ')
                    : (v: any) => parseDateParts(v);
            case SQL_TIMESTAMP_TZ:
            case SQL_TIMESTAMP_TZ_EX:
            case SQL_TIME_TZ:
            case SQL_TIME_TZ_EX:
                return (v: any) => (typeof v === 'string' ? parseZoned(v, zoneRegions) : v);
            case SQL_BLOB:
                if (f.subType === 1) return null;
                return (v: any) => (v instanceof Uint8Array ? Buffer.from(v.buffer, v.byteOffset, v.byteLength) : v);
            default:
                return null;
        }
    });
}

function transformKey(rawKey: string, lowercaseKeys: boolean, transformFn?: (k: string) => string): string {
    let key = lowercaseKeys ? rawKey.toLowerCase() : rawKey;
    if (transformFn) {
        try {
            key = transformFn(key);
        } catch {
            // fall back to the untransformed key
        }
    }
    return key;
}

function shapeRows(result: any, asObject: boolean, options: any, queryOptions: QueryOptions | undefined, zoneRegions: boolean): any[] {
    const fields: any[] = result.fields || [];
    const rawRows: any[][] = result.rows || [];
    // per-query dateStrings overrides the connection option, as on the wire backend
    const converters = buildConverters(fields,
        queryOptions && (queryOptions.dateStrings !== undefined || queryOptions.temporal !== undefined)
            ? {
                ...options,
                ...(queryOptions.dateStrings !== undefined ? { dateStrings: queryOptions.dateStrings } : null),
                ...(queryOptions.temporal !== undefined ? { temporal: queryOptions.temporal } : null),
            }
            : options, zoneRegions);
    const lowercaseKeys = Boolean(options && options.lowercase_keys);
    const transformFn = resolveKeyTransform(queryOptions, options);
    const keys = fields.map((f) => transformKey(f.name, lowercaseKeys, transformFn));

    const out: any[] = [];
    for (let r = 0; r < rawRows.length; r++) {
        const raw = rawRows[r];
        const row: any = asObject ? {} : [];
        for (let i = 0; i < fields.length; i++) {
            let v = raw[i];
            if (v !== null && v !== undefined) {
                const conv = converters[i];
                if (conv) v = conv(v);
            } else {
                v = null;
            }
            if (asObject) setCell(row, keys[i], v);
            else row[i] = v;
        }
        out.push(row);
    }
    return out;
}

function describeWasmFields(fields: any[]): any[] {
    return fields.map((f) => ({
        alias: f.name,
        field: f.name,
        type: f.type,
        typeName: SQL_TYPE_NAMES[f.type] || f.typeName,
        subType: f.subType,
        scale: f.scale,
        length: f.length,
        nullable: f.nullable,
    }));
}

/* ------------------------------------------------------------------ */
/*  Statement classification                                           */
/* ------------------------------------------------------------------ */

type StatementClass = 'select' | 'dml' | 'procedure' | 'block' | 'other';

function leadingWords(sql: string): string {
    // strip leading comments and whitespace, look at the first two words
    const stripped = sql.replace(/^(?:\s+|--[^\n]*\n?|\/\*[\s\S]*?\*\/)*/, '');
    return stripped.slice(0, 32).toUpperCase();
}

function classify(sql: string): StatementClass {
    const head = leadingWords(sql);
    if (/^(SELECT|WITH)\b/.test(head)) return 'select';
    if (/^(INSERT|UPDATE|DELETE|MERGE)\b/.test(head)) return 'dml';
    if (/^EXECUTE\s+PROCEDURE\b/.test(head)) return 'procedure';
    if (/^EXECUTE\s+BLOCK\b/.test(head)) return 'block';
    return 'other';
}

function hasReturning(sql: string): boolean {
    return /\bRETURNING\b/i.test(sql);
}

/* ------------------------------------------------------------------ */
/*  Errors                                                             */
/* ------------------------------------------------------------------ */

function normalizeWasmError(err: any, sql?: string): Error {
    const mod = loadWasmDriver();
    const e: any = toError(err);
    if (sql && typeof e.message === 'string') {
        // "Firebird exec failed for: <sql> (code 6): fb_execute_params: <engine message>"
        const head = /^Firebird \w+ failed for: /.exec(e.message);
        if (head && e.message.startsWith(head[0] + sql)) {
            const rest = e.message.slice(head[0].length + sql.length);
            const tail = /^(?: \(code \d+\))?: (?:fb_\w+: )?/.exec(rest);
            if (tail) e.message = rest.slice(tail[0].length);
        }
    }
    if (mod && typeof mod.parseFirebirdError === 'function' && e.gdscode === undefined) {
        try {
            const details = mod.parseFirebirdError(err, sql);
            if (details.gdscode !== undefined) e.gdscode = details.gdscode;
            if (details.sqlcode !== undefined) e.sqlcode = details.sqlcode;
            if (details.sqlState !== undefined) e.sqlState = details.sqlState;
        } catch {
            // keep the plain error
        }
    }
    return e;
}

/* ------------------------------------------------------------------ */
/*  Transactions                                                       */
/* ------------------------------------------------------------------ */

function isNoWait(options?: TransactionOptions | Isolation): boolean {
    const isoArray = !options ? undefined : Array.isArray(options) ? options : options.isolation;
    return Boolean(isoArray && isoArray.includes(Const.isc_tpb_nowait));
}

/** Whether an autocommitted statement may write (and so needs the write lock). */
function mayWrite(sql: string): boolean {
    return classify(sql) !== 'select' || /\bWITH\s+LOCK\b|\bFOR\s+UPDATE\b/i.test(sql);
}

function mapTransactionOptions(options?: TransactionOptions | Isolation): any {
    if (!options) {
        return {};
    }
    const isoArray = Array.isArray(options) ? options : options.isolation;
    const readOnly = !Array.isArray(options) && Boolean(options.readOnly);
    const result: any = {};
    if (readOnly || (isoArray && isoArray.includes(Const.isc_tpb_read))) {
        result.readOnly = true;
    }
    if (isoArray) {
        if (isoArray.includes(Const.isc_tpb_consistency)) {
            result.isolationLevel = 'SNAPSHOT_TABLE_STABILITY';
        } else if (isoArray.includes(Const.isc_tpb_concurrency)) {
            result.isolationLevel = 'SNAPSHOT';
        } else if (isoArray.includes(Const.isc_tpb_read_committed)) {
            result.isolationLevel = 'READ_COMMITTED';
        }
    }
    return result;
}

const ROLLBACK = Symbol('node-firebird-wasm-rollback');

/**
 * firebird-wasm scopes a transaction to a callback; node-firebird hands out
 * a transaction object finished later by commit()/rollback(). The callback
 * is kept open on a gate promise that commit resolves and rollback rejects.
 */
interface OpenTx {
    tx: any;
    finish: (commit: boolean) => Promise<void>;
}

async function openWasmTransaction(fb: any, wasmTxOpts: any): Promise<OpenTx> {
    let release!: (commit: boolean) => void;
    const gate = new Promise<void>((resolve, reject) => {
        release = (commit) => (commit ? resolve() : reject(ROLLBACK));
    });
    let started!: (tx: any) => void;
    const ready = new Promise<any>((resolve) => (started = resolve));
    const done: Promise<void> = fb.transaction(async (tx: any) => {
        started(tx);
        await gate;
    }, wasmTxOpts);
    // `done` may reject before the transaction ever starts
    const tx = await Promise.race([ready, done.then(() => {
        throw new Error('Transaction ended before it started');
    })]);
    return {
        tx,
        finish: async (commit: boolean) => {
            release(commit);
            try {
                await done;
            } catch (err) {
                if (err !== ROLLBACK) throw err;
            }
        },
    };
}

/** Execute one statement on a firebird-wasm database or transaction. */
async function runStatement(
    executor: any,
    db: WasmDatabase,
    query: string,
    params: any,
    asObject: boolean,
    options: QueryOptions | undefined
): Promise<{ value: any; rows: number; isSelect: boolean; wrote: boolean }> {
    await db._applySearchPath();
    const { sql, values } = await db._prepareParams(query, params, options);
    const kind = classify(sql);
    const withMeta = Boolean(options && (options as any).withMeta);

    try {
        if ((kind === 'dml' && !hasReturning(sql)) || kind === 'other') {
            // node-firebird runs exactly one statement per call. The database
            // level exec() of firebird-wasm treats its text as a script and
            // splits it at ';', which cuts a PSQL body (CREATE PROCEDURE /
            // TRIGGER / FUNCTION ... BEGIN ...; END) in two. A transaction's
            // exec() runs the text as one statement, so autocommitted writes
            // go through a one-statement transaction instead.
            const res = executor === db._fb()
                ? await executor.transaction((tx: any) => tx.exec(sql, values))
                : await executor.exec(sql, values);
            const affected = Array.isArray(res)
                ? res.reduce((n: number, r: any) => n + (r && r.affectedRows ? r.affectedRows : 0), 0)
                : (res && res.affectedRows) || 0;
            if (kind === 'other') db._paramTypes().clear(); // DDL may change parameter types
            const value = withMeta
                ? { rows: [], fields: [], affectedRows: affected, warnings: [] }
                : undefined;
            return { value, rows: affected, isSelect: false, wrote: true };
        }

        const result = await executor.query(sql, values, { rowMode: 'array' });
        const rows = shapeRows(result, asObject, db.options, options, db._zoneRegions());
        const isSelect = kind === 'select' || kind === 'block';
        let value: any;
        if (withMeta) {
            value = {
                rows,
                fields: describeWasmFields(result.fields || []),
                affectedRows: isSelect ? rows.length : (result.affectedRows ?? rows.length),
                warnings: [],
            };
        } else if (isSelect) {
            value = rows;
        } else if (rows.length === 0) {
            value = (result.fields || []).length ? (asObject ? {} : []) : undefined;
        } else {
            // EXECUTE PROCEDURE / single-row RETURNING give one row, like the
            // wire protocol; a multi-row RETURNING (Firebird 5+) gives them all
            value = rows.length === 1 ? rows[0] : rows;
        }
        return { value, rows: rows.length, isSelect, wrote: !isSelect || kind === 'block' };
    } catch (err) {
        throw normalizeWasmError(err, sql);
    }
}

export class WasmTransaction {
    db: WasmDatabase;
    connection: any;
    private _open: OpenTx;
    private _wasmTxOpts: any;
    private _release?: () => void;
    private _finished = false;
    private _wrote = false;
    private _sql?: SqlTag;
    private _savepointDepth = 0;

    constructor(db: WasmDatabase, open: OpenTx, wasmTxOpts: any, release?: () => void) {
        this._release = release;
        this.db = db;
        this.connection = db.connection;
        this._open = open;
        this._wasmTxOpts = wasmTxOpts;
    }

    /** The underlying `firebird-wasm` transaction. */
    get wasmTransaction(): any {
        return this._open.tx;
    }

    get sql(): SqlTag {
        return (
            this._sql ||
            (this._sql = makeSqlTag((text, params, options) =>
                this.queryAsync(text, params, { ...options, namedPlaceholders: false })
            ))
        );
    }

    private _assertOpen(): void {
        if (this._finished) {
            throw new Error('Transaction is already finished');
        }
    }

    async _runQuery(query: string, params: any, asObject: boolean, options?: QueryOptions): Promise<any> {
        const diagStart = hasQuerySubscribers()
            ? publishQueryStart(query, params, this.db.options, this, false)
            : 0;
        try {
            this._assertOpen();
            const res = await runStatement(this._open.tx, this.db, query, params, asObject, options);
            if (res.wrote) this._wrote = true;
            publishQueryEnd(diagStart, query, params, this.db.options, this, res.rows, res.isSelect, false);
            return res.value;
        } catch (err) {
            const e = toError(err);
            publishQueryError(diagStart, query, params, this.db.options, this, e, false);
            throw e;
        }
    }

    query(query: string, params?: QueryParams | Callback, callback?: any, options?: QueryOptions): void {
        if (typeof params === 'function') {
            options = callback;
            callback = params;
            params = undefined;
        }
        this._runQuery(query, params, true, options).then(
            (res) => callback && callback(undefined, res),
            (err) => callback && callback(toError(err))
        );
    }

    execute(query: string, params?: QueryParams | Callback, callback?: any, options?: QueryOptions): void {
        if (typeof params === 'function') {
            options = callback;
            callback = params;
            params = undefined;
        }
        this._runQuery(query, params, false, options).then(
            (res) => callback && callback(undefined, res),
            (err) => callback && callback(toError(err))
        );
    }

    executeBatch(query: string, rows: QueryParams[], callback?: any, options?: BatchOptions): void {
        this.executeBatchAsync(query, rows, options).then(
            (res) => callback && callback(undefined, res),
            (err) => callback && callback(toError(err))
        );
    }

    async executeBatchAsync(query: string, rows: QueryParams[], _options?: BatchOptions): Promise<BatchResult> {
        const diagStart = hasQuerySubscribers()
            ? publishQueryStart(query, rows, this.db.options, this, true)
            : 0;
        try {
            this._assertOpen();
            if (!Array.isArray(rows)) {
                throw new Error('executeBatch expects an array of parameter rows');
            }
            if (rows.length > 0) {
                const bound = rows.map((r) => this.db._bindParams(query, r, undefined));
                const sql = bound[0].sql;
                const values = bound.map((b) => b.values);
                if (bound.some((b) => b.dates)) await this.db._formatDates(sql, values);
                try {
                    await this._open.tx.execBatch(sql, values);
                } catch (err) {
                    throw normalizeWasmError(err, sql);
                }
                this._wrote = true;
            }
            publishQueryEnd(diagStart, query, rows, this.db.options, this, rows.length, false, true);
            return {
                recordCount: rows.length,
                updateCounts: rows.map(() => 1),
                errors: [],
                errorRecordNumbers: [],
                success: true,
            };
        } catch (err) {
            const e = toError(err);
            publishQueryError(diagStart, query, rows, this.db.options, this, e, true);
            throw e;
        }
    }

    sequentially(query: string, params?: any, on?: any, callback?: any, options: QueryOptions | boolean = {}): WasmDatabase {
        if (typeof params === 'function') {
            options = callback;
            callback = on;
            on = params;
            params = undefined;
        }
        const asObject = typeof options === 'boolean' ? !options : (options as any)?.asObject !== false;
        const queryOpts = typeof options === 'object' ? options : undefined;
        (async () => {
            const rows = await this._runQuery(query, params, asObject, queryOpts);
            const list = Array.isArray(rows) ? rows : rows === undefined ? [] : [rows];
            for (let idx = 0; idx < list.length; idx++) {
                if (on.length >= 4) {
                    await new Promise<void>((resolve, reject) => {
                        on(list[idx], idx, [], (err?: any) => (err ? reject(err) : resolve()));
                    });
                } else {
                    on(list[idx], idx);
                }
            }
        })().then(
            () => callback && callback(),
            (err) => callback && callback(toError(err))
        );
        return this.db;
    }

    private _end(kind: 'commit' | 'rollback' | 'commitRetaining' | 'rollbackRetaining', callback?: SimpleCallback): void {
        const diagStart = hasTransactionSubscribers() ? nowMs() : 0;
        const commit = kind === 'commit' || kind === 'commitRetaining';
        const retaining = kind === 'commitRetaining' || kind === 'rollbackRetaining';
        (async () => {
            this._assertOpen();
            this._finished = true;
            try {
                await this._open.finish(commit);
                if (commit && this._wrote) {
                    this._wrote = false;
                    await this.db._afterCommit();
                }
                if (retaining) {
                    // the write lock stays with the transaction
                    this._open = await openWasmTransaction(this.db._fb(), this._wasmTxOpts);
                    this._finished = false;
                }
            } finally {
                if (this._finished && this._release) {
                    this._release();
                    this._release = undefined;
                }
            }
        })().then(
            () => {
                publishTransaction(kind, diagStart, this.db.options, this);
                if (callback) callback();
            },
            (err) => {
                const e = normalizeWasmError(err);
                publishTransaction(kind, diagStart, this.db.options, this, undefined, e);
                if (callback) callback(e);
            }
        );
    }

    commit(callback?: SimpleCallback): void {
        this._end('commit', callback);
    }

    commitRetaining(callback?: SimpleCallback): void {
        this._end('commitRetaining', callback);
    }

    rollback(callback?: SimpleCallback): void {
        this._end('rollback', callback);
    }

    rollbackRetaining(callback?: SimpleCallback): void {
        this._end('rollbackRetaining', callback);
    }

    queryAsync<T = any>(query: string, params?: QueryParams, options?: QueryOptions): Promise<T[]> {
        return fromCallback((cb) => this.query(query, params, cb, options));
    }

    executeAsync<T = any>(query: string, params?: QueryParams, options?: QueryOptions): Promise<T[]> {
        return fromCallback((cb) => this.execute(query, params, cb, options));
    }

    sequentiallyAsync(query: string, params?: any, on?: any, options?: QueryOptions | boolean): Promise<void> {
        if (typeof params === 'function') {
            options = on;
            on = params;
            params = undefined;
        }
        return fromCallback((cb) => this.sequentially(query, params, on, cb, options));
    }

    commitAsync(): Promise<void> {
        return fromCallback((cb) => this.commit(cb));
    }

    commitRetainingAsync(): Promise<void> {
        return fromCallback((cb) => this.commitRetaining(cb));
    }

    rollbackAsync(): Promise<void> {
        return fromCallback((cb) => this.rollback(cb));
    }

    rollbackRetainingAsync(): Promise<void> {
        return fromCallback((cb) => this.rollbackRetaining(cb));
    }

    async savepoint<T>(work: (transaction: this) => Promise<T> | T): Promise<T> {
        if (typeof work !== 'function') {
            throw new Error('savepoint(work) expects a function');
        }
        const name = 'NF_SP_' + ++this._savepointDepth;
        try {
            await this.queryAsync('SAVEPOINT ' + name);
            let result: T;
            try {
                result = await work(this);
            } catch (err: any) {
                try {
                    await this.queryAsync('ROLLBACK TO SAVEPOINT ' + name);
                    // ROLLBACK TO keeps the savepoint; release it, or it stays
                    // active for the rest of the transaction (Firebird 6 then
                    // refuses all DDL in it)
                    await this.queryAsync('RELEASE SAVEPOINT ' + name);
                } catch (rollbackErr: any) {
                    if (err && typeof err === 'object') {
                        err.savepointRollbackError = rollbackErr;
                    }
                }
                throw err;
            }
            await this.queryAsync('RELEASE SAVEPOINT ' + name);
            return result;
        } finally {
            this._savepointDepth--;
        }
    }

    withSavepoint<T>(work: (transaction: this) => Promise<T> | T): Promise<T> {
        return this.savepoint(work);
    }
}

/* ------------------------------------------------------------------ */
/*  Database                                                           */
/* ------------------------------------------------------------------ */

export class WasmDatabase extends Events.EventEmitter {
    options: any;
    connection: {
        _isClosed: boolean;
        _isDetach: boolean;
        _pooled: boolean;
        _pending: any[];
        _socket: { destroyed: boolean };
        options: any;
        accept: { protocolVersion: number };
        db?: WasmDatabase;
    };
    private _entry: EngineEntry;
    private _sql?: SqlTag;

    constructor(entry: EngineEntry, options: any) {
        super();
        this._entry = entry;
        this.options = options || {};
        const self = this;
        this.connection = {
            _isClosed: false,
            _isDetach: false,
            _pooled: Boolean(options && options.isPool),
            _pending: [],
            _socket: {
                get destroyed() {
                    return self.connection._isClosed || self._entry.closed;
                },
            },
            options: this.options,
            accept: { protocolVersion: Const.PROTOCOL_VERSION20 },
            db: this,
        };
    }

    /** The underlying `firebird-wasm` `FirebirdBrowser` engine instance. */
    get wasmDatabase(): any {
        return this._entry.fb;
    }

    /** Absolute path of the backing `.fdb` file, or `undefined` for `memory://`. */
    get file(): string | undefined {
        return this._entry.file;
    }

    get sql(): SqlTag {
        return (
            this._sql ||
            (this._sql = makeSqlTag((text, params, options) =>
                this.queryAsync(text, params, { ...options, namedPlaceholders: false })
            ))
        );
    }

    escape(value: any): string {
        return escape(value, Const.PROTOCOL_VERSION20);
    }

    _fb(): any {
        if (this.connection._isClosed || this._entry.closed) {
            throw new Error('Connection is closed.');
        }
        return this._entry.fb;
    }

    _lockTimeout(txOptions?: TransactionOptions | Isolation): number {
        if (isNoWait(txOptions)) return 0;
        const t = this.options && this.options.wasmLockTimeout;
        return typeof t === 'number' && t >= 0 ? t : DEFAULT_LOCK_TIMEOUT;
    }

    _zoneRegions(): boolean {
        return this._entry.zoneRegions;
    }

    /** Point the shared engine session at this connection's search path. */
    async _applySearchPath(): Promise<void> {
        const wanted = buildSchemaSearchPath(this.options);
        const entry = this._entry;
        if (wanted === entry.searchPath) return;
        try {
            await entry.fb.query('SET SEARCH_PATH TO ' + (wanted || 'PUBLIC'));
        } catch (err) {
            throw normalizeWasmError(err);
        }
        entry.searchPath = wanted;
        // parameter types were described under the old path
        entry.paramTypes.clear();
    }

    _paramTypes(): Map<string, number[]> {
        return this._entry.paramTypes;
    }

    async _afterCommit(): Promise<void> {
        if (this._entry.persistMode === 'commit') {
            await persistEngine(this._entry);
        }
    }

    /** Resolve named placeholders; `dates` lists the positions holding a Date. */
    _bindParams(query: string, params: any, options?: QueryOptions): { sql: string; values: any[]; dates: boolean } {
        const useNamed =
            options && options.namedPlaceholders !== undefined
                ? Boolean(options.namedPlaceholders)
                : Boolean(this.options && this.options.namedPlaceholders);

        let sql = query;
        let values: any[];
        if (useNamed && params && typeof params === 'object' && !Array.isArray(params)) {
            const parsed = parseNamedPlaceholders(query);
            if (parsed.names) {
                sql = parsed.sql;
                values = parsed.names.map((n) => params[n]);
            } else {
                values = [];
            }
        } else if (params === undefined || params === null) {
            values = [];
        } else {
            values = Array.isArray(params) ? params.slice() : [params];
        }

        let dates = false;
        for (let i = 0; i < values.length; i++) {
            const v = values[i];
            if (v === undefined) values[i] = null;
            else if (v instanceof Date || temporalKind(v)) dates = true;
        }
        return { sql, values, dates };
    }

    /**
     * Format Date and Temporal parameters as Firebird literals. A DATE or TIME parameter
     * rejects a full timestamp string, so the statement is described (once
     * per SQL text, cached) to learn each parameter's type.
     */
    async _formatDates(sql: string, rows: any[][]): Promise<void> {
        const types = await this._describeParams(sql);
        for (const values of rows) {
            for (let i = 0; i < values.length; i++) {
                if (values[i] instanceof Date) values[i] = formatDateParam(values[i], types[i]);
                else {
                    const kind = temporalKind(values[i]);
                    if (kind) values[i] = temporalText(values[i], kind, temporalTarget(types[i]));
                }
            }
        }
    }

    /** Resolve named placeholders and convert values firebird-wasm cannot bind as-is. */
    async _prepareParams(query: string, params: any, options?: QueryOptions): Promise<{ sql: string; values: any[] }> {
        const bound = this._bindParams(query, params, options);
        if (bound.dates) await this._formatDates(bound.sql, [bound.values]);
        return bound;
    }

    private async _describeParams(sql: string): Promise<number[]> {
        const cache = this._entry.paramTypes;
        let types = cache.get(sql);
        if (!types) {
            try {
                const desc = await this._fb().describeQuery(sql);
                types = (desc.params || []).map((p: any) => p.type);
            } catch {
                types = [];
            }
            if (cache.size >= 256) cache.delete(cache.keys().next().value!);
            cache.set(sql, types!);
        }
        return types!;
    }

    transaction(options?: TransactionOptions | Isolation | TransactionCallback, callback?: TransactionCallback): this {
        return this.startTransaction(options, callback);
    }

    startTransaction(options?: TransactionOptions | Isolation | TransactionCallback, callback?: TransactionCallback): this {
        if (typeof options === 'function') {
            callback = options;
            options = undefined;
        }
        const wireOnly = wireOnlyTransactionOptions(options);
        if (wireOnly.length) {
            const err = new Error(wireOnly.join(', ') + ' not supported by the WASM backend; use the wire backend');
            process.nextTick(() => { if (callback) (callback as any)(err); });
            return this;
        }
        const wasmTxOpts = mapTransactionOptions(options);
        const diagStart = hasTransactionSubscribers() ? nowMs() : 0;
        (async () => {
            const fb = this._fb();
            const release = wasmTxOpts.readOnly
                ? undefined
                : await acquireWriteLock(this._entry, this._lockTimeout(options));
            try {
                return { open: await openWasmTransaction(fb, wasmTxOpts), release };
            } catch (err) {
                if (release) release();
                throw err;
            }
        })().then(
            ({ open, release }) => {
                const tx = new WasmTransaction(this, open, wasmTxOpts, release);
                publishTransaction('start', diagStart, this.options, tx, options);
                this.emit('transaction', options);
                if (callback) (callback as any)(undefined, tx);
            },
            (err) => {
                const e = normalizeWasmError(err);
                publishTransaction('start', diagStart, this.options, undefined, options, e);
                if (callback) (callback as any)(e);
            }
        );
        return this;
    }

    private async _autocommit(query: string, params: any, asObject: boolean, options?: QueryOptions): Promise<any> {
        const diagStart = hasQuerySubscribers()
            ? publishQueryStart(query, params, this.options, this, false)
            : 0;
        try {
            const fb = this._fb();
            const release = mayWrite(query)
                ? await acquireWriteLock(this._entry, this._lockTimeout())
                : undefined;
            let res;
            try {
                res = await runStatement(fb, this, query, params, asObject, options);
            } finally {
                if (release) release();
            }
            if (res.wrote) await this._afterCommit();
            publishQueryEnd(diagStart, query, params, this.options, this, res.rows, res.isSelect, false);
            return res.value;
        } catch (err) {
            const e = toError(err);
            publishQueryError(diagStart, query, params, this.options, this, e, false);
            throw e;
        }
    }

    query(query: string, params?: QueryParams | Callback, callback?: any, options?: QueryOptions): this {
        if (typeof params === 'function') {
            options = callback;
            callback = params;
            params = undefined;
        }
        this._autocommit(query, params, true, options).then(
            (res) => callback && callback(undefined, res),
            (err) => callback && callback(toError(err))
        );
        return this;
    }

    execute(query: string, params?: QueryParams | Callback, callback?: any, options?: QueryOptions): this {
        if (typeof params === 'function') {
            options = callback;
            callback = params;
            params = undefined;
        }
        this._autocommit(query, params, false, options).then(
            (res) => callback && callback(undefined, res),
            (err) => callback && callback(toError(err))
        );
        return this;
    }

    executeBatch(query: string, rows: QueryParams[], callback?: any, options?: BatchOptions): this {
        this.withTransaction((tx: WasmTransaction) => tx.executeBatchAsync(query, rows, options)).then(
            (res) => callback && callback(undefined, res),
            (err) => callback && callback(toError(err))
        );
        return this;
    }

    sequentially(query: string, params?: any, on?: any, callback?: any, options: QueryOptions | boolean = {}): this {
        if (typeof params === 'function') {
            options = callback;
            callback = on;
            on = params;
            params = undefined;
        }
        this.withTransaction(
            (tx: WasmTransaction) =>
                new Promise<void>((resolve, reject) =>
                    tx.sequentially(query, params, on, (err?: any) => (err ? reject(err) : resolve()), options)
                )
        ).then(
            () => callback && callback(),
            (err) => callback && callback(toError(err))
        );
        return this;
    }

    ping(timeout?: number | SimpleCallback, callback?: SimpleCallback): this {
        if (typeof timeout === 'function') {
            callback = timeout;
        }
        (async () => {
            await this._fb().query('SELECT 1 FROM RDB$DATABASE');
        })().then(
            () => callback && callback(),
            (err) => callback && callback(toError(err))
        );
        return this;
    }

    cancel(kind?: number | SimpleCallback, callback?: SimpleCallback): this {
        if (typeof kind === 'function') {
            callback = kind;
        }
        (async () => {
            await this._fb().cancelOperation();
        })().then(
            () => callback && callback(),
            (err) => callback && callback(toError(err))
        );
        return this;
    }

    /**
     * Write the in-memory database image to its `.fdb` file now. A no-op for
     * `memory://` databases. Needed only with `wasmPersist: 'manual'` or to
     * checkpoint a `'detach'` database.
     */
    persist(callback?: SimpleCallback): this {
        (async () => {
            this._fb();
            await persistEngine(this._entry);
        })().then(
            () => callback && callback(),
            (err) => callback && callback(toError(err))
        );
        return this;
    }

    detach(callback?: SimpleCallback, _force?: boolean): this {
        if (this.connection._pooled) {
            this.emit('detach', false);
            if (callback) callback();
            return this;
        }
        if (this.connection._isClosed) {
            if (callback) callback();
            return this;
        }
        this.connection._isDetach = true;
        this.connection._isClosed = true;
        releaseEngine(this._entry, false).then(
            () => {
                this.emit('detach', false);
                if (callback) callback();
            },
            (err) => {
                this.emit('detach', false);
                if (callback) callback(toError(err));
            }
        );
        return this;
    }

    drop(callback?: SimpleCallback): this {
        this.connection._isDetach = true;
        this.connection._isClosed = true;
        releaseEngine(this._entry, true).then(
            () => callback && callback(),
            (err) => callback && callback(toError(err))
        );
        return this;
    }

    queryAsync<T = any>(query: string, params?: QueryParams, options?: QueryOptions): Promise<T[]> {
        return fromCallback((cb) => this.query(query, params, cb, options));
    }

    executeAsync<T = any>(query: string, params?: QueryParams, options?: QueryOptions): Promise<T[]> {
        return fromCallback((cb) => this.execute(query, params, cb, options));
    }

    executeBatchAsync(query: string, rows: QueryParams[], options?: BatchOptions): Promise<BatchResult> {
        return fromCallback((cb) => this.executeBatch(query, rows, cb, options));
    }

    sequentiallyAsync(query: string, params?: any, on?: any, options?: QueryOptions | boolean): Promise<void> {
        if (typeof params === 'function') {
            options = on;
            on = params;
            params = undefined;
        }
        return fromCallback((cb) => this.sequentially(query, params, on, cb, options));
    }

    transactionAsync(options?: TransactionOptions | Isolation): Promise<any> {
        return fromCallback((cb) => this.startTransaction(options, cb as any));
    }

    startTransactionAsync(options?: TransactionOptions | Isolation): Promise<any> {
        return this.transactionAsync(options);
    }

    pingAsync(timeout?: number): Promise<void> {
        return fromCallback((cb) => this.ping(timeout, cb));
    }

    /**
     * Reset the session with ALTER SESSION RESET (Firebird 4+). The callback's
     * second argument is false when the server has no session reset.
     */
    resetSession(callback?: Callback<boolean>): this {
        resetSessionByQuery(this as any, callback);
        return this;
    }

    resetSessionAsync(): Promise<boolean> {
        return fromCallback((cb) => this.resetSession(cb));
    }

    cancelAsync(kind?: number): Promise<void> {
        return fromCallback((cb) => this.cancel(kind, cb));
    }

    persistAsync(): Promise<void> {
        return fromCallback((cb) => this.persist(cb));
    }

    detachAsync(force?: boolean): Promise<void> {
        return fromCallback((cb) => this.detach(cb, force));
    }

    dropAsync(): Promise<void> {
        return fromCallback((cb) => this.drop(cb));
    }

    async withTransaction<T>(work: (transaction: any) => Promise<T> | T, options?: TransactionOptions | Isolation): Promise<T> {
        const transaction = await this.transactionAsync(options);
        try {
            const result = await work(transaction);
            await transaction.commitAsync();
            return result;
        } catch (err) {
            try {
                await transaction.rollbackAsync();
            } catch {
                // surface the original error
            }
            throw err;
        }
    }
}

/* ------------------------------------------------------------------ */
/*  Entry points                                                       */
/* ------------------------------------------------------------------ */

function wasmOptions(options: Options | string): any {
    if (typeof options === 'string' && options.startsWith(WASM_MEMORY_PREFIX)) {
        return { database: options, wasm: true };
    }
    return normalizeOptions(options);
}

function open(options: Options | string, mode: OpenMode, callback: DatabaseCallback): void {
    if (hasCredentialFunctions(options)) {
        resolveCredentials(options, (err, resolved) => (err ? callback(err, undefined as any) : open(resolved!, mode, callback)));
        return;
    }
    let opts: any;
    try {
        opts = wasmOptions(options);
    } catch (err) {
        callback(toError(err), undefined as any);
        return;
    }
    openEngine(opts, mode).then(
        (entry) => {
            const db = new WasmDatabase(entry, opts);
            callback(null as any, db as unknown as Database);
            db.emit('attach', db);
        },
        (err) => callback(normalizeWasmError(err), undefined as any)
    );
}

/**
 * Attach to an embedded WASM database. A `memory://` database is created on
 * first attach; a file path must already exist.
 */
export function attachWasm(options: Options | string, callback: DatabaseCallback): void {
    open(options, 'attach', callback);
}

/** Create a new embedded WASM database (fails if the `.fdb` file exists). */
export function createWasm(options: Options | string, callback: DatabaseCallback): void {
    open(options, 'create', callback);
}

export function attachOrCreateWasm(options: Options | string, callback: DatabaseCallback): void {
    open(options, 'attachOrCreate', callback);
}

/** Delete an embedded WASM database (its `.fdb` file, or a `memory://` image). */
export function dropWasm(options: Options | string, callback: SimpleCallback): void {
    attachWasm(options, (err, db) => {
        if (err || !db) {
            callback(err);
            return;
        }
        db.drop(callback);
    });
}

export function poolWasm(max: number, options: Options | string): ConnectionPool {
    const normalized = Object.assign({}, wasmOptions(options), { isPool: true, wasm: true });
    return new Pool(attachWasm as any, max, normalized);
}

export const wasm = {
    isAvailable: hasWasmDriver,
    loadDriver: loadWasmDriver,
    attach: attachWasm,
    create: createWasm,
    attachOrCreate: attachOrCreateWasm,
    drop: dropWasm,
    pool: poolWasm,
    attachAsync: (options: Options | string): Promise<Database> =>
        fromCallback((cb) => attachWasm(options, cb as any)),
    createAsync: (options: Options | string): Promise<Database> =>
        fromCallback((cb) => createWasm(options, cb as any)),
    attachOrCreateAsync: (options: Options | string): Promise<Database> =>
        fromCallback((cb) => attachOrCreateWasm(options, cb as any)),
    dropAsync: (options: Options | string): Promise<void> =>
        fromCallback((cb) => dropWasm(options, cb)),
};
