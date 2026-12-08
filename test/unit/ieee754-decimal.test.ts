import { describe, it, expect } from 'vitest';
import {
    encodeDecimal64,
    decodeDecimal64,
    encodeDecimal128,
    decodeDecimal128,
} from '../../src/ieee754-decimal';

// Wire-format IEEE 754-2008 DPD vectors verified directly against Firebird 4/5/6.
describe('Decimal64 (DECFLOAT 16)', () => {
    it('matches Firebird IEEE 754 DPD wire vectors', () => {
        expect(encodeDecimal64(0).toString('hex')).toBe('2238000000000000');
        expect(encodeDecimal64('1.5').toString('hex')).toBe('2234000000000015');
        expect(encodeDecimal64('123.45').toString('hex')).toBe('22300000000049c5');
        expect(encodeDecimal64('-123.45').toString('hex')).toBe('a2300000000049c5');
        expect(encodeDecimal64('-0.001').toString('hex')).toBe('a22c000000000001');
        expect(encodeDecimal64('8901234567890123').toString('hex')).toBe('6a388d4d2e7078a3');
        expect(encodeDecimal64('9999999999999999').toString('hex')).toBe('6e38ff3fcff3fcff');
        expect(encodeDecimal64('1.5E+100').toString('hex')).toBe('23c4000000000015');
    });

    it('round-trips decimal strings', () => {
        for (const v of ['999.99', '0.5', '-12345.6789', '1', '-1', '9999999999999999']) {
            expect(decodeDecimal64(encodeDecimal64(v))).toBe(v);
        }
    });

    it('round-trips plain numbers', () => {
        expect(decodeDecimal64(encodeDecimal64(42))).toBe('42');
        expect(decodeDecimal64(encodeDecimal64(-7.25))).toBe('-7.25');
    });

    it('encodes null/undefined as an all-zero buffer', () => {
        expect(encodeDecimal64(null).equals(Buffer.alloc(8))).toBe(true);
        expect(encodeDecimal64(undefined).equals(Buffer.alloc(8))).toBe(true);
    });

    it('handles NaN and infinities', () => {
        expect(Number.isNaN(decodeDecimal64(encodeDecimal64(NaN)))).toBe(true);
        expect(decodeDecimal64(encodeDecimal64(Infinity))).toBe(Infinity);
        expect(decodeDecimal64(encodeDecimal64(-Infinity))).toBe(-Infinity);
    });

    it('rejects buffers that are not 8 bytes', () => {
        expect(() => decodeDecimal64(Buffer.alloc(7))).toThrow(/8 bytes/);
        expect(() => decodeDecimal64(Buffer.alloc(16))).toThrow(/8 bytes/);
    });
});

describe('Decimal128 (DECFLOAT 34)', () => {
    it('matches Firebird IEEE 754 DPD wire vectors', () => {
        expect(encodeDecimal128(0).toString('hex')).toBe('22080000000000000000000000000000');
        expect(encodeDecimal128('2.25').toString('hex')).toBe('22078000000000000000000000000125');
        expect(encodeDecimal128('-123.45').toString('hex')).toBe('a20780000000000000000000000049c5');
        expect(encodeDecimal128('8901234567890123456789012345678901').toString('hex'))
            .toBe('6a0808d4d2e7078a395bcf049c5de08d');
        expect(encodeDecimal128('9999999999999999999999999999999999').toString('hex'))
            .toBe('6e080ff3fcff3fcff3fcff3fcff3fcff');
        expect(encodeDecimal128('2.25E+1000').toString('hex'))
            .toBe('23018000000000000000000000000125');
    });

    it('round-trips high-precision values', () => {
        for (const v of [
            '-42',
            '0.1',
            '9999999999999999999999999999999999',
            '-0.000000000000000000000000000000001',
            '12345678901234567890.123',
        ]) {
            expect(decodeDecimal128(encodeDecimal128(v))).toBe(v);
        }
    });

    it('encodes null/undefined as an all-zero buffer', () => {
        expect(encodeDecimal128(null).equals(Buffer.alloc(16))).toBe(true);
    });

    it('handles NaN and infinities', () => {
        expect(Number.isNaN(decodeDecimal128(encodeDecimal128(NaN)))).toBe(true);
        expect(decodeDecimal128(encodeDecimal128(Infinity))).toBe(Infinity);
        expect(decodeDecimal128(encodeDecimal128(-Infinity))).toBe(-Infinity);
    });

    it('rejects buffers that are not 16 bytes', () => {
        expect(() => decodeDecimal128(Buffer.alloc(8))).toThrow(/16 bytes/);
    });
});
