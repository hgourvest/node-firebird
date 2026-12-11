import Const from './const';
import { BlrReader } from './serialize';
import { getCodec } from './codepages';
import type { TextCodec } from './codepages';
import type { XdrReader, XdrWriter, BlrWriter } from './serialize';
import type { DateStringType, NumericMode, RecordCounts } from '../types';
import { parseDate } from '../utils';
import type { Quad } from './wire-types';
import { wantsTemporal, toPlainDate, toPlainTime, toPlainDateTime, toZonedDateTime, partsToEpochNs, zonedTimeText } from '../temporal';
import { zoneIdName, offsetText } from '../time-zones';

/***************************************
 *
 *   SQLVar
 *
 ***************************************/

const
    DateOffset = 40587,
    TimeCoeff = 86400000,
    MsPerMinute = 60000;

const EMPTY_BUFFER = Buffer.alloc(0);
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
const MIN_SAFE_BIGINT = BigInt(Number.MIN_SAFE_INTEGER);

type NumericDecodeOptions = {
    numericMode?: NumericMode;
};

/**
 * Apply a Firebird numeric scale to a value already narrowed to a JS number.
 *
 * This replaces the former lookup table of divisors, which only held
 * 10^0..10^15: any larger scale indexed past its end and yielded NaN. That is
 * reachable for INT64 (NUMERIC(18,18)) and routine for INT128, where the scale
 * runs to 38. Math.pow(10, n) returns the identical double for every exponent
 * the table did cover, so in-range results are unchanged.
 *
 * Positive scales multiply, matching decodeExactNumeric and formatScaledBigInt;
 * the table path divided by them, which was the wrong direction.
 */
function applyScale(value: number, scale: number): number {
    if (!scale) return value;
    return scale < 0
        ? value / Math.pow(10, -scale)
        : value * Math.pow(10, scale);
}

/** Format a signed Firebird integer coefficient without passing through Number. */
function formatScaledBigInt(value: bigint, scale: number): string {
    const negative = value < 0n;
    let digits = (negative ? -value : value).toString();
    const sign = negative ? '-' : '';

    if (scale === 0) return sign + digits;
    if (scale > 0) return sign + digits + '0'.repeat(scale);

    const places = -scale;
    if (digits.length <= places) digits = digits.padStart(places + 1, '0');
    return sign + digits.slice(0, -places) + '.' + digits.slice(-places);
}

function decodeExactNumeric(value: bigint, scale: number, mode: 'safe' | 'string'): number | string {
    if (mode === 'string' || value > MAX_SAFE_BIGINT || value < MIN_SAFE_BIGINT) {
        return formatScaledBigInt(value, scale);
    }
    return scale < 0
        ? Number(value) / Math.pow(10, -scale)
        : Number(value) * Math.pow(10, scale);
}

/** Decode INT128 using the mixed number/string policy of lossy mode. */
function decodeLossyInt128(value: bigint, scale: number): number | string {
    // Both bounds matter, as in decodeExactNumeric. While this path read the
    // coefficient unsigned, every negative arrived as a huge positive and so
    // always took the exact-string branch, which masked the missing lower
    // bound. Now that the reader is signed, a large negative would otherwise
    // fall through to Number() and lose precision while its positive twin
    // stayed exact.
    if (value > MAX_SAFE_BIGINT || value < MIN_SAFE_BIGINT) {
        return formatScaledBigInt(value, scale);
    }

    return applyScale(Number(value), scale);
}

/**
 * Maps Firebird character-set names (upper-case) to the Node.js Buffer
 * encoding string used by Buffer.toString() / Buffer.from().
 *
 * Firebird stores CHAR/VARCHAR data in the on-wire character set of the
 * column (or the connection character set for NONE/unspecified columns).
 * We must decode raw bytes with the matching Node.js encoding so that
 * characters outside ASCII are reproduced correctly.
 *
 * Other recognized single-byte character sets are handled by the ICU-backed
 * codec path. Only unknown character-set names fall back to the
 * connection-level DEFAULT_ENCODING, typically UTF-8.
 */
const FirebirdToNodeEncoding: Readonly<Record<string, string>> = Object.freeze({
    UTF8:        'utf8',
    UNICODE_FSS: 'utf8',
    ISO8859_1:   'latin1',
    LATIN1:      'latin1',
    ASCII:       'ascii',
    NONE:        'latin1',   // unspecified charset – treat as binary-safe latin1
});

const FirebirdCharsetWidths: Record<string, number> = {
    'UTF8': 4,
    'UNICODE_FSS': 3,
    // real Firebird names — the bare 'SJIS'/'EUCJ' keys never matched a
    // valid encoding option and silently resolved to width 1
    'SJIS_0208': 2,
    'EUCJ_0208': 2,
    'KSC_5601': 2,
    'BIG_5': 2,
    'GB_2312': 2,
    'GBK': 2,
    'CP943C': 2,
    'GB18030': 4,
};

export function getFirebirdCharsetWidth(charset?: string): number {
    if (!charset) return 4;
    const upper = charset.toUpperCase();
    return FirebirdCharsetWidths[upper] || 1;
}

export interface TextEncodingOptions {
    encoding?: string;
    numericMode?: NumericMode;
    dateStrings?: boolean | ReadonlyArray<DateStringType | string>;
    temporal?: boolean;
    __textState?: TextState;
}

/**
 * Resolve the Node.js Buffer encoding to use when decoding text from a
 * Firebird response buffer.
 *
 * @param {object|null} options  Connection options object (may be falsy).
 * @returns {string}             A Node.js-compatible encoding string.
 */
export function resolveTextEncoding(options?: TextEncodingOptions | null): BufferEncoding {
    const encoding = (options && options.encoding)
        ? options.encoding.toUpperCase()
        : Const.DEFAULT_ENCODING;
    return (FirebirdToNodeEncoding[encoding] || Const.DEFAULT_ENCODING.toLowerCase()) as BufferEncoding;
}

/**
 * Codec for the CONNECTION charset when it is a codepage Node cannot
 * handle natively (WIN1251, ISO8859_7, KOI8R, …); null on the native
 * path (UTF8/latin1/ascii) and for unknown charsets. With a codec
 * connection charset the server transliterates all text to that
 * codepage, so every text column, parameter, SQL string and text blob
 * goes through the codec (issues #319/#301).
 */
export function resolveTextCodec(options?: TextEncodingOptions | null): TextCodec | null {
    return resolveTextState(options).codec;
}

export interface TextState {
    key: string | undefined;
    codec: TextCodec | null;
    enc: BufferEncoding;
    width: number;
}

/**
 * Per-connection text handling, resolved once and memoized on the
 * long-lived options object: the decode loop calls this per CELL, and
 * recomputing uppercased names + map lookups a million times per large
 * fetch is pure waste. Invalidated if options.encoding ever changes.
 */
export function resolveTextState(options?: TextEncodingOptions | null): TextState {
    const key = options ? options.encoding : undefined;
    if (options && options.__textState && options.__textState.key === key) {
        return options.__textState;
    }
    const encoding = (key || Const.DEFAULT_ENCODING).toUpperCase();
    const state: TextState = {
        key,
        codec: FirebirdToNodeEncoding[encoding] ? null : getCodec(encoding),
        enc: (FirebirdToNodeEncoding[encoding] || Const.DEFAULT_ENCODING.toLowerCase()) as BufferEncoding,
        width: getFirebirdCharsetWidth(encoding),
    };
    if (options) {
        options.__textState = state;
    }
    return state;
}

/**
 * Encode text in the CONNECTION charset — the byte form the server
 * expects for parameters, SQL statement text and text-blob content.
 */
export function encodeConnectionText(options: TextEncodingOptions | null | undefined, value: string): Buffer {
    const state = resolveTextState(options);
    if (state.codec) {
        return state.codec.encode(value);
    }
    if (state.enc === 'ascii') {
        // Node's 'ascii' encoding masks high bits (0xE4 → 'd') — replace
        // non-ASCII with '?' instead, matching the codec policy
        value = value.replace(/[^\x00-\x7F]/g, '?');
    }
    return Buffer.from(value, state.enc);
}

/**
 * Decode connection-charset bytes to text (the read counterpart of
 * encodeConnectionText — used for text blobs).
 */
export function decodeConnectionText(options: TextEncodingOptions | null | undefined, buffer: Buffer): string {
    const codec = resolveTextCodec(options);
    if (codec) {
        return codec.decode(buffer);
    }
    return buffer.toString(resolveTextEncoding(options));
}

//------------------------------------------------------

export type DecodedCellValue =
    | string
    | number
    | boolean
    | Date
    | Buffer
    | Quad
    | Record<string, unknown>
    | unknown[]
    | null
    | undefined;

/**
 * Common shape of all SQLVar descriptor objects.  The metadata properties
 * are populated externally (in connection.ts) from the op_prepare_statement
 * describe response before decode()/calcBlr() are called.
 */
export abstract class SQLVarBase {
    // populated externally (see the doc comment above), hence the definite
    // assignment assertions
    type!: number;
    subType!: number;
    scale!: number;
    length!: number;
    nullable!: boolean;
    field?: string;
    relation?: string;
    relationSchema?: string;
    alias?: string;
    relationAlias?: string;
    owner?: string;
    charSetId?: number;
    collationId?: number;
    /** Original declared byte length when scaleOutputLengths widened
     *  `length` for the fetch capacity check (issue #422). */
    nativeLength?: number;

    abstract decode(data: XdrReader, lowerV13: boolean, options?: TextEncodingOptions): DecodedCellValue;
    abstract calcBlr(blr: BlrWriter): void;
}

//------------------------------------------------------

/** Effective object-row key(s) of one output column (see computeColumnKeys). */
export interface ColumnKey {
    /** Top-level table key when nestTables === true; undefined otherwise. */
    table?: string;
    /** Property key: the column alias, or 'table<sep>alias' in separator mode. */
    key: string;
}

/**
 * Compute the object-row property keys for a statement's output columns,
 * honouring the nestTables and lowercase_keys options. The table qualifier
 * is the query's relation alias when one is used (relationAlias, requested
 * via isc_info_sql_relation_alias), the relation name otherwise, so
 * self-joins nest under their query aliases. Expression columns (no source
 * relation) qualify as '' exactly like mysql2: they nest under the '' key,
 * and in separator mode become '<sep>alias' — always prefixing keeps
 * qualified keys collision-free (a bare expression alias could otherwise
 * collide with a real column's 'table<sep>column' key). Used by the fetch
 * decoder and by fetchBlobSyncRow, which must agree on where each column
 * landed in the row.
 */
export function computeColumnKeys(
    output: SQLVarBase[],
    nestTables: boolean | string | undefined,
    lowercaseKeys: boolean | undefined,
    transform?: (key: string) => string
): ColumnKey[] {
    return output.map((column) => {
        let key = column.alias || '';
        if (lowercaseKeys) {
            key = key.toLowerCase();
        }
        if (transform) {
            key = transform(key);
        }
        if (nestTables !== true && typeof nestTables !== 'string') {
            return { key };
        }
        let table = column.relationAlias || column.relation || '';
        if (lowercaseKeys) {
            table = table.toLowerCase();
        }
        if (transform) {
            table = transform(table);
        }
        if (nestTables === true) {
            return { table, key };
        }
        return { key: table + nestTables + key };
    });
}

/** transformKeys option value: the built-in 'camel', or a custom mapper. */
export type KeyTransform = 'camel' | ((key: string) => string);

/** FIRST_NAME → firstName (the transformKeys: 'camel' built-in). */
export function camelizeKey(key: string): string {
    const parts = String(key).toLowerCase().split('_');
    let out = parts[0] || '';
    for (let i = 1; i < parts.length; i++) {
        const part = parts[i];
        if (part) {
            out += part.charAt(0).toUpperCase() + part.slice(1);
        }
    }
    return out;
}

/**
 * Resolve the effective transformKeys value (per-query wins over the
 * connection option) into a callable mapper, or undefined when off.
 * A custom mapper is guarded like the typeCast hook: a throw inside the
 * row-decode loop would be mistaken for an incomplete packet and desync
 * the response queue, so failures fall back to the untransformed key.
 */
export function resolveKeyTransform(
    queryOptions: { transformKeys?: KeyTransform } | undefined,
    connectionOptions: { transformKeys?: KeyTransform } | undefined
): ((key: string) => string) | undefined {
    const value = resolveQueryOption<KeyTransform>('transformKeys', queryOptions, connectionOptions);
    if (value === 'camel') {
        return camelizeKey;
    }
    if (typeof value !== 'function') {
        return undefined;
    }
    return (key: string) => {
        try {
            return String(value(key));
        } catch (err: unknown) {
            const msg = err instanceof Error ? err.message : String(err);
            console.warn('[node-firebird] transformKeys mapper threw for key "%s": %s — using the untransformed key',
                key, msg);
            return key;
        }
    };
}

/**
 * Shared precedence rule for per-query-overridable connection options:
 * the per-query value wins whenever it is present (even if falsy), the
 * connection option applies otherwise.
 */
function resolveQueryOption<T>(
    name: string,
    queryOptions: Record<string, unknown> | undefined,
    connectionOptions: Record<string, unknown> | undefined
): T | undefined {
    if (queryOptions && queryOptions[name] !== undefined) {
        return queryOptions[name] as T;
    }
    return connectionOptions ? (connectionOptions[name] as T | undefined) : undefined;
}

/**
 * Resolve the effective nestTables value: the per-query option wins over
 * the connection option. The decoder and fetchBlobSyncRow both use this —
 * they must agree on whether nesting is active or blob cells are looked
 * up in the wrong place.
 */
export function resolveNestTables(
    queryOptions: { nestTables?: boolean | string } | undefined,
    connectionOptions: { nestTables?: boolean | string } | undefined
): boolean | string | undefined {
    return resolveQueryOption('nestTables', queryOptions, connectionOptions);
}

/**
 * The object a column's value lives in: the row itself, or — when the
 * column carries a nestTables table qualifier — the row's per-table
 * sub-object, created on first use. Every site that reads or writes a
 * cell by ColumnKey must resolve it through here.
 */
export function nestCell(row: Record<string, unknown>, table: string | undefined): Record<string, unknown> {
    if (table === undefined) {
        return row;
    }
    let nested = (Object.prototype.hasOwnProperty.call(row, table) ? row[table] : undefined) as Record<string, unknown> | undefined;
    if (!nested) {
        nested = {};
        setCell(row, table, nested);
    }
    return nested;
}

/**
 * Store a cell in a row object. A plain `row[key] = value` with the key
 * `__proto__` (a column alias or table name, which can come from data or
 * user input) does not store the value: it replaces the row's prototype, so
 * an object value — a parsed JSON column with jsonAsObject, a nestTables
 * sub-object — makes the row inherit its properties. That key is defined as
 * an own property instead, like any other column.
 */
export function setCell(row: Record<string | number, unknown>, key: string | number, value: unknown): void {
    if (key === '__proto__') {
        Object.defineProperty(row, key, { value, writable: true, enumerable: true, configurable: true });
    } else {
        row[key] = value;
    }
}

//------------------------------------------------------

/** Human-readable names for the SQL_* wire type codes. */
export const SQL_TYPE_NAMES: Record<number, string> = {
    [Const.SQL_TEXT]: 'TEXT',
    [Const.SQL_VARYING]: 'VARYING',
    [Const.SQL_SHORT]: 'SHORT',
    [Const.SQL_LONG]: 'LONG',
    [Const.SQL_FLOAT]: 'FLOAT',
    [Const.SQL_DOUBLE]: 'DOUBLE',
    [Const.SQL_D_FLOAT]: 'D_FLOAT',
    [Const.SQL_TIMESTAMP]: 'TIMESTAMP',
    [Const.SQL_BLOB]: 'BLOB',
    [Const.SQL_ARRAY]: 'ARRAY',
    [Const.SQL_QUAD]: 'QUAD',
    [Const.SQL_TYPE_TIME]: 'TIME',
    [Const.SQL_TYPE_DATE]: 'DATE',
    [Const.SQL_INT64]: 'INT64',
    [Const.SQL_INT128]: 'INT128',
    [Const.SQL_TIMESTAMP_TZ]: 'TIMESTAMP_TZ',
    [Const.SQL_TIMESTAMP_TZ_EX]: 'TIMESTAMP_TZ_EX',
    [Const.SQL_TIME_TZ]: 'TIME_TZ',
    [Const.SQL_TIME_TZ_EX]: 'TIME_TZ_EX',
    [Const.SQL_DEC16]: 'DEC16',
    [Const.SQL_DEC34]: 'DEC34',
    [Const.SQL_BOOLEAN]: 'BOOLEAN',
    [Const.SQL_NULL]: 'NULL',
};

/**
 * Public column-metadata shape for one output descriptor: the vocabulary
 * both the typeCast hook and withMeta `fields` deliver. Keep the two in
 * lockstep by building both through here.
 */
export function describeField(meta: Partial<SQLVarBase>) {
    return {
        type: meta.type!,
        typeName: SQL_TYPE_NAMES[meta.type!] || 'UNKNOWN',
        subType: meta.subType,
        scale: meta.scale,
        // report the column's true declared length, not the widened fetch
        // buffer (see scaleOutputLengths)
        length: meta.nativeLength !== undefined ? meta.nativeLength : meta.length,
        nullable: meta.nullable,
        field: meta.field,
        relation: meta.relation,
        relationAlias: meta.relationAlias,
        relationSchema: meta.relationSchema,
        alias: meta.alias,
    };
}

/**
 * Map a statement's output descriptors to the column-metadata array
 * delivered in withMeta results ({ rows, fields, ... }).
 */
export function describeFields(output: SQLVarBase[]) {
    return (output || []).map(describeField);
}

/**
 * Parse the op_info_sql response buffer of a Const.RECORDS_INFO request
 * into per-verb row counts. The buffer holds an isc_info_sql_records
 * cluster (2-byte total length, then nested isc_info_req_*_count items,
 * each 2-byte length + little-endian integer) terminated by isc_info_end.
 */
export function parseRecordCounts(buffer: Buffer | undefined): RecordCounts {
    const counts = { selectCount: 0, insertCount: 0, updateCount: 0, deleteCount: 0 };
    if (!buffer || !buffer.length) {
        return counts;
    }
    // this runs inside a response callback — a malformed/truncated buffer
    // must yield partial counts, never a throw
    try {
        const br = new BlrReader(buffer);
        while (br.pos < br.buffer.length) {
            const item = br.readByteCode();
            if (item === Const.isc_info_end || item === Const.isc_info_truncated) {
                break;
            }
            if (item === Const.isc_info_sql_records) {
                br.pos += 2; // skip the cluster's total length; nested items follow
                continue;
            }
            switch (item) {
                case Const.isc_info_req_select_count: counts.selectCount = br.readInt() || 0; break;
                case Const.isc_info_req_insert_count: counts.insertCount = br.readInt() || 0; break;
                case Const.isc_info_req_update_count: counts.updateCount = br.readInt() || 0; break;
                case Const.isc_info_req_delete_count: counts.deleteCount = br.readInt() || 0; break;
                default:
                    // unknown item: its 2-byte length prefix tells us how far to skip
                    br.pos += 2 + br.buffer.readUInt16LE(br.pos);
            }
        }
    } catch (e) {
        // fall through with whatever was parsed so far
    }
    return counts;
}

//------------------------------------------------------

/**
 * CHAR/VARCHAR CHARACTER SET OCTETS (character set id 1, its only collation).
 *
 * Text is described to the server as plain blr_text / blr_varying, i.e. in
 * the connection charset, and the server transliterates. That is right for
 * real text, but OCTETS values are arbitrary bytes: since Firebird 6 the
 * transliteration validates them as the connection charset and binary
 * values (UUIDs from gen_uuid(), hashes) fail with "Malformed string". So
 * OCTETS columns and Buffer parameters (SQLParamOctets; SQLParamBuffer
 * also carries pre-encoded connection-charset text) are described with their charset
 * (blr_text2 / blr_varying2, ttype 1): the bytes pass through untouched, as
 * libfbclient sends them.
 */
const CS_OCTETS = 1;

function isOctets(subType: number): boolean {
    return (subType & 0xFF) === CS_OCTETS;
}

export class SQLVarText extends SQLVarBase {
    decode(data: XdrReader, lowerV13: boolean, options?: TextEncodingOptions) {
        let ret;
        if (this.subType > 1 || this.subType === 0) {
            const state = resolveTextState(options);
            ret = state.codec
                ? state.codec.decode(data.readBuffer(this.length) || EMPTY_BUFFER)
                : data.readText(this.length, state.enc);
            const charLength = Math.floor(this.length / state.width);
            if (ret.length > charLength) {
                ret = ret.substring(0, charLength);
            }
        } else {
            ret = data.readBuffer(this.length);
        }

        if (!lowerV13 || !data.readInt()) {
            return ret;
        }

        return null;
    }

    calcBlr(blr: BlrWriter): void {
        if (isOctets(this.subType)) {
            blr.addByte(Const.blr_text2);
            blr.addWord(CS_OCTETS);
        } else {
            blr.addByte(Const.blr_text);
        }
        blr.addWord(this.length);
    }
}

//------------------------------------------------------

export class SQLVarNull extends SQLVarText {
}

//------------------------------------------------------

export class SQLVarString extends SQLVarBase {
    decode(data: XdrReader, lowerV13: boolean, options?: TextEncodingOptions) {
        let ret;
        if (this.subType > 1 || this.subType === 0) {
            const state = resolveTextState(options);
            ret = state.codec
                ? state.codec.decode(data.readArray() || EMPTY_BUFFER)
                : data.readString(state.enc);
        } else {
            ret = data.readBuffer();
        }

        if (!lowerV13 || !data.readInt()) {
            return ret;
        }

        return null;
    }

    calcBlr(blr: BlrWriter): void {
        if (isOctets(this.subType)) {
            blr.addByte(Const.blr_varying2);
            blr.addWord(CS_OCTETS);
        } else {
            blr.addByte(Const.blr_varying);
        }
        blr.addWord(this.length);
    }
}

//------------------------------------------------------

export class SQLVarQuad extends SQLVarBase {
    decode(data: XdrReader, lowerV13: boolean) {
        var ret = data.readQuad();

        if (!lowerV13 || !data.readInt()) {
            return ret;
        }
        return null;
    }

    calcBlr(blr: BlrWriter): void {
        blr.addByte(Const.blr_quad);
        blr.addShort(this.scale);
    }
}

//------------------------------------------------------

export class SQLVarBlob extends SQLVarQuad {
    calcBlr(blr: BlrWriter): void {
        blr.addByte(Const.blr_quad);
        blr.addShort(0);
    }

    /**
     * Output messages describe a BLOB as a blob (blr_blob2: sub_type,
     * charset), as libfbclient does, not as an opaque blr_quad. Since the
     * 2026-12 security fix in EXE_receive (FirebirdSQL/firebird 590350762)
     * the engine only registers the blob ids of dtype_blob output fields
     * with the transaction: an id received through a blr_quad field (e.g.
     * a selectable procedure's output blob) then fails op_open_blob with
     * "Invalid BLOB ID". For BLOB columns the describe scale carries the
     * character set (0 for binary blobs).
     */
    calcOutputBlr(blr: BlrWriter): void {
        blr.addByte(Const.blr_blob2);
        blr.addWord(this.subType & 0xFFFF);
        blr.addWord(this.subType === Const.isc_blob_text ? (this.scale & 0xFFFF) : 0);
    }
}

//------------------------------------------------------

export class SQLVarArray extends SQLVarQuad {
    calcBlr(blr: BlrWriter): void {
        blr.addByte(Const.blr_quad);
        blr.addShort(0);
    }
}

//------------------------------------------------------

export class SQLVarInt extends SQLVarBase {
    decode(data: XdrReader, lowerV13: boolean) {
        var ret = data.readInt();

        ret = applyScale(ret, this.scale);

        if (!lowerV13 || !data.readInt()) {
            return ret;
        }

        return null;
    }

    calcBlr(blr: BlrWriter): void {
        blr.addByte(Const.blr_long);
        blr.addShort(this.scale);
    }
}

//------------------------------------------------------

export class SQLVarShort extends SQLVarInt {
    calcBlr(blr: BlrWriter): void {
        blr.addByte(Const.blr_short);
        blr.addShort(this.scale);
    }
}

//------------------------------------------------------

export class SQLVarInt64 extends SQLVarBase {
    decode(data: XdrReader, lowerV13: boolean, options?: NumericDecodeOptions) {
        const mode = options?.numericMode || Const.NUMERIC_MODE_LOSSY;
        let ret: number | string;

        if (mode === Const.NUMERIC_MODE_LOSSY) {
            ret = data.readInt64();
            ret = applyScale(ret, this.scale);
        } else {
            ret = decodeExactNumeric(data.readInt64BigInt(), this.scale, mode);
        }

        if (!lowerV13 || !data.readInt()) {
            return ret;
        }
        return null;
    }

    calcBlr(blr: BlrWriter): void {
        blr.addByte(Const.blr_int64);
        blr.addShort(this.scale);
    }
}

//------------------------------------------------------

export class SQLVarInt128 extends SQLVarBase {
    decode(data: XdrReader, lowerV13: boolean, options?: NumericDecodeOptions) {
        const mode = options?.numericMode || Const.NUMERIC_MODE_LOSSY;
        const ret = mode === Const.NUMERIC_MODE_LOSSY
            ? decodeLossyInt128(data.readInt128Signed(), this.scale)
            : decodeExactNumeric(data.readInt128Signed(), this.scale, mode);

        if (!lowerV13 || !data.readInt()) {
            return ret;
        }

        return null;
    }

    calcBlr(blr: BlrWriter): void {
        blr.addByte(Const.blr_int128);
        blr.addShort(this.scale);
    }
}

//------------------------------------------------------

export class SQLVarDecFloat16 extends SQLVarBase {
    decode(data: XdrReader, lowerV13: boolean) {
        var ret = data.readDecFloat16();

        if (!lowerV13 || !data.readInt()) {
            return ret;
        }

        return null;
    }

    calcBlr(blr: BlrWriter): void {
        blr.addByte(Const.blr_dec64);
    }
}

//------------------------------------------------------

export class SQLVarDecFloat34 extends SQLVarBase {
    decode(data: XdrReader, lowerV13: boolean) {
        var ret = data.readDecFloat34();

        if (!lowerV13 || !data.readInt()) {
            return ret;
        }

        return null;
    }

    calcBlr(blr: BlrWriter): void {
        blr.addByte(Const.blr_dec128);
    }
}

//------------------------------------------------------

export class SQLVarFloat extends SQLVarBase {
    decode(data: XdrReader, lowerV13: boolean) {
        var ret = data.readFloat();

        if (!lowerV13 || !data.readInt()) {
            return ret;
        }

        return null;
    }

    calcBlr(blr: BlrWriter): void {
        blr.addByte(Const.blr_float);
    }
}

//------------------------------------------------------

export class SQLVarDouble extends SQLVarBase {
    decode(data: XdrReader, lowerV13: boolean) {
        var ret = data.readDouble();

        if (!lowerV13 || !data.readInt()) {
            return ret;
        }

        return null;
    }

    calcBlr(blr: BlrWriter): void {
        blr.addByte(Const.blr_double);
    }
}

//------------------------------------------------------

function pad2(n: number): string {
    return n < 10 ? '0' + n : String(n);
}

function pad4(n: number): string {
    if (n >= 1000) return String(n);
    if (n >= 100) return '0' + n;
    if (n >= 10) return '00' + n;
    return '000' + n;
}

/**
 * Convert a Firebird Modified Julian Day (`ISC_DATE`, where 0 = 1858-11-17
 * and 40587 = 1970-01-01) directly to proleptic Gregorian `{ year, month, day }`
 * without passing through JavaScript `Date` (so client time zone / DST gaps
 * never affect calendar decoding, #454).
 */
export function decodeFirebirdDate(nday: number): { year: number; month: number; day: number } {
    const z = nday - DateOffset + 719468;
    const era = Math.floor(z / 146097);
    const doe = z - era * 146097;
    const yoe = Math.floor((doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365);
    let year = yoe + era * 400;
    const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
    const mp = Math.floor((5 * doy + 2) / 153);
    const day = doy - Math.floor((153 * mp + 2) / 5) + 1;
    const month = mp + (mp < 10 ? 3 : -9);
    if (month <= 2) year += 1;
    return { year, month, day };
}

/**
 * Convert a proleptic Gregorian `{ year, month, day }` directly to a Firebird
 * Modified Julian Day (`ISC_DATE`) without constructing a local `Date`.
 */
export function encodeFirebirdDate(year: number, month: number, day: number): number {
    const y = month <= 2 ? year - 1 : year;
    const era = Math.floor(y / 400);
    const yoe = y - era * 400;
    const mp = month + (month > 2 ? -3 : 9);
    const doy = Math.floor((153 * mp + 2) / 5) + day - 1;
    const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
    return era * 146097 + doe - 719468 + DateOffset;
}

/**
 * Split a Firebird `ISC_TIME` count of 100-microsecond ticks since midnight
 * into `{ hours, minutes, seconds, fractions }` (`fractions` in `0..9999`).
 */
export function decodeFirebirdTime(ticks: number): { hours: number; minutes: number; seconds: number; fractions: number } {
    const fractions = ticks % 10000;
    const totalSeconds = (ticks - fractions) / 10000;
    const seconds = totalSeconds % 60;
    const totalMinutes = (totalSeconds - seconds) / 60;
    const minutes = totalMinutes % 60;
    const hours = (totalMinutes - minutes) / 60;
    return { hours, minutes, seconds, fractions };
}

export function formatFirebirdDate(nday: number): string {
    const { year, month, day } = decodeFirebirdDate(nday);
    const yearStr = year < 0 ? '-' + pad4(-year) : pad4(year);
    return yearStr + '-' + pad2(month) + '-' + pad2(day);
}

export function formatFirebirdTime(ticks: number): string {
    const { hours, minutes, seconds, fractions } = decodeFirebirdTime(ticks);
    return pad2(hours) + ':' + pad2(minutes) + ':' + pad2(seconds) + '.' + pad4(fractions);
}

export function formatFirebirdTimeStamp(nday: number, ticks: number): string {
    return formatFirebirdDate(nday) + ' ' + formatFirebirdTime(ticks);
}

export function shouldReturnDateString(
    kind: DateStringType,
    options?: { dateStrings?: boolean | ReadonlyArray<string> } | null
): boolean {
    const ds = options && options.dateStrings;
    if (!ds) return false;
    if (ds === true) return true;
    if (Array.isArray(ds)) {
        for (let i = 0; i < ds.length; i++) {
            if (String(ds[i]).toUpperCase() === kind) return true;
        }
    }
    return false;
}

export class SQLVarDate extends SQLVarBase {
    decode(data: XdrReader, lowerV13: boolean, options?: TextEncodingOptions) {
        var ret = data.readInt();

        if (!lowerV13 || !data.readInt()) {
            if (shouldReturnDateString('DATE', options)) {
                return formatFirebirdDate(ret);
            }
            if (wantsTemporal(options)) {
                const p = decodeFirebirdDate(ret);
                return toPlainDate(p.year, p.month, p.day);
            }
            var d = new Date(0);
            d.setMilliseconds((ret - DateOffset) * TimeCoeff + d.getTimezoneOffset() * MsPerMinute);
            return d;
        }

        return null;
    }

    calcBlr(blr: BlrWriter): void {
        blr.addByte(Const.blr_sql_date);
    }
}

//------------------------------------------------------

export class SQLVarTime extends SQLVarBase {
    decode(data: XdrReader, lowerV13: boolean, options?: TextEncodingOptions) {
        var ret = data.readUInt();

        if (!lowerV13 || !data.readInt()) {
            if (shouldReturnDateString('TIME', options)) {
                return formatFirebirdTime(ret);
            }
            if (wantsTemporal(options)) {
                const t = decodeFirebirdTime(ret);
                return toPlainTime(t.hours, t.minutes, t.seconds, t.fractions);
            }
            var d = new Date(0);
            d.setMilliseconds(Math.floor(ret / 10) + d.getTimezoneOffset() * MsPerMinute);
            return d;
        }
        return null;
    }

    calcBlr(blr: BlrWriter): void {
        blr.addByte(Const.blr_sql_time);
    }
}

//------------------------------------------------------

export class SQLVarTimeStamp extends SQLVarBase {
    decode(data: XdrReader, lowerV13: boolean, options?: TextEncodingOptions) {
        var date = data.readInt();
        var time = data.readUInt();

        if (!lowerV13 || !data.readInt()) {
            if (shouldReturnDateString('TIMESTAMP', options)) {
                return formatFirebirdTimeStamp(date, time);
            }
            if (wantsTemporal(options)) {
                const p = decodeFirebirdDate(date);
                const t = decodeFirebirdTime(time);
                return toPlainDateTime(p.year, p.month, p.day, t.hours, t.minutes, t.seconds, t.fractions);
            }
            var d = new Date(0);
            d.setMilliseconds((date - DateOffset) * TimeCoeff + Math.floor(time / 10) + d.getTimezoneOffset() * MsPerMinute);
            return d;
        }

        return null;
    }

    calcBlr(blr: BlrWriter): void {
        blr.addByte(Const.blr_timestamp);
    }
}

//------------------------------------------------------

export class SQLVarTimeTz extends SQLVarBase {
    decode(data: XdrReader, lowerV13: boolean, options?: TextEncodingOptions) {
        var time = data.readUInt();
        var zone = data.readInt() & 0xffff; // an unsigned 16-bit ID, sent sign-extended

        if (!lowerV13 || !data.readInt()) {
            if (wantsTemporal(options)) {
                return zonedTimeText(time, zoneIdName(zone) || 'UTC');
            }
            // The wire value is already a UTC instant. Construct from epoch milliseconds:
            // Date's constructor is UTC-based, whereas setMilliseconds() is a *local-time*
            // setter, so rolling forward from new Date(0) across a DST boundary shifts the
            // result by the DST delta (see the regression tests in test/timezone.js).
            return new Date(Math.floor(time / 10));
        }
        return null;
    }

    calcBlr(blr: BlrWriter): void {
        blr.addByte(Const.blr_sql_time_tz);
    }
}

//------------------------------------------------------

export class SQLVarTimeTzEx extends SQLVarTimeTz {
    decode(data: XdrReader, lowerV13: boolean, options?: TextEncodingOptions) {
        var time = data.readUInt();
        var zone = data.readInt() & 0xffff; // an unsigned 16-bit ID, sent sign-extended
        var offset = data.readInt(); // ext_offset: the zone's offset in minutes

        if (!lowerV13 || !data.readInt()) {
            if (wantsTemporal(options)) {
                const name = zoneIdName(zone);
                return zonedTimeText(time, name || offsetText(offset), offset);
            }
            // The wire value is already a UTC instant. Construct from epoch milliseconds:
            // Date's constructor is UTC-based, whereas setMilliseconds() is a *local-time*
            // setter, so rolling forward from new Date(0) across a DST boundary shifts the
            // result by the DST delta (see the regression tests in test/timezone.js).
            return new Date(Math.floor(time / 10));
        }
        return null;
    }

    calcBlr(blr: BlrWriter): void {
        blr.addByte(Const.blr_ex_time_tz);
    }
}

//------------------------------------------------------

export class SQLVarTimeStampTz extends SQLVarBase {
    decode(data: XdrReader, lowerV13: boolean, options?: TextEncodingOptions) {
        var date = data.readInt();
        var time = data.readUInt();
        var zone = data.readInt() & 0xffff; // an unsigned 16-bit ID, sent sign-extended

        if (!lowerV13 || !data.readInt()) {
            if (wantsTemporal(options)) {
                return toZonedDateTime(partsToEpochNs(date, time), zoneIdName(zone));
            }
            // The wire value is already a UTC instant. Construct from epoch milliseconds:
            // Date's constructor is UTC-based, whereas setMilliseconds() is a *local-time*
            // setter, so rolling forward from new Date(0) across a DST boundary shifts the
            // result by the DST delta (see the regression tests in test/timezone.js).
            return new Date((date - DateOffset) * TimeCoeff + Math.floor(time / 10));
        }

        return null;
    }

    calcBlr(blr: BlrWriter): void {
        blr.addByte(Const.blr_timestamp_tz);
    }
}

//------------------------------------------------------

export class SQLVarTimeStampTzEx extends SQLVarTimeStampTz {
    decode(data: XdrReader, lowerV13: boolean, options?: TextEncodingOptions) {
        var date = data.readInt();
        var time = data.readUInt();
        var zone = data.readInt() & 0xffff; // an unsigned 16-bit ID, sent sign-extended
        var offset = data.readInt(); // ext_offset: the zone's offset in minutes

        if (!lowerV13 || !data.readInt()) {
            if (wantsTemporal(options)) {
                return toZonedDateTime(partsToEpochNs(date, time), zoneIdName(zone), offset);
            }
            // The wire value is already a UTC instant. Construct from epoch milliseconds:
            // Date's constructor is UTC-based, whereas setMilliseconds() is a *local-time*
            // setter, so rolling forward from new Date(0) across a DST boundary shifts the
            // result by the DST delta (see the regression tests in test/timezone.js).
            return new Date((date - DateOffset) * TimeCoeff + Math.floor(time / 10));
        }

        return null;
    }

    calcBlr(blr: BlrWriter): void {
        blr.addByte(Const.blr_ex_timestamp_tz);
    }
}

//------------------------------------------------------

export class SQLVarBoolean extends SQLVarBase {
    decode(data: XdrReader, lowerV13: boolean) {
        var ret = data.readInt();

        if (!lowerV13 || !data.readInt()) {
            return Boolean(ret);
        }
        return null;
    }

    calcBlr(blr: BlrWriter): void {
        blr.addByte(Const.blr_bool);
    }
}

//------------------------------------------------------

export type SQLParamValue =
    | SQLParamInt
    | SQLParamInt64
    | SQLParamInt128
    | SQLParamDecFloat16
    | SQLParamDecFloat34
    | SQLParamDouble
    | SQLParamString
    | SQLParamBuffer
    | SQLParamOctets
    | SQLParamQuad
    | SQLParamDate
    | SQLParamTimeTz
    | SQLParamTimeStampTz
    | SQLParamBool;

export class SQLParamInt {
    value: number | null | undefined;

    constructor(value: number | null | undefined) {
        this.value = value;
    }

    calcBlr(blr: BlrWriter): void {
        blr.addByte(Const.blr_long);
        blr.addShort(0);
    }

    encode(data: XdrWriter): void {
        if (this.value != null) {
            data.addInt(this.value);
        } else {
            data.addInt(0);
            data.addInt(1);
        }
    }
}

//------------------------------------------------------

export class SQLParamInt64 {
    value: number | bigint | null | undefined;

    constructor(value: number | bigint | null | undefined) {
        this.value = value;
    }

    calcBlr(blr: BlrWriter): void {
        blr.addByte(Const.blr_int64);
        blr.addShort(0);
    }

    encode(data: XdrWriter): void {
        if (this.value != null) {
            data.addInt64(this.value as number);
        } else {
            data.addInt64(0);
            data.addInt(1);
        }
    }
}

//------------------------------------------------------

export class SQLParamInt128 {
    value: number | string | bigint | null | undefined;

    constructor(value: number | string | bigint | null | undefined) {
        this.value = value;
    }

    calcBlr(blr: BlrWriter): void {
        blr.addByte(Const.blr_int128);
        blr.addShort(0);
    }

    encode(data: XdrWriter): void {
        if (this.value != null) {
            data.addInt128(this.value);
        } else {
            data.addInt128(0);
            data.addInt(1);
        }
    }
}

//------------------------------------------------------

const FIXED_POINT_RE = /^([+-]?)(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:[eE]([+-]?\d+))?$/;

/**
 * Convert a decimal input to the signed integer coefficient used by a
 * Firebird fixed-point wire type. Numbers are interpreted through their
 * canonical decimal string; strings and bigints never pass through Number.
 * Digits discarded by the target scale are rounded to nearest, ties away
 * from zero, matching Firebird's conversion of decimal parameter text.
 */
export function toScaledInteger(value: number | string | bigint, scale: number, bits: 16 | 32 | 64 | 128): bigint {
    if (!Number.isSafeInteger(scale)) {
        throw new TypeError('Fixed-point scale must be an integer');
    }
    if (typeof value === 'number' && !Number.isFinite(value)) {
        throw new TypeError('Fixed-point value must be finite');
    }
    if (typeof value !== 'number' && typeof value !== 'string' && typeof value !== 'bigint') {
        throw new TypeError('Fixed-point value must be a number, string, or bigint');
    }

    const text = String(value).trim();
    const match = FIXED_POINT_RE.exec(text);
    if (!match) {
        throw new TypeError('Invalid fixed-point value: ' + text);
    }

    const negative = match[1] === '-';
    const integer = match[2] || '0';
    const fraction = match[3] !== undefined ? match[3] : (match[4] || '');
    const exponent = match[5] === undefined ? 0 : Number(match[5]);
    if (!Number.isSafeInteger(exponent)) {
        throw new RangeError('Fixed-point exponent is outside the supported range: ' + match[5]);
    }

    let digits = (integer + fraction).replace(/^0+/, '') || '0';
    if (digits === '0') return 0n;

    const shift = exponent - fraction.length - scale;
    let coefficientDigits: string;
    let roundUp = false;

    if (shift >= 0) {
        // Every supported destination is at most 39 decimal digits. Avoid
        // constructing an arbitrarily large BigInt for inputs such as 1e999999.
        if (digits.length + shift > 40) {
            throw new RangeError('Fixed-point value is outside the signed ' + bits + '-bit range: ' + text);
        }
        coefficientDigits = digits + '0'.repeat(shift);
    } else {
        const discarded = -shift;
        if (discarded < digits.length) {
            const split = digits.length - discarded;
            coefficientDigits = digits.slice(0, split);
            roundUp = digits.charCodeAt(split) >= 0x35;
        } else {
            coefficientDigits = '0';
            // If discarded exceeds the number of significant digits, the
            // magnitude is below 0.1 coefficient and cannot round to one.
            roundUp = discarded === digits.length && digits.charCodeAt(0) >= 0x35;
        }
    }

    let coefficient = BigInt(coefficientDigits);
    if (roundUp) coefficient += 1n;
    if (negative) coefficient = -coefficient;

    const width = BigInt(bits);
    const min = -(1n << (width - 1n));
    const max = (1n << (width - 1n)) - 1n;
    if (coefficient < min || coefficient > max) {
        throw new RangeError('Fixed-point value is outside the signed ' + bits + '-bit range: ' + text);
    }
    return coefficient;
}

//------------------------------------------------------

export class SQLParamDecFloat16 {
    value: number | string | bigint | null | undefined;

    constructor(value: number | string | bigint | null | undefined) {
        this.value = value;
    }

    calcBlr(blr: BlrWriter): void {
        blr.addByte(Const.blr_dec64);
    }

    encode(data: XdrWriter): void {
        if (this.value != null) {
            data.addDecFloat16(this.value);
        } else {
            data.addDecFloat16(0);
            data.addInt(1);
        }
    }
}

//------------------------------------------------------

export class SQLParamDecFloat34 {
    value: number | string | bigint | null | undefined;

    constructor(value: number | string | bigint | null | undefined) {
        this.value = value;
    }

    calcBlr(blr: BlrWriter): void {
        blr.addByte(Const.blr_dec128);
    }

    encode(data: XdrWriter): void {
        if (this.value != null) {
            data.addDecFloat34(this.value);
        } else {
            data.addDecFloat34(0);
            data.addInt(1);
        }
    }
}

//------------------------------------------------------

export class SQLParamDouble {
    value: number | null | undefined;

    constructor(value: number | null | undefined) {
        this.value = value;
    }

    encode(data: XdrWriter): void {
        if (this.value != null) {
            data.addDouble(this.value);
        } else {
            data.addDouble(0);
            data.addInt(1);
        }
    }

    calcBlr(blr: BlrWriter): void {
        blr.addByte(Const.blr_double);
    }
}

//------------------------------------------------------

export class SQLParamString {
    value: string | null | undefined;

    constructor(value: string | null | undefined) {
        this.value = value;
    }

    encode(data: XdrWriter): void {
        if (this.value != null) {
            data.addText(this.value, Const.DEFAULT_ENCODING);
        } else {
            data.addInt(1);
        }
    }

    calcBlr(blr: BlrWriter): void {
        blr.addByte(Const.blr_text);
        var len = this.value ? Buffer.byteLength(this.value, Const.DEFAULT_ENCODING) : 0;
        blr.addWord(len);
    }
}

//------------------------------------------------------

export class SQLParamBuffer {
    value: Buffer | null | undefined;

    constructor(value: Buffer | null | undefined) {
        this.value = value;
    }

    encode(data: XdrWriter): void {
        if (this.value != null) {
            data.addParamBuffer(this.value);
        } else {
            data.addInt(1);
        }
    }

    calcBlr(blr: BlrWriter): void {
        blr.addByte(Const.blr_text);
        var len = this.value ? this.value.length : 0;
        blr.addWord(len);
    }
}

/** A Buffer the caller passed: binary, so OCTETS rather than connection-charset text (see isOctets). */
export class SQLParamOctets extends SQLParamBuffer {
    calcBlr(blr: BlrWriter): void {
        blr.addByte(Const.blr_text2);
        blr.addWord(CS_OCTETS);
        var len = this.value ? this.value.length : 0;
        blr.addWord(len);
    }
}

//------------------------------------------------------

/**
 * Split a JS Date into the Firebird wire representation used by
 * TIMESTAMP/DATE/TIME columns: `date` is the modified-Julian day number and
 * `time` the count of 100-microsecond units since midnight (local time).
 */
export function encodeDateTimeParts(value: Date): { date: number; time: number } {
    var ms = value.getTime() - value.getTimezoneOffset() * MsPerMinute;
    var time = ms % TimeCoeff;
    var date = (ms - time) / TimeCoeff + DateOffset;
    time *= 10;

    // check overflow (dates before the epoch)
    if (time < 0) {
        date--;
        time = TimeCoeff * 10 + time;
    }

    return { date: date, time: time };
}

/**
 * Firebird RDB$TIME_ZONE_ID for 'UTC' (64909), sign-extended as a 16-bit
 * XDR short (-627, 0xfffffd8d) matching Firebird's own xdr_short wire layout.
 */
export const UTC_TIME_ZONE_ID = 64909;
export const UTC_TIME_ZONE_WIRE = (UTC_TIME_ZONE_ID << 16) >> 16;
export const ONE_DAY_OFFSET_BASE = 1439;

/**
 * Split a JS Date into UTC modified-Julian `date` and 100-microsecond `time`
 * for `TIMESTAMP WITH TIME ZONE` / `TIME WITH TIME ZONE` wire parameters
 * (#451). Unlike `encodeDateTimeParts`, this never shifts by the client's
 * local timezone offset.
 */
export function encodeUtcDateTimeParts(value: Date): { date: number; time: number } {
    var ms = value.getTime();
    var time = ms % TimeCoeff;
    var date = (ms - time) / TimeCoeff + DateOffset;
    time *= 10;

    // check overflow (dates before 1970-01-01T00:00:00Z)
    if (time < 0) {
        date--;
        time = TimeCoeff * 10 + time;
    }

    return { date: date, time: time };
}

//------------------------------------------------------

export class SQLParamQuad {
    value: Quad | null | undefined;

    constructor(value: Quad | null | undefined) {
        this.value = value;
    }

    encode(data: XdrWriter): void {
        if (this.value != null) {
            data.addInt(this.value.high);
            data.addInt(this.value.low);
        } else {
            data.addInt(0);
            data.addInt(0);
            data.addInt(1);
        }
    }

    calcBlr(blr: BlrWriter): void {
        blr.addByte(Const.blr_quad);
        blr.addShort(0);
    }
}

//------------------------------------------------------

const ISO_WALL_DATETIME_RE = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T](\d{1,2}):(\d{1,2})(?::(\d{1,2})(?:\.(\d+))?)?)?$/;
const DMY_WALL_DATETIME_RE = /^(\d{1,2})\.(\d{1,2})\.(\d{4})(?:[ T](\d{1,2}):(\d{1,2})(?::(\d{1,2})(?:\.(\d+))?)?)?$/;
const WALL_TIME_ONLY_RE = /^(\d{1,2}):(\d{1,2})(?::(\d{1,2})(?:\.(\d+))?)?$/;

function encodeFirebirdTimeTicks(hours: number, minutes: number, seconds: number, fractionDigits?: string): number {
    const frac = fractionDigits ? Number(fractionDigits.padEnd(4, '0').slice(0, 4)) : 0;
    return ((hours * 3600 + minutes * 60 + seconds) * 10000) + frac;
}

/**
 * Convert a `Date`, epoch number, or wall-clock date/time string into Firebird
 * `{ date, time }` wire parts (`date` = Modified Julian Day, `time` =
 * 100-microsecond ticks). Zone-less strings (`'YYYY-MM-DD[ HH:MM:SS[.ffff]]'`,
 * `'DD.MM.YYYY[ HH:MM:SS[.ffff]]'`, `'HH:MM:SS[.ffff]'`) are converted
 * directly without passing through `new Date()`, preserving DST-gap wall times
 * and all four fractional second digits (#454).
 */
export function parseDateTimeParts(value: Date | string | number): { date: number; time: number } {
    if (value instanceof Date) {
        return encodeDateTimeParts(value);
    }
    if (typeof value === 'number') {
        return encodeDateTimeParts(new Date(value));
    }
    const trimmed = String(value).trim();
    const iso = ISO_WALL_DATETIME_RE.exec(trimmed);
    if (iso) {
        const date = encodeFirebirdDate(Number(iso[1]), Number(iso[2]), Number(iso[3]));
        const time = iso[4] !== undefined
            ? encodeFirebirdTimeTicks(Number(iso[4]), Number(iso[5]), Number(iso[6] || 0), iso[7])
            : 0;
        return { date, time };
    }
    const dmy = DMY_WALL_DATETIME_RE.exec(trimmed);
    if (dmy) {
        const date = encodeFirebirdDate(Number(dmy[3]), Number(dmy[2]), Number(dmy[1]));
        const time = dmy[4] !== undefined
            ? encodeFirebirdTimeTicks(Number(dmy[4]), Number(dmy[5]), Number(dmy[6] || 0), dmy[7])
            : 0;
        return { date, time };
    }
    const tm = WALL_TIME_ONLY_RE.exec(trimmed);
    if (tm) {
        const time = encodeFirebirdTimeTicks(Number(tm[1]), Number(tm[2]), Number(tm[3] || 0), tm[4]);
        return { date: DateOffset, time };
    }
    return encodeDateTimeParts(parseDate(trimmed));
}

export class SQLParamDate {
    value: Date | string | { date: number; time: number } | null | undefined;

    constructor(value: Date | string | { date: number; time: number } | null | undefined) {
        this.value = value;
    }

    encode(data: XdrWriter): void {
        if (this.value != null) {
            var parts = (this.value instanceof Date || typeof this.value === 'string')
                ? parseDateTimeParts(this.value)
                : this.value;
            data.addInt(parts.date);
            data.addUInt(parts.time);
        } else {
            data.addInt(0);
            data.addUInt(0);
            data.addInt(1);
        }
    }

    calcBlr(blr: BlrWriter): void {
        blr.addByte(Const.blr_timestamp);
    }
}

//------------------------------------------------------

export class SQLParamTimeTz {
    value: Date | { date: number; time: number } | null | undefined;
    timeZoneWire: number;

    constructor(value: Date | { date: number; time: number } | null | undefined, timeZoneWire = UTC_TIME_ZONE_WIRE) {
        this.value = value;
        this.timeZoneWire = timeZoneWire;
    }

    encode(data: XdrWriter): void {
        if (this.value != null) {
            var parts = this.value instanceof Date ? encodeUtcDateTimeParts(this.value) : this.value;
            data.addUInt(parts.time);
            data.addInt(this.timeZoneWire);
        } else {
            data.addUInt(0);
            data.addInt(0);
            data.addInt(1);
        }
    }

    calcBlr(blr: BlrWriter): void {
        blr.addByte(Const.blr_sql_time_tz);
    }
}

//------------------------------------------------------

export class SQLParamTimeStampTz {
    value: Date | { date: number; time: number } | null | undefined;
    timeZoneWire: number;

    constructor(value: Date | { date: number; time: number } | null | undefined, timeZoneWire = UTC_TIME_ZONE_WIRE) {
        this.value = value;
        this.timeZoneWire = timeZoneWire;
    }

    encode(data: XdrWriter): void {
        if (this.value != null) {
            var parts = this.value instanceof Date ? encodeUtcDateTimeParts(this.value) : this.value;
            data.addInt(parts.date);
            data.addUInt(parts.time);
            data.addInt(this.timeZoneWire);
        } else {
            data.addInt(0);
            data.addUInt(0);
            data.addInt(0);
            data.addInt(1);
        }
    }

    calcBlr(blr: BlrWriter): void {
        blr.addByte(Const.blr_timestamp_tz);
    }
}

//------------------------------------------------------

export class SQLParamBool {
    value: boolean | number | null | undefined;
    /**
     * Encode as a real BOOLEAN (blr_bool + xdr opaque byte) instead of the
     * legacy blr_short 0/1. Set when the DESCRIBED parameter type is
     * SQL_BOOLEAN: Firebird refuses smallint→BOOLEAN conversion
     * ("conversion error from string", issue #122), and conversely BOOLEAN
     * does not convert to numbers — so smallint targets keep the legacy
     * form for compatibility.
     */
    asBoolean: boolean;

    constructor(value: boolean | number | null | undefined, asBoolean = false) {
        this.value = value;
        this.asBoolean = asBoolean;
    }

    encode(data: XdrWriter): void {
        if (this.asBoolean) {
            // xdr_datum sends booleans as 1 opaque value byte + 3 pad bytes
            // (NOT a big-endian int: the value byte comes FIRST — addInt(1)
            // would decode server-side as false). Matches the batch encoder.
            data.addBuffer(Buffer.from([this.value ? 1 : 0]));
            data.addAlignment(1);
            return;
        }
        if (this.value != null) {
            data.addInt(this.value ? 1 : 0);
        } else {
            data.addInt(0);
            data.addInt(1);
        }
    }

    calcBlr(blr: BlrWriter): void {
        if (this.asBoolean) {
            blr.addByte(Const.blr_bool);
            return;
        }
        blr.addByte(Const.blr_short);
        blr.addShort(0);
    }
}
