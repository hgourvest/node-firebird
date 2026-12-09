import { describe, it, expect } from 'vitest';
import { XdrWriter, XdrReader, BlrWriter } from '../../src/wire/serialize';
import * as Xsql from '../../src/wire/xsqlvar';
import Const from '../../src/wire/const';

function reader(write: (w: XdrWriter) => void): XdrReader {
    const w = new XdrWriter();
    write(w);
    return new XdrReader(w.getData());
}

function signedInt128Reader(value: bigint): XdrReader {
    const buffer = Buffer.alloc(16);
    buffer.writeBigInt64BE(value >> 64n, 0);
    buffer.writeBigUInt64BE(value & 0xFFFFFFFFFFFFFFFFn, 8);
    return new XdrReader(buffer);
}

describe('SQLVar decoding (protocol 13+, lowerV13=false)', () => {
    it('SQLVarInt applies negative scale as a divisor', () => {
        const v = new Xsql.SQLVarInt();
        v.scale = -2;
        expect(v.decode(reader(w => w.addInt(12345)), false)).toBe(123.45);
    });

    it('SQLVarInt without scale returns the raw integer', () => {
        const v = new Xsql.SQLVarInt();
        v.scale = 0;
        expect(v.decode(reader(w => w.addInt(-7)), false)).toBe(-7);
    });

    it('SQLVarInt64 applies scale', () => {
        const v = new Xsql.SQLVarInt64();
        v.scale = -3;
        expect(v.decode(reader(w => w.addInt64(1234567)), false)).toBe(1234.567);
    });

    it('lossy mode remains the default for unsafe INT64 values', () => {
        const v = new Xsql.SQLVarInt64();
        v.scale = -4;
        expect(v.decode(reader(w => w.addInt64(9007199254740993n)), false))
            .toBe(900719925474.0992);
        expect(v.decode(reader(w => w.addInt64(9007199254740993n)), false,
            { numericMode: 'lossy' })).toBe(900719925474.0992);
    });

    it.each([
        [-9007199254740992n, 0, '-9007199254740992'],
        [-9007199254740991n, 0, -9007199254740991],
        [9007199254740991n, 0, 9007199254740991],
        [9007199254740992n, 0, '9007199254740992'],
        [-9223372036854775808n, -4, '-922337203685477.5808'],
        [9223372036854775807n, -4, '922337203685477.5807'],
        [9007199254740992n, -2, '90071992547409.92'],
        [-9007199254741000n, -4, '-900719925474.1000'],
    ])('safe mode preserves INT64 coefficient %s at scale %s', (coefficient, scale, expected) => {
        const v = new Xsql.SQLVarInt64();
        v.scale = scale;
        expect(v.decode(reader(w => w.addInt64(coefficient)), false, { numericMode: 'safe' }))
            .toBe(expected);
    });

    it('string mode returns safe INT64 values as scale-preserving strings', () => {
        const v = new Xsql.SQLVarInt64();
        v.scale = -4;
        expect(v.decode(reader(w => w.addInt64(420000n)), false, { numericMode: 'string' }))
            .toBe('42.0000');
        expect(v.decode(reader(w => w.addInt64(0n)), false, { numericMode: 'string' }))
            .toBe('0.0000');

        v.scale = 0;
        expect(v.decode(reader(w => w.addInt64(42n)), false, { numericMode: 'string' }))
            .toBe('42');
    });

    it('SQLVarInt128 returns a decimal string for values beyond MAX_SAFE_INTEGER', () => {
        const v = new Xsql.SQLVarInt128();
        v.scale = -2;
        const big = 123456789012345678901n; // > 2^53
        expect(v.decode(reader(w => w.addInt128(big)), false)).toBe('1234567890123456789.01');
    });

    it('lossy mode formats unsafe positive INT128 values for every scale shape', () => {
        const v = new Xsql.SQLVarInt128();
        const coefficient = 9007199254740992n;

        v.scale = 0;
        expect(v.decode(reader(w => w.addInt128(coefficient)), false))
            .toBe('9007199254740992');

        v.scale = -20;
        expect(v.decode(reader(w => w.addInt128(coefficient)), false,
            { numericMode: 'lossy' })).toBe('0.00009007199254740992');

        v.scale = 2;
        expect(v.decode(reader(w => w.addInt128(coefficient)), false,
            { numericMode: 'lossy' })).toBe('900719925474099200');
    });

    it('SQLVarInt128 returns a number for small values', () => {
        const v = new Xsql.SQLVarInt128();
        v.scale = -2;
        expect(v.decode(reader(w => w.addInt128(12345n)), false)).toBe(123.45);
        expect(v.decode(reader(w => w.addInt128(-12345n)), false)).toBe(-123.45);
    });

    it('lossy mode formats unsafe INT128 values symmetrically around zero', () => {
        // The unsafe-magnitude check must cover both bounds: a negative past
        // MIN_SAFE_INTEGER has to stay an exact string like its positive twin,
        // not degrade to a float.
        const v = new Xsql.SQLVarInt128();
        v.scale = 0;

        const max = (1n << 127n) - 1n;
        const min = -(1n << 127n);
        expect(v.decode(reader(w => w.addInt128(max)), false))
            .toBe('170141183460469231731687303715884105727');
        expect(v.decode(reader(w => w.addInt128(min)), false))
            .toBe('-170141183460469231731687303715884105728');

        const unsafe = BigInt(Number.MAX_SAFE_INTEGER) + 1n;
        v.scale = -2;
        expect(v.decode(reader(w => w.addInt128(unsafe)), false)).toBe('90071992547409.92');
        expect(v.decode(reader(w => w.addInt128(-unsafe)), false)).toBe('-90071992547409.92');
    });

    it('applies scales beyond the old divisor table without producing NaN', () => {
        // Scales past 15 used to index past the end of a lookup table.
        // NUMERIC(18,18) reaches 18 on INT64 and INT128 runs to 38.
        const i128 = new Xsql.SQLVarInt128();
        i128.scale = -18;
        expect(i128.decode(reader(w => w.addInt128(123n)), false)).toBe(1.23e-16);
        i128.scale = -38;
        expect(i128.decode(reader(w => w.addInt128(-1n)), false)).toBe(-1e-38);

        const i64 = new Xsql.SQLVarInt64();
        i64.scale = -18;
        expect(i64.decode(reader(w => w.addInt64(123n)), false)).toBe(1.23e-16);
    });

    it('applies positive scales as a multiplier', () => {
        // Firebird stores coefficient * 10^scale, so a positive scale scales
        // up; dividing by it was the wrong direction.
        const v = new Xsql.SQLVarInt();
        v.scale = 2;
        expect(v.decode(reader(w => w.addInt(12345)), false)).toBe(1234500);

        const i64 = new Xsql.SQLVarInt64();
        i64.scale = 3;
        expect(i64.decode(reader(w => w.addInt64(42)), false)).toBe(42000);

        const i128 = new Xsql.SQLVarInt128();
        i128.scale = 2;
        expect(i128.decode(reader(w => w.addInt128(12345n)), false)).toBe(1234500);
    });

    it('safe mode formats signed INT128 values exactly', () => {
        const v = new Xsql.SQLVarInt128();
        v.scale = -4;
        expect(v.decode(signedInt128Reader(-123456789012345678901n), false,
            { numericMode: 'safe' })).toBe('-12345678901234567.8901');

        v.scale = 0;
        expect(v.decode(signedInt128Reader(-(1n << 127n)), false,
            { numericMode: 'safe' })).toBe('-170141183460469231731687303715884105728');
        expect(v.decode(reader(w => w.addInt128((1n << 127n) - 1n)), false,
            { numericMode: 'safe' })).toBe('170141183460469231731687303715884105727');
    });

    it('string mode returns safe INT128 values as strings', () => {
        const v = new Xsql.SQLVarInt128();
        v.scale = -4;
        expect(v.decode(signedInt128Reader(-42n), false, { numericMode: 'string' }))
            .toBe('-0.0042');
    });

    it('numeric modes preserve null indicators', () => {
        const v = new Xsql.SQLVarInt64();
        v.scale = 0;
        expect(v.decode(reader(w => { w.addInt64(9223372036854775807n); w.addInt(1); }), true,
            { numericMode: 'safe' })).toBeNull();
    });

    it('SQLVarBoolean decodes to true/false', () => {
        const v = new Xsql.SQLVarBoolean();
        expect(v.decode(reader(w => w.addInt(1)), false)).toBe(true);
        expect(v.decode(reader(w => w.addInt(0)), false)).toBe(false);
    });

    it('SQLVarDouble and SQLVarFloat decode IEEE values', () => {
        const d = new Xsql.SQLVarDouble();
        expect(d.decode(reader(w => w.addDouble(2.5)), false)).toBe(2.5);
    });

    it('SQLVarText decodes CHAR(n) respecting UTF8 byte width', () => {
        const v = new Xsql.SQLVarText();
        v.subType = 0;
        v.length = 20; // CHAR(5) in UTF8 = 20 bytes on the wire
        const r = reader(w => w.addText('hello'.padEnd(20, ' '), 'utf8'));
        expect(v.decode(r, false, {})).toBe('hello');
    });

    it('SQLVarString decodes VARCHAR payloads', () => {
        const v = new Xsql.SQLVarString();
        v.subType = 0;
        const r = reader(w => w.addString('varying', 'utf8'));
        expect(v.decode(r, false, {})).toBe('varying');
    });

    it('legacy protocol (lowerV13=true) uses the trailing null flag', () => {
        const v = new Xsql.SQLVarInt();
        v.scale = 0;
        // value followed by null indicator = 1 -> NULL
        expect(v.decode(reader(w => { w.addInt(55); w.addInt(1); }), true)).toBeNull();
        // null indicator = 0 -> value
        expect(v.decode(reader(w => { w.addInt(55); w.addInt(0); }), true)).toBe(55);
    });

    it('SQLVarDate/SQLVarTimeStamp round-trip through SQLParamDate', () => {
        const date = new Date(2024, 5, 15, 12, 30, 45, 500);
        const param = new Xsql.SQLParamDate(date);
        const r = reader(w => param.encode(w));
        const v = new Xsql.SQLVarTimeStamp();
        const decoded = v.decode(r, false) as Date;
        expect(decoded).toBeInstanceOf(Date);
        expect(decoded.getTime()).toBe(date.getTime());
    });

    it('dateStrings decodes DATE, TIME, and TIMESTAMP unchanged across DST gaps and with 4 fractional digits (#454)', () => {
        const savedTz = process.env.TZ;
        try {
            for (const tz of ['Europe/Istanbul', 'America/New_York', 'UTC']) {
                process.env.TZ = tz;

                // 2015-03-29 03:30:00.0000 (spring-forward gap in Europe/Istanbul)
                const r1 = reader(w => new Xsql.SQLParamDate('2015-03-29 03:30:00').encode(w));
                expect(new Xsql.SQLVarTimeStamp().decode(r1, false, { dateStrings: true }))
                    .toBe('2015-03-29 03:30:00.0000');

                // 2024-03-10 02:30:00.0000 (spring-forward gap in America/New_York)
                const r2 = reader(w => new Xsql.SQLParamDate('2024-03-10 02:30:00').encode(w));
                expect(new Xsql.SQLVarTimeStamp().decode(r2, false, { dateStrings: true }))
                    .toBe('2024-03-10 02:30:00.0000');

                // Fourth fractional digit (100-microsecond tick precision)
                const r3 = reader(w => new Xsql.SQLParamDate('2024-06-01 12:34:56.7894').encode(w));
                expect(new Xsql.SQLVarTimeStamp().decode(r3, false, { dateStrings: true }))
                    .toBe('2024-06-01 12:34:56.7894');

                // DATE and TIME individually + selective array form
                const dParts = Xsql.parseDateTimeParts('0001-01-01');
                expect(new Xsql.SQLVarDate().decode(reader(w => w.addInt(dParts.date)), false, { dateStrings: true }))
                    .toBe('0001-01-01');
                const dMax = Xsql.parseDateTimeParts('9999-12-31');
                expect(new Xsql.SQLVarDate().decode(reader(w => w.addInt(dMax.date)), false, { dateStrings: ['DATE'] }))
                    .toBe('9999-12-31');
                expect(new Xsql.SQLVarDate().decode(reader(w => w.addInt(0)), false, { dateStrings: true }))
                    .toBe('1858-11-17');

                const tParts = Xsql.parseDateTimeParts('23:59:59.0007');
                expect(new Xsql.SQLVarTime().decode(reader(w => w.addUInt(tParts.time)), false, { dateStrings: ['TIME'] }))
                    .toBe('23:59:59.0007');

                // Non-selected types still decode to Date
                const dAsDate = new Xsql.SQLVarDate().decode(
                    reader(w => w.addInt(Xsql.encodeFirebirdDate(2024, 6, 1))),
                    false,
                    { dateStrings: ['TIMESTAMP'] }
                );
                expect(dAsDate).toBeInstanceOf(Date);
            }
        } finally {
            if (savedTz === undefined) delete process.env.TZ;
            else process.env.TZ = savedTz;
        }
    });
});

describe('SQLParam encoding', () => {
    it('SQLParamInt writes the value, or a null marker', () => {
        const r1 = reader(w => new Xsql.SQLParamInt(99).encode(w));
        expect(r1.readInt()).toBe(99);

        const r2 = reader(w => new Xsql.SQLParamInt(null).encode(w));
        expect(r2.readInt()).toBe(0); // placeholder
        expect(r2.readInt()).toBe(1); // null indicator
    });

    it('SQLParamInt64 and SQLParamInt128 encode without precision loss', () => {
        const r = reader(w => new Xsql.SQLParamInt64(Number.MAX_SAFE_INTEGER).encode(w));
        expect(r.readInt64()).toBe(Number.MAX_SAFE_INTEGER);

        const big = 170141183460469231731687303715884105n;
        const r2 = reader(w => new Xsql.SQLParamInt128(big).encode(w));
        expect(r2.readInt128()).toBe(big);
    });

    it('SQLParamBool encodes 1/0', () => {
        expect(reader(w => new Xsql.SQLParamBool(true).encode(w)).readInt()).toBe(1);
        expect(reader(w => new Xsql.SQLParamBool(false).encode(w)).readInt()).toBe(0);
    });

    it('SQLParamString writes aligned text', () => {
        const r = reader(w => new Xsql.SQLParamString('abc').encode(w));
        expect(r.readText(3, 'utf8')).toBe('abc');
    });

    it('converts canonical decimal numbers to scaled coefficients with Firebird rounding', () => {
        expect(Xsql.toScaledInteger(2.675, -2, 64)).toBe(268n);
        expect(Xsql.toScaledInteger(1.005, -2, 64)).toBe(101n);
        expect(Xsql.toScaledInteger(-2.675, -2, 64)).toBe(-268n);
        expect(Xsql.toScaledInteger(-1.005, -2, 64)).toBe(-101n);
        expect(Xsql.toScaledInteger(1.00105, -4, 64)).toBe(10011n);
        expect(Xsql.toScaledInteger(-1.00105, -4, 64)).toBe(-10011n);
    });

    it('preserves exact string and bigint fixed-point inputs', () => {
        expect(Xsql.toScaledInteger('900719925474.0992', -4, 64)).toBe(9007199254740992n);
        expect(Xsql.toScaledInteger('9223372036854775807', 0, 64)).toBe(9223372036854775807n);
        expect(Xsql.toScaledInteger('-9223372036854775808', 0, 64)).toBe(-9223372036854775808n);
        expect(Xsql.toScaledInteger(42n, -4, 64)).toBe(420000n);
        expect(Xsql.toScaledInteger('1.2345e2', -2, 64)).toBe(12345n);
        expect(Xsql.toScaledInteger('.00005', -4, 64)).toBe(1n);
        expect(Xsql.toScaledInteger('-.00005', -4, 64)).toBe(-1n);
    });

    it('supports positive scales and normalizes signed zero', () => {
        expect(Xsql.toScaledInteger('150', 2, 64)).toBe(2n);
        expect(Xsql.toScaledInteger('-150', 2, 64)).toBe(-2n);
        expect(Xsql.toScaledInteger('149', 2, 64)).toBe(1n);
        expect(Xsql.toScaledInteger(-0, -4, 64)).toBe(0n);
    });

    it('validates fixed-point input syntax, finiteness, exponents, and signed ranges', () => {
        expect(() => Xsql.toScaledInteger(Number.NaN, -2, 64)).toThrow(/finite/);
        expect(() => Xsql.toScaledInteger(Number.POSITIVE_INFINITY, -2, 64)).toThrow(/finite/);
        expect(() => Xsql.toScaledInteger(1, Number.MAX_VALUE, 64)).toThrow(/scale/);
        expect(() => Xsql.toScaledInteger('1oops', -2, 64)).toThrow(/Invalid fixed-point/);
        expect(() => Xsql.toScaledInteger('', -2, 64)).toThrow(/Invalid fixed-point/);
        expect(() => Xsql.toScaledInteger('1e999999999999999999999', -2, 64)).toThrow(/exponent/);

        expect(Xsql.toScaledInteger('327.67', -2, 16)).toBe(32767n);
        expect(Xsql.toScaledInteger('-327.68', -2, 16)).toBe(-32768n);
        expect(() => Xsql.toScaledInteger('327.675', -2, 16)).toThrow(/signed 16-bit range/);
        expect(() => Xsql.toScaledInteger('-327.685', -2, 16)).toThrow(/signed 16-bit range/);
        expect(() => Xsql.toScaledInteger('2147483648', 0, 32)).toThrow(/signed 32-bit range/);
        expect(() => Xsql.toScaledInteger('9223372036854775808', 0, 64)).toThrow(/signed 64-bit range/);
        expect(Xsql.toScaledInteger(-(1n << 127n), 0, 128)).toBe(-(1n << 127n));
        expect(Xsql.toScaledInteger((1n << 127n) - 1n, 0, 128)).toBe((1n << 127n) - 1n);
        expect(() => Xsql.toScaledInteger(1n << 127n, 0, 128)).toThrow(/signed 128-bit range/);
    });

    it('SQLParamQuad encodes blob ids', () => {
        const r = reader(w => new Xsql.SQLParamQuad({ high: 1, low: 2 }).encode(w));
        expect(r.readInt()).toBe(1);
        expect(r.readInt()).toBe(2);
    });
});

describe('SQLVar/SQLParam BLR generation', () => {
    function blrOf(item: { calcBlr(blr: BlrWriter): void }): number[] {
        const blr = new BlrWriter();
        item.calcBlr(blr);
        return Array.from(blr.buffer.slice(0, blr.pos));
    }

    it('emits the right BLR type codes', () => {
        const text = new Xsql.SQLVarText();
        text.length = 10;
        expect(blrOf(text)[0]).toBe(Const.blr_text);

        const varying = new Xsql.SQLVarString();
        varying.length = 10;
        expect(blrOf(varying)[0]).toBe(Const.blr_varying);

        const int = new Xsql.SQLVarInt();
        int.scale = 0;
        expect(blrOf(int)[0]).toBe(Const.blr_long);

        expect(blrOf(new Xsql.SQLParamInt64(1))[0]).toBe(Const.blr_int64);
        expect(blrOf(new Xsql.SQLParamInt128(1n))[0]).toBe(Const.blr_int128);
        expect(blrOf(new Xsql.SQLParamDate(new Date()))[0]).toBe(Const.blr_timestamp);
        expect(blrOf(new Xsql.SQLParamBool(true))[0]).toBe(Const.blr_short);
        expect(blrOf(new Xsql.SQLParamDouble(1.5))).toEqual([Const.blr_double]);
        // DECFLOAT BLR descriptors carry NO scale byte (#450)
        expect(blrOf(new Xsql.SQLVarDecFloat16())).toEqual([Const.blr_dec64]);
        expect(blrOf(new Xsql.SQLVarDecFloat34())).toEqual([Const.blr_dec128]);
        expect(blrOf(new Xsql.SQLParamDecFloat16('1.5'))).toEqual([Const.blr_dec64]);
        expect(blrOf(new Xsql.SQLParamDecFloat34('2.25'))).toEqual([Const.blr_dec128]);
    });

    it('SQLParamString sizes the BLR by byte length', () => {
        const p = new Xsql.SQLParamString('héllo'); // 6 bytes in UTF-8
        const blr = new BlrWriter();
        p.calcBlr(blr);
        expect(blr.buffer[0]).toBe(Const.blr_text);
        expect(blr.buffer.readUInt16LE(1)).toBe(6);
    });
});

describe('SQLVarBlob message BLR', () => {
    function blob(subType: number, scale: number): Xsql.SQLVarBlob {
        return Object.assign(new Xsql.SQLVarBlob(), { type: Const.SQL_BLOB, subType, scale, length: 8, nullable: true });
    }

    it('describes output BLOB fields as blr_blob2 (sub_type, charset) so the server registers their ids', () => {
        const blr = new BlrWriter(8);
        blob(Const.isc_blob_text, 4).calcOutputBlr(blr);
        expect([...blr.buffer.subarray(0, blr.pos)]).toEqual([Const.blr_blob2, 1, 0, 4, 0]);

        const bin = new BlrWriter(8);
        blob(0, 0).calcOutputBlr(bin);
        expect([...bin.buffer.subarray(0, bin.pos)]).toEqual([Const.blr_blob2, 0, 0, 0, 0]);
    });

    it('keeps input BLOB fields as an opaque blr_quad', () => {
        const blr = new BlrWriter(8);
        blob(Const.isc_blob_text, 4).calcBlr(blr);
        expect([...blr.buffer.subarray(0, blr.pos)]).toEqual([Const.blr_quad, 0]);
    });
});
