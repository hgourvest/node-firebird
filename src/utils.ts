import messagesJson from './firebird.msg.json';
import { temporalKind, temporalText } from './temporal';
import Const from './wire/const';
import type { FbStatusItem } from './callback';

const MessagesError = messagesJson as Record<string, string>;

/** Resolve the address used for Firebird's auxiliary event connection. */
export function resolveEventHost(options: { host?: string; eventHost?: string }, advertisedHost: string): string {
    if (options.eventHost) return options.eventHost;
    if (advertisedHost === '0.0.0.0' || advertisedHost === '::') return options.host || Const.DEFAULT_HOST;
    return advertisedHost;
}

/**
 * Parse date from string
 */
export const parseDate = (str: string): Date => {
    const self = str.trim();
    const arr = self.indexOf(' ') === -1 ? self.split('T') : self.split(' ');
    let index = arr[0].indexOf(':');
    const length = arr[0].length;

    if (index !== -1) {
        const tmp = arr[1];
        arr[1] = arr[0];
        arr[0] = tmp;
    }

    if (arr[0] === undefined) {
        arr[0] = '';
    }

    const noTime = arr[1] === undefined || arr[1].length === 0;

    for (let i = 0; i < length; i++) {
        const c = arr[0].charCodeAt(i);
        if (c > 47 && c < 58) {
            continue;
        }
        if (c === 45 || c === 46) {
            continue;
        }
        if (noTime) {
            return new Date(self);
        }
    }

    if (arr[1] === undefined) {
        arr[1] = '00:00:00';
    }

    const firstDay = arr[0].indexOf('-') === -1;

    const date = (arr[0] || '').split(firstDay ? '.' : '-');
    const time = (arr[1] || '').split(':');

    if (date.length < 4 && time.length < 2) {
        return new Date(self);
    }

    index = (time[2] || '').indexOf('.');

    // milliseconds (right-pad / truncate fractional seconds to 3 digits so
    // '.5' -> 500ms and '.7894' -> 789ms instead of 5ms / 7894ms)
    if (index !== -1) {
        const frac = time[2].substring(index + 1).replace(/\D.*$/, '');
        time[3] = frac ? frac.padEnd(3, '0').slice(0, 3) : '0';
        time[2] = time[2].substring(0, index);
    } else {
        time[3] = '0';
    }

    const parsed = [
        parseInt(date[firstDay ? 2 : 0], 10), // year
        parseInt(date[1], 10), // month
        parseInt(date[firstDay ? 0 : 2], 10), // day
        parseInt(time[0], 10), // hours
        parseInt(time[1], 10), // minutes
        parseInt(time[2], 10), // seconds
        parseInt(time[3], 10) // miliseconds
    ];

    const def = new Date();

    for (let i = 0; i < parsed.length; i++) {
        if (isNaN(parsed[i])) {
            parsed[i] = 0;
        }

        const value = parsed[i];
        if (value !== 0) {
            continue;
        }

        switch (i) {
            case 0:
                if (value <= 0) {
                    parsed[i] = def.getFullYear();
                }
                break;
            case 1:
                if (value <= 0) {
                    parsed[i] = def.getMonth() + 1;
                }
                break;
            case 2:
                if (value <= 0) {
                    parsed[i] = def.getDate();
                }
                break;
        }
    }

    return new Date(parsed[0], parsed[1] - 1, parsed[2], parsed[3], parsed[4], parsed[5], parsed[6]);
}

/**
 * Get Error Message per gdscode
 */
/**
 * Turn a failed executeBatch completion into the all-or-nothing error
 * shape shared by database.executeBatch and batchStream: the first
 * record's own error (or a synthesized summary), with the full
 * completion attached as err.batchCompletion.
 */
export const batchResultToError = (result: { errors: { error: any }[]; errorRecordNumbers: number[] }): any => {
    const first = result.errors.length ? result.errors[0] : null;
    const err: any = first
        ? first.error
        : new Error('Batch failed for record(s) ' + result.errorRecordNumbers.join(', '));
    err.batchCompletion = result;
    return err;
};

/** Whether the bundled message table has a text for this gdscode. */
export const hasMessage = (gdscode: number): boolean => MessagesError[gdscode] !== undefined;

export const lookupMessages = (status: FbStatusItem[]): string => {
    const messages = status.map((item) => {
        let text = MessagesError[item.gdscode];
        if (text === undefined) {
            // A code newer than the bundled table (scripts/generate-messages.mjs):
            // still name it, with its parameters, so it can be looked up.
            return 'Unknown error ' + item.gdscode +
                (item.params !== undefined && item.params.length ? ': ' + item.params.join(', ') : '');
        }
        if (item.params !== undefined) {
            item.params.forEach((param, i) => {
                text = text.replace('@' + (i + 1), param);
            });
        }
        return text;
    });
    return messages.join(', ');
}

/**
 * Escape value
 * @param value value to escape
 * @param protocolVersion optional, default: PROTOCOL_VERSION13
 */
export const escape = function(value: any, protocolVersion?: number): string {

    if (value === null || value === undefined)
        return 'NULL';

    switch (typeof(value)) {
        case 'boolean':
            if ((protocolVersion || Const.PROTOCOL_VERSION13) >= Const.PROTOCOL_VERSION13)
                return value ? 'true' : 'false';
            else
                return value ? '1' : '0';
        case 'number':
            return value.toString();
        case 'string':
            // Firebird string literals have NO backslash escapes — only the
            // quote is doubled. Doubling backslashes corrupted the data
            // (issue #156: '\' arrived as '\\').
            return "'" + value.replace(/'/g, "''") + "'";
    }

    if (value instanceof Date)
        return "'" + value.getFullYear() + '-' + (value.getMonth()+1).toString().padStart(2, '0') + '-' + value.getDate().toString().padStart(2, '0') + ' ' + value.getHours().toString().padStart(2, '0') + ':' + value.getMinutes().toString().padStart(2, '0') + ':' + value.getSeconds().toString().padStart(2, '0') + '.' + value.getMilliseconds().toString().padStart(3, '0') + "'";

    const kind = temporalKind(value);
    if (kind) {
        // the zone is kept for an Instant (UTC) or ZonedDateTime; the literal
        // converts to whatever type the context needs
        const target = kind === 'Instant' || kind === 'ZonedDateTime' ? 'TIMESTAMP_TZ'
            : kind === 'PlainDate' ? 'DATE' : kind === 'PlainTime' ? 'TIME' : 'TIMESTAMP';
        return "'" + temporalText(value, kind, target) + "'";
    }

    throw new Error('Escape supports only primitive values.');
};

export function noop(): void {}

/**
 * Transaction options only the wire backend can put in a TPB; the native and
 * WASM drivers have no way to express them.
 */
export function wireOnlyTransactionOptions(options: unknown): string[] {
    if (!options || typeof options !== 'object' || Array.isArray(options)) return [];
    const o = options as { snapshotNumber?: unknown; autoReleaseTempBlobId?: unknown; reserving?: unknown[] };
    const names: string[] = [];
    if (o.snapshotNumber != null) names.push('snapshotNumber');
    if (o.autoReleaseTempBlobId) names.push('autoReleaseTempBlobId');
    if (o.reserving && o.reserving.length) names.push('reserving');
    return names;
}

/**
 * Build the isc_dpb_search_path value from the defaultSchema / searchPath
 * options (Firebird 6.0 / protocol 20+). There is no "default schema" DPB
 * tag in Firebird: CURRENT_SCHEMA is simply the first existing schema of
 * the search path, so defaultSchema is implemented by putting it at the
 * front of the list. When only defaultSchema is given, PUBLIC is kept as a
 * fallback so unqualified names outside the new schema still resolve (the
 * server always appends SYSTEM itself). Returns null when neither option
 * is set.
 */
export function buildSchemaSearchPath(options: { searchPath?: string | string[]; defaultSchema?: string }): string | null {
    let list: string[] = [];
    if (options.searchPath) {
        list = Array.isArray(options.searchPath)
            ? options.searchPath.slice()
            : String(options.searchPath).split(',').map(function(s: string) { return s.trim(); }).filter(Boolean);
    }
    const def = options.defaultSchema;
    if (def) {
        if (list.length === 0) {
            // defaultSchema alone: keep PUBLIC as a fallback after it
            list = def === 'PUBLIC' ? ['PUBLIC'] : [def, 'PUBLIC'];
        } else {
            // explicit searchPath: respect it, just move defaultSchema first
            list = [def].concat(list.filter(function(s) { return s !== def; }));
        }
    }
    return list.length ? list.join(',') : null;
}

/**
 * `db.resetSession()` for the backends that cannot read fb_info_features
 * (native, WASM): run ALTER SESSION RESET, and treat the parser rejecting it
 * (Firebird 3 and older: "Token unknown") as "no session reset", remembered
 * on the object so later calls send nothing.
 */
export function resetSessionByQuery(
    db: { _noSessionReset?: boolean; query(sql: string, params: any[], cb: (err?: any) => void): any },
    callback?: (err?: any, reset?: boolean) => void
): void {
    if (db._noSessionReset) {
        if (callback) callback(undefined, false);
        return;
    }
    db.query('ALTER SESSION RESET', [], function(err?: any) {
        if (err && (err.gdscode === 335544634 || /token unknown/i.test(String(err.message)))) {
            db._noSessionReset = true;
            if (callback) callback(undefined, false);
            return;
        }
        if (callback) {
            if (err) callback(err);
            else callback(undefined, true);
        }
    });
}
