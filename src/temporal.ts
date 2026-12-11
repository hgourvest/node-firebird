/***************************************
 *
 *   Temporal parameters
 *
 ***************************************/

/*
 * Temporal values (Node 26 global, or a polyfill) are recognised by their
 * Symbol.toStringTag ('Temporal.PlainDate', ...), so no global is needed and
 * polyfill objects work too.
 *
 * What each value means for each Firebird type, on every backend:
 *
 *                      DATE / TIME / TIMESTAMP     ... WITH TIME ZONE
 *   PlainDate          its date                    that date, in the session time zone
 *   PlainTime          its time (TIME only)        that time, in the session time zone
 *   PlainDateTime      its date and time           that wall time, in the session time zone
 *   ZonedDateTime      its wall-clock date/time    the instant, in its own time zone
 *   Instant            local wall clock, as Date   the instant, in UTC
 *
 * A PlainTime has no date, so it is refused for DATE and TIMESTAMP; a
 * PlainDate has no time, so it is refused for TIME. Any other column type
 * receives the value's text.
 */

import { offsetText } from './time-zones';

export type TemporalKind = 'PlainDate' | 'PlainTime' | 'PlainDateTime' | 'Instant' | 'ZonedDateTime';

/** The Firebird type family a parameter is sent as. */
export type TemporalTarget = 'DATE' | 'TIME' | 'TIMESTAMP' | 'TIME_TZ' | 'TIMESTAMP_TZ' | 'OTHER';

const KINDS: Record<string, TemporalKind> = {
    'Temporal.PlainDate': 'PlainDate',
    'Temporal.PlainTime': 'PlainTime',
    'Temporal.PlainDateTime': 'PlainDateTime',
    'Temporal.Instant': 'Instant',
    'Temporal.ZonedDateTime': 'ZonedDateTime',
};

/** The kind of a supported Temporal value, or null for anything else. */
export function temporalKind(value: unknown): TemporalKind | null {
    if (value === null || typeof value !== 'object') return null;
    const tag = (value as any)[Symbol.toStringTag];
    return typeof tag === 'string' ? (KINDS[tag] || null) : null;
}

/** True for any Temporal object, Duration and PlainYearMonth included. */
export function isTemporalObject(value: unknown): boolean {
    if (value === null || typeof value !== 'object') return false;
    const tag = (value as any)[Symbol.toStringTag];
    return typeof tag === 'string' && tag.startsWith('Temporal.');
}

/**
 * Wall-clock fields of a Temporal value. `ticks` is the fraction of a second
 * in Firebird's unit, 100 microseconds (0..9999), truncated. A field the
 * value does not have is undefined.
 */
export interface WallFields {
    year?: number;
    month?: number;
    day?: number;
    hour?: number;
    minute?: number;
    second?: number;
    millisecond?: number;
    ticks?: number;
}

function localTimeZone(): string {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
}

export function wallFields(value: any, kind: TemporalKind): WallFields {
    // an Instant has no wall clock: read it in the process time zone, as a Date is
    const v = kind === 'Instant' ? value.toZonedDateTimeISO(localTimeZone()) : value;
    const out: WallFields = {};
    if (kind !== 'PlainTime') {
        out.year = v.year;
        out.month = v.month;
        out.day = v.day;
    }
    if (kind !== 'PlainDate') {
        out.hour = v.hour;
        out.minute = v.minute;
        out.second = v.second;
        out.millisecond = v.millisecond;
        out.ticks = v.millisecond * 10 + Math.floor(v.microsecond / 100);
    }
    return out;
}

function pad(n: number, width = 2): string {
    const s = String(Math.abs(n)).padStart(width, '0');
    return n < 0 ? '-' + s : s;
}

function dateText(f: WallFields): string {
    return pad(f.year!, 4) + '-' + pad(f.month!) + '-' + pad(f.day!);
}

function timeText(f: WallFields): string {
    return pad(f.hour!) + ':' + pad(f.minute!) + ':' + pad(f.second!) + '.' + pad(f.ticks!, 4);
}

/** UTC wall fields of an Instant (or of a ZonedDateTime's instant). */
function utcFields(value: any): WallFields {
    return wallFields(value.toZonedDateTimeISO('UTC'), 'ZonedDateTime');
}

function refuse(kind: TemporalKind, target: TemporalTarget): never {
    throw new TypeError('Temporal.' + kind + ' cannot be sent as a ' + target.replace('_TZ', ' WITH TIME ZONE') + ' parameter');
}

/** Throw when the value lacks a part the target type needs. */
export function checkTemporalTarget(kind: TemporalKind, target: TemporalTarget): void {
    if (kind === 'PlainTime' && (target === 'DATE' || target === 'TIMESTAMP' || target === 'TIMESTAMP_TZ')) refuse(kind, target);
    if (kind === 'PlainDate' && (target === 'TIME' || target === 'TIME_TZ')) refuse(kind, target);
}

/**
 * The value as a Firebird literal for the target type: what the server
 * parses when the value is sent as text. A zone is written only for a
 * WITH TIME ZONE target, and only for a ZonedDateTime (its own zone) or an
 * Instant (UTC); plain values get no zone, so the server applies the
 * session time zone.
 */
export function temporalText(value: any, kind: TemporalKind, target: TemporalTarget): string {
    checkTemporalTarget(kind, target);
    if (target === 'OTHER') return value.toString();
    if (target === 'TIME_TZ' || target === 'TIMESTAMP_TZ') {
        let f: WallFields;
        let zone = '';
        if (kind === 'Instant') {
            f = utcFields(value);
            zone = ' UTC';
        } else if (kind === 'ZonedDateTime') {
            f = wallFields(value, kind);
            zone = ' ' + value.timeZoneId;
        } else {
            f = wallFields(value, kind);
        }
        if (target === 'TIME_TZ') return timeText(f) + zone;
        return dateText(f) + (f.hour === undefined ? '' : ' ' + timeText(f)) + zone;
    }
    const f = wallFields(value, kind);
    if (target === 'DATE') return dateText(f);
    if (target === 'TIME') return timeText(f);
    return dateText(f) + ' ' + (f.hour === undefined ? '00:00:00.0000' : timeText(f));
}

/**
 * Firebird { date, time } parts of the instant of an Instant or
 * ZonedDateTime in UTC: `date` is the Modified Julian Day, `time` 100 µs
 * ticks since midnight. Exact to 100 µs, unlike a Date.
 */
export function utcParts(value: any): { date: number; time: number } {
    const ns: bigint = value.epochNanoseconds;
    const tick = 100000n;
    const ticksPerDay = 864000000n;
    let ticks = ns / tick;
    if (ns < 0n && ns % tick !== 0n) ticks -= 1n; // floor
    let days = ticks / ticksPerDay;
    let rest = ticks % ticksPerDay;
    if (rest < 0n) {
        rest += ticksPerDay;
        days -= 1n;
    }
    return { date: 40587 + Number(days), time: Number(rest) }; // 40587 = MJD of 1970-01-01
}

/** A local-time Date with the value's wall clock (for APIs that take a Date). */
export function wallDate(value: any, kind: TemporalKind): Date {
    const f = wallFields(value, kind);
    const d = new Date(0);
    if (f.year !== undefined) d.setFullYear(f.year, f.month! - 1, f.day!);
    else d.setFullYear(1970, 0, 1);
    d.setHours(f.hour || 0, f.minute || 0, f.second || 0, f.millisecond || 0);
    return d;
}

/***************************************
 *
 *   Temporal results (the `temporal` option)
 *
 ***************************************/

/*
 * With `temporal: true`, DATE, TIME and TIMESTAMP columns come back as
 * Temporal.PlainDate, PlainTime and PlainDateTime (exact to Firebird's
 * 100 µs), and TIMESTAMP WITH TIME ZONE as a ZonedDateTime in the value's own
 * zone. Temporal has no zoned time-of-day, so TIME WITH TIME ZONE comes back
 * as Firebird writes it: '12:34:56.7890 Europe/Bucharest'. A type listed in
 * `dateStrings` stays a string.
 */

/** True when results should be Temporal objects. */
export function wantsTemporal(options: { temporal?: boolean } | null | undefined): boolean {
    return Boolean(options && options.temporal === true);
}

/** The error to report when results should be Temporal but there is no Temporal, else null. */
export function temporalUnavailable(options: { temporal?: boolean } | null | undefined): Error | null {
    if (!wantsTemporal(options) || (globalThis as any).Temporal) return null;
    return new Error(TEMPORAL_MISSING);
}

const TEMPORAL_MISSING = 'The temporal option needs Temporal: Node.js 26 or later, or a polyfill installed as globalThis.Temporal';

/** The Temporal namespace, or an error naming the option. */
export function requireTemporal(): any {
    const T = (globalThis as any).Temporal;
    if (!T) {
        throw new Error(TEMPORAL_MISSING);
    }
    return T;
}

/** Split 100 µs ticks of a second (0..9999) into Temporal's fields. */
function fractionFields(ticks: number): { millisecond: number; microsecond: number } {
    return { millisecond: Math.floor(ticks / 10), microsecond: (ticks % 10) * 100 };
}

export function toPlainDate(year: number, month: number, day: number): any {
    return new (requireTemporal().PlainDate)(year, month, day);
}

export function toPlainTime(hour: number, minute: number, second: number, ticks: number): any {
    const f = fractionFields(ticks);
    return new (requireTemporal().PlainTime)(hour, minute, second, f.millisecond, f.microsecond);
}

export function toPlainDateTime(
    year: number, month: number, day: number,
    hour: number, minute: number, second: number, ticks: number
): any {
    const f = fractionFields(ticks);
    return new (requireTemporal().PlainDateTime)(year, month, day, hour, minute, second, f.millisecond, f.microsecond);
}

const NS_PER_TICK = 100000n;
const TICKS_PER_DAY = 864000000;

/** Epoch nanoseconds of Firebird UTC { date (MJD), time (ticks) } parts. */
export function partsToEpochNs(date: number, time: number): bigint {
    return (BigInt(date - 40587) * BigInt(TICKS_PER_DAY) + BigInt(time)) * NS_PER_TICK;
}

/**
 * A ZonedDateTime of the instant in `zone`. A zone Temporal does not know
 * falls back to the fixed offset when the server sent one, else UTC.
 */
export function toZonedDateTime(epochNs: bigint, zone: string | null, offsetMinutes?: number | null): any {
    const instant = requireTemporal().Instant.fromEpochNanoseconds(epochNs);
    if (zone) {
        try {
            return instant.toZonedDateTimeISO(zone);
        } catch {
            // not in this runtime's time zone data
        }
    }
    return instant.toZonedDateTimeISO(offsetMinutes == null ? 'UTC' : offsetText(offsetMinutes));
}

/** Offset in minutes of `zone` on 2020-01-01, the date Firebird uses for TIME WITH TIME ZONE. */
function baseDateOffset(zone: string): number {
    try {
        const zdt = requireTemporal().Instant.fromEpochMilliseconds(Date.UTC(2020, 0, 1)).toZonedDateTimeISO(zone);
        return Math.round(zdt.offsetNanoseconds / 60e9);
    } catch {
        return 0;
    }
}

/**
 * TIME WITH TIME ZONE as Firebird writes it ('12:34:56.7890 Europe/Bucharest')
 * from its UTC time of day in ticks. The offset is the server's when it sent
 * one, else the zone's on 2020-01-01.
 */
export function zonedTimeText(utcTicks: number, zone: string, offsetMinutes?: number | null): string {
    const offset = offsetMinutes == null ? baseDateOffset(zone) : offsetMinutes;
    let wall = (utcTicks + offset * 600000) % TICKS_PER_DAY;
    if (wall < 0) wall += TICKS_PER_DAY;
    const totalSeconds = Math.floor(wall / 10000);
    return pad(Math.floor(totalSeconds / 3600)) + ':' + pad(Math.floor(totalSeconds / 60) % 60) + ':' +
        pad(totalSeconds % 60) + '.' + pad(wall % 10000, 4) + ' ' + zone;
}
