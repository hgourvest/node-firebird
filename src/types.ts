// Public API type definitions for node-firebird.
//
// These types were previously maintained by hand in lib/index.d.ts
// (originally contributed by Marco Warm <https://github.com/MarcusCalidus>).
// They now live in the TypeScript source tree and are compiled into the
// published declaration files.

import type { Readable, Writable } from 'stream';
import type { EventEmitter } from 'events';
import type { SqlTag } from './sql-template';
import type { CredentialSource } from './credentials';

export type { SqlTag, SqlQuery, SqlIdentifier, CompiledQuery } from './sql-template';

export type DatabaseCallback = (err: any, db: Database) => void;
export type TransactionCallback = (err: any, transaction: Transaction) => void;
export type QueryCallback = (err: any, result: any[]) => void;
export type SimpleCallback = (err: any) => void;
export type SequentialCallback = (row: any, index: number, next?: (err?: any) => void) => void | Promise<void>;

export interface FbEventState {
    state: 'IDLE' | 'SUBSCRIBED' | 'CLOSED';
    hasActiveSubscription: boolean;
    registeredEvents: Record<string, number>;
    eventId: number;
    isEventConnectionOpen: boolean;
    isDatabaseConnectionClosed: boolean;
}

export interface FbEventManager extends EventEmitter {
    readonly eventid: number;
    readonly events: Record<string, number>;
    registerEvent(events: string[], callback: SimpleCallback): void;
    unregisterEvent(events: string[], callback: SimpleCallback): void;
    close(callback?: SimpleCallback): void;
    getState(): FbEventState;
    on(event: 'baseline', listener: (counts: Readonly<Record<string, number>>) => void): this;
    on(event: 'post_event', listener: (name: string, count: number) => void): this;
    on(event: 'error', listener: (error: Error) => void): this;
    once(event: 'baseline', listener: (counts: Readonly<Record<string, number>>) => void): this;
    once(event: 'post_event', listener: (name: string, count: number) => void): this;
    once(event: 'error', listener: (error: Error) => void): this;
}

export type FbEventManagerCallback = (err: any, manager?: FbEventManager) => void;

/**
 * Describes a single column in a prepared statement's result set or
 * parameter list.  The properties here are populated by the
 * `isc_info_sql_*` response items returned by the Firebird server during
 * op_prepare_statement.
 *
 * On Firebird 6.0+ (Protocol 20) `relationSchema` is additionally
 * populated when the column comes from a table that lives in a
 * named schema.
 */
export interface ColumnMetadata {
    /** Internal Firebird SQL type code (before nullability bit is masked). */
    type: number;
    /** SQL sub-type (e.g. BLOB sub-type 1 = TEXT). */
    subType: number;
    /** Numeric scale for fixed-point types (negative, e.g. NUMERIC(9,2) → -2). */
    scale: number;
    /** Maximum byte length for character / binary columns. */
    length: number;
    /** Whether the column accepts NULL values. */
    nullable: boolean;
    /** Column / parameter name as declared in the DDL. */
    field?: string;
    /** Source relation (table / view) name. */
    relation?: string;
    /**
     * **Firebird 6.0+ (Protocol 20+)**
     * Schema that owns the source relation.  `undefined` or empty string
     * for legacy (pre-6.0) servers or columns not drawn from a named
     * schema (e.g. computed expressions).
     */
    relationSchema?: string;
    /** Column alias as it appears in the SELECT list. */
    alias?: string;
    /** Alias of the source relation / sub-query. */
    relationAlias?: string;
    /** Owner (user) of the source relation. */
    owner?: string;
    /**
     * **Firebird 6.0+ (Protocol 20+)**
     *
     * Character Set ID extracted from packed subType for string/character types.
     */
    charSetId?: number;
    /**
     * **Firebird 6.0+ (Protocol 20+)**
     *
     * Collation ID extracted from packed subType for string/character types.
     */
    collationId?: number;
}

export type Isolation = number[];

/** Result conversion policy for INT64/INT128-backed fixed-point values. */
export type NumericMode = 'lossy' | 'safe' | 'string';

/** Temporal SQL types selectable in the `dateStrings` option. */
export type DateStringType = 'DATE' | 'TIME' | 'TIMESTAMP';

/** Options of `db.dropSchema()` (Firebird 6). */
export type DropSchemaOptions = {
    /** Also drop the objects the schema contains (`DROP SCHEMA … CASCADE`). */
    cascade?: boolean;
    /** Succeed when the schema does not exist (`DROP SCHEMA IF EXISTS`). */
    ifExists?: boolean;
};

/** A table locked when the transaction starts (SQL `RESERVING`). */
export type TableReservation = {
    /** Table name as stored in the metadata: upper case unless created quoted. */
    table: string;
    /** Firebird 6+: the table's schema. Without it the server resolves the name through the search path. */
    schema?: string;
    /** `'read'` (default) or `'write'`. */
    mode?: 'read' | 'write';
    /** `'shared'` (default), `'protected'` or `'exclusive'`. */
    lock?: 'shared' | 'protected' | 'exclusive';
};

export type TransactionOptions = {
    autoCommit?: boolean;
    autoUndo?: boolean;
    isolation?: Isolation;
    ignoreLimbo?: boolean;
    readOnly?: boolean;
    wait?: boolean;
    waitTimeout?: number;
    /**
     * Firebird 4+: start a SNAPSHOT transaction that sees the database as of
     * this snapshot number, e.g. one read with
     * `RDB$GET_CONTEXT('SYSTEM', 'SNAPSHOT_NUMBER')` in another transaction.
     * Implies `ISOLATION_REPEATABLE_READ` when `isolation` is not given.
     * Wire backend only.
     */
    snapshotNumber?: number | bigint | string;
    /** Firebird 5+: release temporary BLOB ids as soon as they are used. Wire backend only. */
    autoReleaseTempBlobId?: boolean;
    /** Tables to lock when the transaction starts (SQL `RESERVING`). Wire backend only. */
    reserving?: TableReservation[];
};

/** Result of an executeBatch call (Firebird 4 batch API, protocol 16+). */
export interface BatchResult {
    /** Total number of records processed by the server. */
    recordCount: number;
    /** Per-record update counts (in record order). */
    updateCounts: number[];
    /** Per-record failures with full status vectors (capped by `detailedErrors`). */
    errors: Array<{ recordNumber: number; error: Error }>;
    /** Record numbers of ALL failed records (detailed + status-less). */
    errorRecordNumbers: number[];
    /** True when every record executed without error. */
    success: boolean;
}

export type BatchOptions = {
    /** Continue past per-record errors and report them all (default true). */
    multiError?: boolean;
    /** Server-side batch buffer limit in bytes (BATCH_TAG_BUFFER_BYTES_SIZE). */
    bufferSize?: number;
    /** Max number of detailed per-record status vectors returned (server default 64). */
    detailedErrors?: number;
    /** Rows per op_batch_msg packet (default 500). */
    chunkSize?: number;
};

/**
 * Positional query parameters (array), or — when named placeholders are
 * enabled via the `namedPlaceholders` connection/query option — values by
 * placeholder name.
 */
export type QueryParams = any[] | Record<string, any>;

export type QueryOptions = {
    timeout?: number;
    scrollable?: boolean;
    /**
     * Per-query override of the `fetchSize` connection option: rows
     * requested per fetch round-trip (default 200, maximum 65535).
     */
    fetchSize?: number;
    /**
     * Per-query override of the `namedPlaceholders` connection option
     * (e.g. disable it for one EXECUTE BLOCK statement whose body uses
     * `:variable` PSQL references).
     */
    namedPlaceholders?: boolean;
    /**
     * Abort the query when the signal fires (Firebird 2.5+ / protocol 12+).
     * If the signal is already aborted the query is not sent at all and the
     * callback/promise fails with an `AbortError`. If it fires mid-flight an
     * out-of-band op_cancel is sent and the query fails with
     * `err.gdscode === GDSCode.CANCELLED`. Cancellation is per-attachment:
     * it cancels whatever is currently executing on the connection.
     */
    signal?: AbortSignal;
    /**
     * Per-query override of the `nestTables` connection option (mysql2
     * semantics). `true` nests each object row by source table:
     * `row[table][column]` — the table key is the query's relation alias
     * when one is used (`FROM emp e` → `row.E`), the table name otherwise,
     * and `''` for expression columns. A string separator flattens keys
     * instead: `nestTables: '_'` → `row.EMP_NAME`; expression columns get
     * the bare separator prefix (`row._ANSWER`, as in mysql2). Keys honour
     * `lowercase_keys`. Object rows only — `db.execute` array rows are
     * unaffected.
     */
    nestTables?: boolean | string;
    /**
     * Per-query override of the `transformKeys` connection option: rewrite
     * object-row keys — `'camel'` turns `FIRST_NAME` into `firstName`, or
     * pass a custom `(key) => key` mapper. Applied after `lowercase_keys`
     * and to both parts of `nestTables` keys. Column metadata (`fields`,
     * typeCast) keeps the raw server aliases.
     */
    transformKeys?: 'camel' | ((key: string) => string);
    /**
     * Per-query override of the `dateStrings` connection option (mysql2
     * semantics): `true` returns `DATE` (`'YYYY-MM-DD'`), `TIME`
     * (`'HH:MM:SS.ffff'`) and `TIMESTAMP` without time zone
     * (`'YYYY-MM-DD HH:MM:SS.ffff'`) as exact stored strings with all four
     * fractional digits instead of JavaScript `Date` objects — preserving
     * wall times that fall inside a local daylight-saving gap (#454). Pass
     * an array such as `['TIMESTAMP']` or `['DATE', 'TIMESTAMP']` to enable
     * string decoding for selected types only, or `false` to override a
     * connection-level `dateStrings: true`.
     */
    dateStrings?: boolean | DateStringType[];
    /**
     * Per-query override of the `temporal` connection option: `true` returns
     * temporal columns as Temporal objects, `false` as `Date`s.
     */
    temporal?: boolean;
    /**
     * Deliver a full result object `{ rows, fields, affectedRows,
     * recordCounts, warnings }` instead of the bare rows (callback and
     * promise APIs). For DML, `affectedRows` is what the server actually
     * changed (`isc_info_sql_records`, one extra lightweight info request
     * per statement — hence opt-in) and `recordCounts` breaks it down per
     * verb; for SELECT it is the number of rows returned (pg's `rowCount`
     * convention) with no extra round-trip. `warnings` carries any
     * `isc_arg_warning` entries from the execute response. Honoured by
     * query/execute and their *Async wrappers only — ignored by the
     * streaming APIs (sequentially/queryStream, where rows bypass the
     * result) and executeBatch (which has its own completion shape).
     */
    withMeta?: boolean;
}

/** Column metadata delivered in withMeta results (`fields`) — the same
 *  vocabulary the typeCast hook receives, plus nullable and the relation
 *  alias/schema. */
export interface FieldMetadata {
    type: number;
    typeName: string;
    subType?: number;
    scale?: number;
    length?: number;
    nullable?: boolean;
    field?: string;
    relation?: string;
    relationAlias?: string;
    relationSchema?: string;
    alias?: string;
}

/** Per-verb server row counts of an executed DML statement. */
export interface RecordCounts {
    selectCount: number;
    insertCount: number;
    updateCount: number;
    deleteCount: number;
}

/** An isc_arg_warning entry from a server response ('warning' driver event
 *  and withMeta `warnings`). */
export interface ServerWarning {
    gdscode: number;
    params?: (string | number)[];
    message: string;
}

/** Full result shape delivered when `withMeta: true` is set. */
export interface QueryResult<T = any> {
    /** Rows array (SELECT), single row object (RETURNING / procedures), or undefined (plain DML). */
    rows: T[] | T | undefined;
    fields: FieldMetadata[];
    /** DML: rows the server changed; SELECT: rows returned. */
    affectedRows: number;
    /** Set for DML statements only. */
    recordCounts?: RecordCounts;
    warnings: ServerWarning[];
}

/** Options for batchStream: the executeBatch options plus stream tuning. */
export type BatchStreamOptions = BatchOptions & {
    /** Rows buffered per executeBatch flush (default 1000). */
    flushRows?: number;
    /** Writable highWaterMark in rows (default: flushRows). */
    highWaterMark?: number;
};

/** The Writable returned by batchStream, with totals valid after 'finish'. */
export interface BatchStream extends Writable {
    /** Records the server processed so far. */
    recordCount: number;
    /** Sum of per-record update counts so far. */
    affectedRows: number;
}

export type QueryStreamOptions = QueryOptions & {
    /**
     * Rows buffered internally before fetching pauses (object-mode
     * Readable highWaterMark, default 16).
     */
    highWaterMark?: number;
    /** Emit array rows instead of objects (like db.execute). */
    asObject?: boolean;
}

export interface Database {
    /**
     * Tagged-template query API (Postgres.js-style): interpolated values
     * become positional parameters, `sql('NAME')` quotes an identifier,
     * embedded `sql` fragments compose, arrays expand to `?, ?, ?` lists.
     * The returned query is a lazy thenable — it executes once, on await.
     */
    sql: SqlTag;
    detach(callback?: SimpleCallback): Database;
    transaction(options: TransactionOptions|Isolation|TransactionCallback, callback?: TransactionCallback): Database;
    newStatement(query: string, callback: (err: Error | null, statement: Statement) => void): Database;
    query<T = any>(query: string, params: QueryParams, callback: (err: any, result: T[], meta?: any[], isSelect?: boolean) => void, options?: QueryOptions): Database;
    execute<T = any>(query: string, params: QueryParams, callback: (err: any, result: T[], meta?: any[], isSelect?: boolean) => void, options?: QueryOptions): Database;
    /** Bulk-execute in its own transaction, all-or-nothing (Firebird 4.0+). */
    executeBatch(query: string, rows: QueryParams[], callback?: (err: any, result: BatchResult) => void, options?: BatchOptions): Database;
    sequentially(query: string, params: QueryParams, rowCallback: SequentialCallback, callback: SimpleCallback, options?: QueryOptions | boolean): Database;
    /**
     * Run `query` and return an object-mode Readable emitting one row per
     * chunk, with backpressure (fetching pauses while the buffer is full).
     * Runs in its own transaction. Destroying the stream early aborts the
     * fetch and releases the statement.
     */
    queryStream(query: string, params?: QueryParams, options?: QueryStreamOptions): Readable;
    /**
     * Bulk-insert Writable (COPY FROM analogue, Firebird 4.0+): write
     * parameter-array rows; they are flushed in chunks through the batch
     * API. Runs its own transaction — committed on finish, rolled back on
     * error/destroy. BLOB columns accept Buffers/strings.
     */
    batchStream(query: string, options?: BatchStreamOptions): BatchStream;
    drop(callback: SimpleCallback): void;
    escape(value: any): string;
    attachEvent(callback: FbEventManagerCallback): this;
    createTablespace(name: string, filePath: string, callback?: QueryCallback): Database;
    alterTablespace(name: string, filePath: string, callback?: QueryCallback): Database;
    dropTablespace(name: string, callback?: QueryCallback): Database;
    createSchema(schemaName: string, tablespaceName?: string | QueryCallback, callback?: QueryCallback): Database;
    dropSchema(schemaName: string, options?: DropSchemaOptions | QueryCallback, callback?: QueryCallback): Database;

    // Promise / async-await API (see README § Promises / async–await).
    // Pass { withMeta: true } to resolve with the full QueryResult
    // (rows + fields + affectedRows + warnings) instead of bare rows.
    queryAsync<T = any>(query: string, params: QueryParams | undefined, options: QueryOptions & { withMeta: true }): Promise<QueryResult<T>>;
    queryAsync<T = any>(query: string, params?: QueryParams, options?: QueryOptions): Promise<T[]>;
    executeAsync<T = any>(query: string, params: QueryParams | undefined, options: QueryOptions & { withMeta: true }): Promise<QueryResult<T>>;
    executeAsync<T = any>(query: string, params?: QueryParams, options?: QueryOptions): Promise<T[]>;
    executeBatchAsync(query: string, rows: QueryParams[], options?: BatchOptions): Promise<BatchResult>;
    sequentiallyAsync(query: string, params: QueryParams | undefined, rowCallback: SequentialCallback, options?: QueryOptions | boolean): Promise<void>;
    sequentiallyAsync(query: string, rowCallback: SequentialCallback, options?: QueryOptions | boolean): Promise<void>;
    transactionAsync(options?: TransactionOptions | Isolation): Promise<Transaction>;
    startTransactionAsync(options?: TransactionOptions | Isolation): Promise<Transaction>;
    newStatementAsync(query: string): Promise<Statement>;
    detachAsync(force?: boolean): Promise<void>;
    dropAsync(): Promise<void>;
    attachEventAsync(): Promise<FbEventManager>;
    /** Starts a transaction, commits when `work` resolves, rolls back when it rejects. */
    withTransaction<T>(work: (transaction: Transaction) => Promise<T> | T, options?: TransactionOptions | Isolation): Promise<T>;
    /**
     * Cancel the operation currently executing on this connection
     * (Firebird 2.5+ / protocol 12+). The cancelled operation fails through
     * its own callback/promise with `err.gdscode === GDSCode.CANCELLED`.
     */
    cancel(callback?: SimpleCallback): Database;
    cancel(kind: number, callback?: SimpleCallback): Database;
    cancelAsync(kind?: number): Promise<void>;
    /**
     * Send a lightweight wire round-trip probe (`op_ping` on Firebird 3.0+ /
     * protocol 13+, `op_info_database` on older servers) to verify that the
     * connection is still alive and responsive. Optional `timeout` (ms)
     * bounds how long to wait for the server response before failing the
     * connection with an `ETIMEDOUT` error.
     */
    ping(callback?: SimpleCallback): Database;
    ping(timeout: number, callback?: SimpleCallback): Database;
    pingAsync(timeout?: number): Promise<void>;
    /**
     * Run `ALTER SESSION RESET` (Firebird 4+). The callback's second argument
     * is false when the server has no session reset and nothing was sent.
     */
    resetSession(callback?: (err: any, reset?: boolean) => void): Database;
    resetSessionAsync(): Promise<boolean>;
}

export interface Transaction {
    /** Tagged-template query API running inside this transaction (see Database.sql). */
    sql: SqlTag;
    /**
     * Run `work` inside a savepoint: released on resolve, rolled back TO
     * (undoing only work's changes) on reject — the transaction stays
     * usable either way. Nestable.
     */
    savepoint<T>(work: (transaction: Transaction) => Promise<T> | T): Promise<T>;
    newStatement(query: string, callback: (err: Error | null, statement: Statement) => void): void;
    query<T = any>(query: string, params: QueryParams, callback: (err: any, result: T[], meta?: any[], isSelect?: boolean) => void, options?: QueryOptions): void;
    execute<T = any>(query: string, params: QueryParams, callback: (err: any, result: T[], meta?: any[], isSelect?: boolean) => void, options?: QueryOptions): void;
    /** Bulk-execute within this transaction; per-record failures do not roll back (Firebird 4.0+). */
    executeBatch(query: string, rows: QueryParams[], callback?: (err: any, result: BatchResult) => void, options?: BatchOptions): void;
    sequentially(query: string, params: QueryParams, rowCallback: SequentialCallback, callback: SimpleCallback, options?: QueryOptions | boolean): Database;
    /**
     * Run `query` inside this transaction and return an object-mode
     * Readable emitting one row per chunk, with backpressure. The
     * transaction is NOT committed when the stream ends.
     */
    queryStream(query: string, params?: QueryParams, options?: QueryStreamOptions): Readable;
    /**
     * Bulk-insert Writable inside this transaction (see
     * Database.batchStream); commit/rollback stays with the caller.
     */
    batchStream(query: string, options?: BatchStreamOptions): BatchStream;
    commit(callback?: SimpleCallback): void;
    commitRetaining(callback?: SimpleCallback): void;
    rollback(callback?: SimpleCallback): void;
    rollbackRetaining(callback?: SimpleCallback): void;

    // Promise / async-await API
    queryAsync<T = any>(query: string, params: QueryParams | undefined, options: QueryOptions & { withMeta: true }): Promise<QueryResult<T>>;
    queryAsync<T = any>(query: string, params?: QueryParams, options?: QueryOptions): Promise<T[]>;
    executeAsync<T = any>(query: string, params: QueryParams | undefined, options: QueryOptions & { withMeta: true }): Promise<QueryResult<T>>;
    executeAsync<T = any>(query: string, params?: QueryParams, options?: QueryOptions): Promise<T[]>;
    executeBatchAsync(query: string, rows: QueryParams[], options?: BatchOptions): Promise<BatchResult>;
    sequentiallyAsync(query: string, params: QueryParams | undefined, rowCallback: SequentialCallback, options?: QueryOptions | boolean): Promise<void>;
    sequentiallyAsync(query: string, rowCallback: SequentialCallback, options?: QueryOptions | boolean): Promise<void>;
    newStatementAsync(query: string): Promise<Statement>;
    commitAsync(): Promise<void>;
    commitRetainingAsync(): Promise<void>;
    rollbackAsync(): Promise<void>;
    rollbackRetainingAsync(): Promise<void>;
}

export interface Statement {
    close(callback?: SimpleCallback): void;
    drop(callback?: SimpleCallback): void;
    release(callback?: SimpleCallback): void;
    execute(transaction: Transaction, params: QueryParams, callback: QueryCallback, options?: QueryOptions): void;
    fetch(transaction: Transaction, count: number, callback: QueryCallback): void;
    fetchScroll(transaction: Transaction, direction: 'NEXT' | 'PRIOR' | 'FIRST' | 'LAST' | 'ABSOLUTE' | 'RELATIVE' | number, offset: number, count: number, callback: QueryCallback): void;
    fetchAll(transaction: Transaction, callback: QueryCallback): void;

    /** Execute this prepared statement once per row (Firebird 4.0+ batch API). */
    executeBatch(transaction: Transaction, rows: QueryParams[], callback?: (err: any, result: BatchResult) => void, options?: BatchOptions): void;

    // Promise / async-await API
    executeAsync(transaction: Transaction, params?: QueryParams, options?: QueryOptions): Promise<any>;
    executeBatchAsync(transaction: Transaction, rows: QueryParams[], options?: BatchOptions): Promise<BatchResult>;
    fetchAsync(transaction: Transaction, count: number | 'all'): Promise<any>;
    fetchScrollAsync(transaction: Transaction, direction: 'NEXT' | 'PRIOR' | 'FIRST' | 'LAST' | 'ABSOLUTE' | 'RELATIVE' | number, offset?: number, count?: number): Promise<any>;
    fetchAllAsync(transaction: Transaction): Promise<any>;
    closeAsync(): Promise<void>;
    dropAsync(): Promise<void>;
    releaseAsync(): Promise<void>;
}

export type SupportedCharacterSet = |
    'NONE' |
    'CP943C' |
    'DOS737' |
    'DOS775' |
    'DOS858' |
    'DOS862' |
    'DOS864' |
    'DOS866' |
    'DOS869' |
    'GB18030' |
    'GBK' |
    'ISO8859_1' |
    'ISO8859_2' |
    'ISO8859_3' |
    'ISO8859_4' |
    'ISO8859_5' |
    'ISO8859_6' |
    'ISO8859_7' |
    'ISO8859_8' |
    'ISO8859_9' |
    'ISO8859_13' |
    'KOI8R' |
    'KOI8U' |
    'TIS620' |
    'UTF8' |
    'WIN1251' |
    'WIN1252' |
    'WIN1253' |
    'WIN1254' |        
    'WIN1255' |
    'WIN1256' |
    'WIN1257' |
    'WIN1258' |
    'WIN_1258';

export interface Options {
    host?: string;
    /** Override the server-advertised auxiliary event host (for NAT, tunnels and load balancers). */
    eventHost?: string;
    /** Emit the first counter snapshot of each event subscription as 'baseline' instead of 'post_event'. Off by default. */
    eventBaseline?: boolean;
    port?: number;
    database?: string;
    /**
     * The user name, or a function returning it (sync or async), called for
     * each new connection: every attach, every connection a pool opens and
     * every automatic reconnect. Use a function for rotating credentials.
     */
    user?: string | CredentialSource;
    /** The password, or a function returning it (sync or async): see `user`. */
    password?: string | CredentialSource;
    lowercase_keys?: boolean;
    role?: string;
    pageSize?: number;
    retryConnectionInterval?: number;
    encoding?: SupportedCharacterSet;
    blobAsText?: boolean; // only affects for blob subtype 1
    /**
     * Segment size in bytes used when WRITING blobs (op_batch_segments).
     * Default 1024, max 65535. Use 65535 to minimize round-trips on
     * remote/high-latency connections.
     */
    blobChunkSize?: number;
    /**
     * Buffer size in bytes requested per op_get_segment when READING
     * blobs. Default 1024, max 65535. Use 65535 to minimize round-trips
     * on remote/high-latency connections (~64x fewer round-trips).
     */
    blobReadChunkSize?: number;
    wireCrypt?: number; // WIRE_CRYPT_DISABLE, WIRE_CRYPT_ENABLE, or WIRE_CRYPT_REQUIRED
    /**
     * Preferred symmetric wire-encryption plugin(s), tried in order against
     * the server's `WireCryptPlugin` list (e.g. `'ChaCha64'`, `'ChaCha'`,
     * `'Arc4'`, or `['ChaCha64', 'ChaCha', 'Arc4']`). Defaults to
     * `['ChaCha64', 'ChaCha', 'Arc4']`.
     */
    wireCryptPlugin?: string | string[];
    /**
     * Result conversion policy for BIGINT/INT128 and fixed-point
     * NUMERIC/DECIMAL values backed by them.
     *
     * - `lossy` (default) decodes through JavaScript `Number` where
     *   applicable; unsafe coefficients may lose precision.
     * - `safe` returns a number when the raw integer coefficient is within
     *   JavaScript's safe range, otherwise an exact scaled string.
     * - `string` always returns an exact scaled string.
     */
    numericMode?: NumericMode;
    /**
     * Return zone-less temporal columns (`DATE`, `TIME`, `TIMESTAMP`) as
     * exact stored strings (`'YYYY-MM-DD'`, `'HH:MM:SS.ffff'`,
     * `'YYYY-MM-DD HH:MM:SS.ffff'`) instead of JavaScript `Date` objects
     * (same option as mysql2). Preserves wall times inside the client's
     * daylight-saving spring-forward gap and all four fractional digits
     * (100-microsecond precision, #454). Pass an array of
     * `'DATE' | 'TIME' | 'TIMESTAMP'` to limit string decoding to specific
     * types. Overridable per query. Default `false`.
     */
    dateStrings?: boolean | DateStringType[];
    /**
     * Return temporal columns as Temporal objects (Node.js 26, or a polyfill
     * installed as `globalThis.Temporal`): `DATE` as `Temporal.PlainDate`,
     * `TIME` as `PlainTime`, `TIMESTAMP` as `PlainDateTime`, all exact to
     * 100 microseconds, and `TIMESTAMP WITH TIME ZONE` as a `ZonedDateTime`
     * in the value's own zone. Temporal has no zoned time of day, so
     * `TIME WITH TIME ZONE` comes back as Firebird writes it
     * (`'12:34:56.7890 Europe/Bucharest'`). A type listed in `dateStrings`
     * stays a string. Overridable per query. Default `false`.
     */
    temporal?: boolean;
    wireCompression?: boolean;
    /**
     * Enable named placeholders: SQL may use `:name` markers and params may
     * be a values-by-name object (`db.query('... WHERE id = :id', { id: 1 })`).
     * Placeholders are rewritten client-side to positional `?` before
     * preparing; positional arrays keep working unchanged. Off by default
     * because `EXECUTE BLOCK` bodies use `:variable` for PSQL references —
     * with this option on, run such statements with positional params or a
     * per-query `namedPlaceholders: false` override.
     */
    namedPlaceholders?: boolean;
    /**
     * Default character set of a NEWLY CREATED database (create /
     * attachOrCreate only). Falls back to the connection `encoding`, then
     * UTF8 — pass e.g. `defaultCharset: 'UTF8'` to keep a modern database
     * default while connecting with a legacy codepage `encoding`.
     */
    defaultCharset?: string;
    /**
     * Qualify object-row keys by source table (same option as mysql2), so
     * JOINed columns with the same name stop overwriting each other:
     * `true` nests each row as `row[table][column]`; a string separator
     * flattens to `row['table' + sep + 'column']`. See
     * `QueryOptions.nestTables` for the exact key rules. Applies wherever
     * object rows are produced (query / sequentially / queryStream);
     * array rows (execute) are unaffected. Overridable per query.
     */
    nestTables?: boolean | string;
    /**
     * Rewrite object-row keys (Postgres.js `transform` counterpart):
     * `'camel'` turns `FIRST_NAME` into `firstName`, or pass a custom
     * `(key) => key` mapper. Applied after `lowercase_keys` and to both
     * parts of `nestTables` keys; column metadata keeps raw aliases.
     * Overridable per query.
     */
    transformKeys?: 'camel' | ((key: string) => string);
    /**
     * TCP keepalive probing to detect dead/stale connections (same option
     * names as mysql2). On by default; set false to disable.
     */
    enableKeepAlive?: boolean;
    /**
     * Milliseconds a socket must be idle before the first TCP keepalive
     * probe is sent (default 60000). Ignored when enableKeepAlive is false.
     */
    keepAliveInitialDelay?: number;
    /**
     * Force the TCP socket to IPv4 (4) or IPv6 (6) when resolving `host`.
     * Unset lets the resolver choose. Set automatically by `inet4://` /
     * `inet6://` connection URIs.
     */
    ipFamily?: 4 | 6;
    /**
     * Connect through a Unix domain socket instead of TCP (Firebird 6
     * `RemoteServiceUnixSocket`). `host`, `port`, `ipFamily` and the TCP
     * keepalive options are ignored when it is set. Set by
     * `unix://<socket path>:<database>` connection strings.
     */
    socketPath?: string;
    /** Auth plugin to lead with (wire backend). Must be in `authPlugins` when both are set. */
    pluginName?: string;
    /**
     * Auth plugins the client accepts, as an array or a comma-separated
     * string, e.g. `['Srp256', 'Srp']` (wire backend; the native backend
     * follows fbclient's `AuthClient` setting). A server that asks for any
     * other plugin is refused before the password is used. Defaults to
     * `['Srp512', 'Srp384', 'Srp256', 'Srp', 'Legacy_Auth']`; Legacy_Auth
     * (DES-based, also what Firebird 2.5 and older use) is planned to become
     * opt-in in 3.0.
     */
    authPlugins?: string | string[];
    parallelWorkers?: number;
    maxInlineBlobSize?: number;
    maxNegotiatedProtocols?: number;
    /**
     * Rows requested per fetch round-trip when reading a result set
     * (query/execute/sequentially/queryStream). Default 200, maximum 65535.
     * Larger values mean fewer round-trips (much faster on high-latency
     * links) at the cost of buffering more rows per batch. Overridable per
     * query.
     */
    fetchSize?: number;
    dbCryptConfig?: string; // Database encryption key callback config (base64: prefix for base64, or plain string)
    /**
     * Timeout in milliseconds for a single pool.get() attach operation.
     * If attach() does not complete within this time the slot is freed,
     * the caller receives an error, and any late-arriving connection is
     * safely discarded. Set to 0 or omit to disable (default: no timeout).
     *
     * Recommended value: 5000–10000 ms depending on network latency and
     * expected Firebird server response time under load.
     */
    connectTimeout?: number;
    /**
     * Client-side pending-request watchdog timeout in milliseconds.
     * When a wire request is in flight and no socket data arrives from the
     * server within `socketTimeout` ms (e.g. a blackholed TCP connection or
     * unresponsive server on pre-Firebird 4), the pending request is
     * rejected with an `ETIMEDOUT` error and the dead socket is destroyed.
     * Each arriving TCP data chunk resets the timer. Default 0 (disabled).
     */
    socketTimeout?: number;
    /**
     * Pool only: before handing out an idle connection that has been sitting
     * idle in the pool for at least `pingIntervalMillis` milliseconds, verify
     * it with a lightweight `db.ping()` round-trip (`op_ping`). If the ping
     * fails or times out, the dead connection is evicted and replaced
     * transparently. Default 0 (disabled).
     */
    pingIntervalMillis?: number;
    /**
     * Pool only: timeout in milliseconds for the checkout `db.ping()` probe
     * triggered by `pingIntervalMillis`. Defaults to `socketTimeout` if set,
     * otherwise `connectTimeout` or 5000 ms.
     */
    pingTimeoutMillis?: number;
    /**
     * Pool only: minimum number of physical connections the idle reaper
     * keeps alive. Only meaningful together with `idleTimeoutMillis`.
     * Default 0 (the pool may shrink to no connections).
     */
    min?: number;
    /**
     * Pool only: close connections that have been idle in the pool for this
     * many milliseconds, never shrinking below `min`. Dead idle connections
     * (server restarts, dropped sockets) are evicted on the same sweep.
     * Default 0 (idle connections are kept forever).
     */
    idleTimeoutMillis?: number;
    /**
     * Pool only: retire a physical connection after this many checkouts
     * (pg's `maxUses`) — it is closed for good when returned to the pool
     * and replaced on demand. Bounds server-side resource drift on
     * long-lived connections. Default 0 (unlimited uses).
     */
    maxUses?: number;
    /**
     * Pool only: retire a physical connection this many milliseconds after
     * it was created (Postgres.js's `max_lifetime`), on return to the pool
     * or by the idle sweep — even below `min`; replacements are created on
     * demand. Default 0 (unlimited lifetime).
     */
    maxLifetimeMillis?: number;
    /**
     * Pool only: run `ALTER SESSION RESET` on every connection returned to
     * the pool, before another caller can borrow it (mysql2's
     * `COM_RESET_CONNECTION`). It clears context variables, the rows of
     * `ON COMMIT PRESERVE ROWS` temporary tables and session settings left
     * behind by the previous borrower. Firebird 4+; on older servers nothing
     * is sent. A connection released with an open transaction cannot be
     * reset: it is closed instead (`remove` + `error` events) and replaced
     * on demand. Default false.
     */
    resetOnRelease?: boolean;
    /**
     * Pool only: hand out a lease per checkout instead of the pooled
     * `Database` object itself (Postgres.js 4: "a released connection stays
     * released"). The lease behaves like the Database until its `detach()`;
     * after that every method fails with a `FIREBIRD_CONNECTION_RELEASED`
     * error and a second `detach()` does nothing. A reference kept after
     * release therefore cannot run statements in the next borrower's
     * session, nor release the next borrower's checkout. Transactions and
     * statements obtained through the lease are not wrapped. Default false.
     */
    leases?: boolean;
    /**
     * Pool only: sync or async connection initializer (`pg` `onConnect`),
     * called once for every new physical connection the pool opens and
     * awaited before that connection's first checkout (and before the
     * `'connect'` and `'acquire'` events fire). Receives the underlying
     * `Database` even when `leases: true`. If it throws or rejects, the
     * checkout fails with that error and the connection is closed instead of
     * entering the pool. Reusing an idle connection does not call it again
     * (note that `resetOnRelease: true` runs `ALTER SESSION RESET` on release,
     * which clears session state set here).
     */
    onConnect?: (db: Database) => void | PromiseLike<unknown>;
    /**
     * Pool only: maximum milliseconds a `pool.get()` / `getAsync()` checkout
     * may wait in the queue for a free connection slot (Postgres.js
     * `queue_timeout`). When the limit expires the checkout fails with
     * `err.code === 'FIREBIRD_QUEUE_TIMEOUT'` and leaves the queue. Does not
     * bound opening a new connection once a slot is granted (use
     * `connectTimeout` for that). Default 0 (wait indefinitely).
     */
    queueTimeoutMillis?: number;
    /**
     * Pool only: `unref()` pooled sockets while they sit idle in the pool
     * and `ref()` them again when checked out (`pg` `allowExitOnIdle`), so
     * idle connections do not keep the Node.js event loop from exiting when
     * the rest of the program has finished. Default false.
     */
    allowExitOnIdle?: boolean;
    /**
     * **Firebird 6.0+ only (Protocol 20+)**
     *
     * Sets the session's current schema at connection time. `CURRENT_SCHEMA`
     * in Firebird is the first existing schema of the search path, so this
     * option is implemented by putting the schema at the front of the
     * `searchPath` sent to the server (with `PUBLIC` kept as a fallback when
     * no explicit `searchPath` is given).
     *
     * Example: `defaultSchema: 'myapp'`
     */
    defaultSchema?: string;
    /**
     * **Firebird 6.0+ only (Protocol 20+)**
     *
     * Comma-separated (or array of) schema names used to resolve
     * unqualified object references, tried in order from left to right.
     * Equivalent to PostgreSQL's `search_path`.
     *
     * Examples:
     * ```ts
     * searchPath: 'myapp,PUBLIC'
     * searchPath: ['myapp', 'PUBLIC']
     * ```
     *
     * When omitted the server uses its own configured default
     * (typically `PUBLIC` then `SYSTEM`).
     */
    searchPath?: string | string[];
    /**
     * **Firebird 6.0+ only**
     *
     * Owner of a newly created database (`isc_dpb_owner`), allowing a
     * superuser to create a database owned by another user
     * ([firebird#7718](https://github.com/FirebirdSQL/firebird/issues/7718)).
     * Only honored by `create`/`attachOrCreate` when the database is
     * created; ignored on plain attach and by older servers.
     *
     * Example: `owner: 'APP_OWNER'`
     */
    owner?: string;
    /**
     * **Firebird 6.0+ only (Protocol 20+)**
     *
     * Automatically stringifies JavaScript objects/arrays passed as query
     * parameters to JSON strings, and automatically parses returned JSON
     * text/BLOB columns back into JavaScript objects/arrays.
     */
    jsonAsObject?: boolean;
    /**
     * Custom type parser (mysql2-style). Called for every column value of
     * every result row (including NULLs); whatever it returns becomes the
     * value in the row. Call `next()` to get the value the driver would
     * produce by default (after `blobAsText`/`jsonAsObject` are applied).
     *
     * ```js
     * typeCast: (column, next) =>
     *     column.typeName === 'INT64' ? Number(next()) : next()
     * ```
     *
     * Non-text BLOB columns reach the hook as the usual fetch function;
     * text BLOBs with `blobAsText` reach it as the resolved string. The
     * hook must be a pure function: a row can be decoded more than once
     * when a response spans TCP packets.
     */
    typeCast?: TypeCastFunction;
    /**
     * Per-connection LRU cache of prepared statements (like mysql2's
     * statement cache). `db.query`/`tx.query` and friends transparently
     * reuse the prepared handle for a repeated SQL string, skipping the
     * prepare round-trip on hot paths. The number is the maximum of idle
     * cached statements; least-recently-used ones are dropped over the
     * limit. 0 / unset = disabled. Statements that failed and DDL are
     * never cached; concurrent runs of the same SQL never share a
     * statement (extra preparations are simply not cached).
     */
    statementCacheSize?: number;
    /**
     * When `true`, delegate connection attachment and query execution to the
     * optional `node-firebird-driver-native` (`libfbclient`) package if
     * installed, while keeping the standard `node-firebird` `Database` /
     * `Transaction` API. Throws an actionable error if the native driver is
     * not available. Default `false` (pure JS wire protocol).
     */
    native?: boolean;
    /**
     * Optional custom path to `libfbclient.so` / `fbclient.dll` /
     * `libfbclient.dylib` when `native: true` is used.
     */
    nativeLibrary?: string;
    /**
     * When `native: true` is set, connect directly to the database file path
     * in embedded mode (omitting `host/port:`) via `libfbclient`.
     */
    embedded?: boolean;
    /**
     * When `true`, run the Firebird engine in-process as WebAssembly via the
     * optional `firebird-wasm` package: no server, no `libfbclient`, no
     * native addon. `database` is either `memory://name` (discarded when the
     * last attachment detaches) or a path to a local `.fdb` file, loaded into
     * memory and written back according to {@link wasmPersist}. `host`,
     * `port`, `user` and `password` are ignored. Default `false`.
     */
    wasm?: boolean;
    /**
     * When a file-backed `wasm: true` database is written back to its `.fdb`
     * file: after every committed write (`'commit'`, default), only when the
     * last attachment detaches (`'detach'`), or only on `db.persistAsync()`
     * (`'manual'`).
     */
    wasmPersist?: 'commit' | 'detach' | 'manual';
    /**
     * With `wasm: true`, writers take turns: one read-write transaction (or
     * autocommitted write) at a time per database, as in SQLite, because the
     * in-process engine would otherwise block the event loop on a row-lock
     * wait. This is how long (ms) a writer queues before it fails with
     * `isc_lock_conflict`. `0` fails at once. A transaction started with
     * `isc_tpb_nowait` always fails at once. Default `10000`.
     */
    wasmLockTimeout?: number;
    /**
     * Extra options passed to the `firebird-wasm` engine (`FirebirdBrowser`),
     * e.g. `{ threads: true }`, `encryptionKey` or `icuLocaleData`.
     */
    wasmOptions?: Record<string, any>;
}

/** Column metadata passed to the {@link Options.typeCast} hook. */
export interface TypeCastColumn {
    /** Firebird SQL type code (see the exported `SQL_TYPES` map). */
    type: number;
    /** Friendly name of the type code: 'VARYING', 'INT64', 'BLOB', ... */
    typeName: string;
    /** Column subtype (e.g. 1 = text for BLOBs; charset id for strings). */
    subType?: number;
    /** Negative decimal scale for NUMERIC/DECIMAL columns (e.g. -2). */
    scale?: number;
    /** Declared length in bytes. */
    length?: number;
    /** Column name in the table. */
    field?: string;
    /** Table (relation) name. */
    relation?: string;
    /** Alias used in the SELECT list (the row key for object rows). */
    alias?: string;
}

export type TypeCastFunction = (column: TypeCastColumn, next: () => any) => any;

export interface SvcMgrOptions extends Options {
    manager: true; // Attach to ServiceManager
}

export type PoolEvent = 'connect' | 'acquire' | 'release' | 'remove' | 'error';

export interface ConnectionPool {
    get(callback: DatabaseCallback): void;
    destroy(callback?: SimpleCallback): void;

    // Metrics (live counters, pg.Pool-style)
    /** Physical connections owned by the pool (idle + in use). */
    readonly totalCount: number;
    /** Connections sitting idle in the pool. */
    readonly idleCount: number;
    /** Connections currently handed out to callers. */
    readonly activeCount: number;
    /** get() requests queued for a free slot. */
    readonly waitingCount: number;

    // Events
    on(event: 'connect' | 'acquire' | 'release' | 'remove', listener: (db: Database) => void): this;
    on(event: 'error', listener: (err: Error, db?: Database) => void): this;
    once(event: 'connect' | 'acquire' | 'release' | 'remove', listener: (db: Database) => void): this;
    once(event: 'error', listener: (err: Error, db?: Database) => void): this;
    off(event: PoolEvent, listener: (...args: any[]) => void): this;
    removeListener(event: PoolEvent, listener: (...args: any[]) => void): this;

    // Promise / async-await API
    getAsync(): Promise<Database>;
    destroyAsync(): Promise<void>;
    /** Acquire a connection, run `work`, always return the connection to the pool. */
    withConnection<T>(work: (db: Database) => Promise<T> | T): Promise<T>;
}

export interface ReadableOptions {
    optread?: 'byline' | 'buffer'; // default 'byline'
    buffersize?: number; // default 'byline': 2048, 'buffer': 8192
    timeout?: number;
}

export interface BackupOptions extends ReadableOptions {
    database?: string;
    files: string | { filename: string, sizefile: string }[];
    factor?: number; // If backing up to a physical tape device, this switch lets you specify the tape's blocking factor
    verbose?: boolean;
    ignorechecksums?: boolean;
    ignorelimbo?: boolean;
    metadataonly?: boolean;
    nogarbagecollect?: boolean;
    /** @deprecated misspelled; use `nogarbagecollect` */
    nogarbasecollect?: boolean;
    olddescriptions?: boolean;
    nontransportable?: boolean;
    convert?: boolean;
    expand?: boolean;
    notriggers?: boolean;
    // Firebird 4+: compress the backup file (gbak -zip)
    zip?: boolean;
    // Firebird 3+: regular expression (SQL SIMILAR TO syntax) of tables whose data is skipped
    skipdata?: string;
    // Firebird 4+: regular expression of tables whose data is kept (the others are skipped)
    includedata?: string;
    // Firebird 6+: the same, matched against schema names
    skipschemadata?: string;
    includeschemadata?: string;
    // Firebird 4+: encrypted backups (gbak -crypt / -keyholder / -keyname)
    crypt?: string;
    keyholder?: string;
    keyname?: string;
    // Firebird 4+: statistics columns added to verbose output, e.g. 'TDRW' (gbak -statistics)
    stats?: string;
    // Firebird 5+: bypass the OS file cache for the backup file (gbak -direct_io)
    directio?: boolean;
    // Firebird 6+: fast-path data transfer (gbak -fast_path)
    fastpath?: boolean;
    // Firebird 5+: number of parallel workers (gbak -parallel)
    parallelworkers?: number;
}

export interface NBackupOptions extends ReadableOptions {
    database?: string;
    file: string;
    level?: number; // nb day for incremental
    notriggers?: boolean;
    direct?: 'on' | 'off'; // default 'on'
}

export interface RestoreOptions extends ReadableOptions {
    database?: string;
    files: string | string[];
    verbose?: boolean;
    cachebuffers?: number; // default 2048, gbak -buffers
    pagesize?: number; // default 4096
    readonly?: boolean; // default false
    deactivateindexes?: boolean; // default false
    noshadow?: boolean; // default false
    novalidity?: boolean; // default false
    individualcommit?: boolean; // default true
    replace?: boolean; // default false
    create?: boolean; // default true
    useallspace?: boolean; // default false
    metadataonly?: boolean; // default false
    fixfssdata?: string; // default null
    fixfssmetadata?: string; // default null
    // Firebird 3+: regular expression (SQL SIMILAR TO syntax) of tables whose data is skipped
    skipdata?: string;
    // Firebird 4+: regular expression of tables whose data is kept (the others are skipped)
    includedata?: string;
    // Firebird 6+: the same, matched against schema names
    skipschemadata?: string;
    includeschemadata?: string;
    // Firebird 4+: encrypted backups (gbak -crypt / -keyholder / -keyname)
    crypt?: string;
    keyholder?: string;
    keyname?: string;
    // Firebird 4+: statistics columns added to verbose output, e.g. 'TDRW' (gbak -statistics)
    stats?: string;
    // Firebird 5+: bypass the OS file cache for the backup file (gbak -direct_io)
    directio?: boolean;
    // Firebird 6+: fast-path data transfer (gbak -fast_path)
    fastpath?: boolean;
    // Firebird 5+: number of parallel workers (gbak -parallel)
    parallelworkers?: number;
    // Firebird 6+: file of "tablespace path" lines (gbak -ts_mapping_file)
    tsmappingfile?: string;
    // Firebird 6+: new file per tablespace name (gbak -ts NAME PATH)
    tspaths?: Record<string, string>;
    // Firebird 6+: restore tablespaces to the paths they had at backup time (gbak -ts_original_paths)
    tsoriginalpaths?: boolean;
}

export interface NRestoreOptions extends ReadableOptions {
    database?: string;
    files: string | string[];
}

export interface ValidateOptions extends ReadableOptions {
    database?: string;
    checkdb?: boolean;
    ignorechecksums?: boolean;
    killshadows?: boolean;
    mend?: boolean;
    validate?: boolean;
    full?: boolean;
    sweep?: boolean;
    listlimbo?: boolean;
    icu?: boolean;
}

export interface StatsOptions extends ReadableOptions {
    database?: string;
    record?: boolean;
    nocreation?: boolean;
    tables?: boolean;
    pages?: boolean;
    header?: boolean;
    indexes?: boolean;
    tablesystem?: boolean;
    encryption?: boolean;
    objects?: string; // space-separated list of object index,table,systemtable
    // analyze only these tables (gstat -t NAME ...)
    table?: string | string[];
    // Firebird 6+: analyze only these schemas (gstat -sch NAME ...)
    schema?: string | string[];
    // Firebird 6+: tablespace statistics (gstat -ts); true for all user tablespaces,
    // or the names to analyze
    tablespace?: boolean | string | string[];
}

export interface UserInfo {
    userid: number;
    groupid: number;
    username: string;
    firstname: string;
    middlename: string;
    lastname: string
    admin: number;
    rolename?: string;
    groupname?: string;
}

export interface ServerInfo {
    result: number;
    dbinfo?: { database: any[], nbattachment: number, nbdatabase: number };
    fbconfig?: any;
    svcversion?: number;
    fbversion?: string;
    fbimplementation?: string;
    fbcapatibilities: string[];
    pathsecuritydb?: string;
    fbenv?: string;
    fbenvlock?: string;
    fbenvmsg?: string;
    limbotrans?: number[];
    fbusers?: UserInfo[]
}

export interface ServerInfoReq {
    dbinfo?: boolean;
    fbconfig?: boolean;
    svcversion?: boolean;
    fbversion?: boolean;
    fbimplementation?: boolean;
    fbcapatibilities?: boolean;
    pathsecuritydb?: boolean;
    fbenv?: boolean;
    fbenvlock?: boolean;
    fbenvmsg?: boolean;
    limbotrans?: boolean;
}

export interface TraceOptions extends ReadableOptions {
    configfile?: string; // startTrace uses it
    tracename?: string; // startTrace uses it
    traceid?: number; // suspendTrace, stopTrace, and resumeTrace use it
}

export type ServiceManagerCallback = (err: any, svc: ServiceManager) => void;
export type ReadableCallback = (err: any, reader: NodeJS.ReadableStream) => void;
export type InfoCallback = (err: any, info: ServerInfo) => void;
export type LineCallback = (err: any, data: { result: number, line: string }) => void;

export enum ShutdownMode { NORMAL = 0, MULTI = 1, SINGLE = 2, FULL = 3 }
export enum ShutdownKind { FORCED = 0, DENY_TRANSACTION = 1, DENY_ATTACHMENT = 2 }

export interface ServiceManager {
    detach(callback?: SimpleCallback, force?: boolean): void;
    backup(options: BackupOptions, callback: ReadableCallback): void;
    nbackup(options: BackupOptions, callback: ReadableCallback): void;
    restore(options: RestoreOptions, callback: ReadableCallback): void;
    nrestore(options: NRestoreOptions, callback: ReadableCallback): void;
    setDialect(db: string, dialect: 1 | 3, callback: ReadableCallback): void;
    setSweepinterval(db: string, interval: number, callback: Function): void; // gfix -h INTERVAL
    setCachebuffer(db: string, nbpages: any, callback: ReadableCallback): void; // gfix -b NBPAGES
    BringOnline(db: string, callback: ReadableCallback): void; // gfix -o
    Shutdown(db: string, kind: ShutdownKind, delay: number, mode: ShutdownMode, callback: ReadableCallback): void; // server version >= 2.0
    Shutdown(db: string, kind: ShutdownKind, delay: number, callback: ReadableCallback): void; // server version < 2.0
    setShadow(db: string, val: boolean, callback: ReadableCallback): void;
    setForcewrite(db: string, val: boolean, callback: ReadableCallback): void; // gfix -write
    setReservespace(db: string, val: boolean, callback: ReadableCallback): void; // true: gfix -use reserve, false: gfix -use full
    setReadonlyMode(db: string, callback: ReadableCallback): void; //  gfix -mode read_only
    setReadwriteMode(db: string, callback: ReadableCallback): void; //  gfix -mode read_write
    validate(options: ValidateOptions, callback: ReadableCallback): void; // gfix -validate
    commit(db: string, transactid: number, callback: ReadableCallback): void; // gfix -commit
    rollback(db: string, transactid: number, callback: ReadableCallback): void;
    recover(db: string, transactid: number, callback: ReadableCallback): void;
    getStats(options: StatsOptions, callback: ReadableCallback): void;
    getLog(options: ReadableOptions, callback: ReadableCallback): void;
    getUsers(username: string | null, callback: InfoCallback): void;
    addUser(username: string, password: string, info: UserInfo, callback: ReadableCallback): void;
    editUser(username: string, info: UserInfo, callback: ReadableCallback): void;
    removeUser(username: string, rolename: string | null, callback: ReadableCallback): void;
    getFbserverInfos(infos: ServerInfoReq, options: { buffersize?: number, timeout?: number }, callback: InfoCallback): void; // if infos is empty all options are asked to the service
    startTrace(options: TraceOptions, callback: ReadableCallback): void;
    suspendTrace(options: TraceOptions, callback: ReadableCallback): void;
    resumeTrace(options: TraceOptions, callback: ReadableCallback): void;
    stopTrace(options: TraceOptions, callback: ReadableCallback): void;
    getTraceList(options: ReadableOptions, callback: ReadableCallback): void;
    readline(options: ReadableOptions, callback: LineCallback): void;
    readeof(options: ReadableOptions, callback: LineCallback): void;
    hasRunningAction(options: ReadableOptions, callback: ReadableCallback): void;
    readusers(options: ReadableOptions, callback: ReadableCallback): void;
    readlimbo(options: ReadableOptions, callback: ReadableCallback): void;

    // Promise / async-await API (see README § Promises / async–await).
    detachAsync(force?: boolean): Promise<void>;
    backupAsync(options: BackupOptions): Promise<NodeJS.ReadableStream>;
    nbackupAsync(options: BackupOptions): Promise<NodeJS.ReadableStream>;
    restoreAsync(options: RestoreOptions): Promise<NodeJS.ReadableStream>;
    nrestoreAsync(options: NRestoreOptions): Promise<NodeJS.ReadableStream>;
    setDialectAsync(db: string, dialect: 1 | 3): Promise<NodeJS.ReadableStream>;
    setSweepintervalAsync(db: string, interval: number): Promise<any>;
    setCachebufferAsync(db: string, nbpages: any): Promise<NodeJS.ReadableStream>;
    BringOnlineAsync(db: string): Promise<NodeJS.ReadableStream>;
    ShutdownAsync(db: string, kind: ShutdownKind, delay: number, mode?: ShutdownMode): Promise<NodeJS.ReadableStream>;
    setShadowAsync(db: string, val: boolean): Promise<NodeJS.ReadableStream>;
    setForcewriteAsync(db: string, val: boolean): Promise<NodeJS.ReadableStream>;
    setReservespaceAsync(db: string, val: boolean): Promise<NodeJS.ReadableStream>;
    setReadonlyModeAsync(db: string): Promise<NodeJS.ReadableStream>;
    setReadwriteModeAsync(db: string): Promise<NodeJS.ReadableStream>;
    validateAsync(options: ValidateOptions): Promise<NodeJS.ReadableStream>;
    commitAsync(db: string, transactid: number): Promise<NodeJS.ReadableStream>;
    rollbackAsync(db: string, transactid: number): Promise<NodeJS.ReadableStream>;
    recoverAsync(db: string, transactid: number): Promise<NodeJS.ReadableStream>;
    getStatsAsync(options: StatsOptions): Promise<NodeJS.ReadableStream>;
    getLogAsync(options: ReadableOptions): Promise<NodeJS.ReadableStream>;
    getUsersAsync(username?: string | null): Promise<ServerInfo>;
    addUserAsync(username: string, password: string, info?: UserInfo): Promise<NodeJS.ReadableStream>;
    editUserAsync(username: string, info: UserInfo): Promise<NodeJS.ReadableStream>;
    removeUserAsync(username: string, rolename?: string | null): Promise<NodeJS.ReadableStream>;
    getFbserverInfosAsync(infos?: ServerInfoReq, options?: { buffersize?: number, timeout?: number }): Promise<ServerInfo>;
    startTraceAsync(options: TraceOptions): Promise<NodeJS.ReadableStream>;
    suspendTraceAsync(options: TraceOptions): Promise<NodeJS.ReadableStream>;
    resumeTraceAsync(options: TraceOptions): Promise<NodeJS.ReadableStream>;
    stopTraceAsync(options: TraceOptions): Promise<NodeJS.ReadableStream>;
    getTraceListAsync(options?: ReadableOptions): Promise<NodeJS.ReadableStream>;
    readlineAsync(options?: ReadableOptions): Promise<{ result: number, line: string }>;
    readeofAsync(options?: ReadableOptions): Promise<{ result: number, line: string }>;
    hasRunningActionAsync(options?: ReadableOptions): Promise<any>;
    readusersAsync(options?: ReadableOptions): Promise<any>;
    readlimboAsync(options?: ReadableOptions): Promise<any>;
}

export type {
    DiagnosticsChannelName,
    TransactionLifecycleAction,
    QueryStartEvent,
    QueryEndEvent,
    QueryErrorEvent,
    PoolCheckoutEvent,
    TransactionEvent,
} from './diagnostics';

