/**
 * IEEE 754-2008 Decimal Floating Point Support (DPD / Densely Packed Decimal)
 *
 * Firebird 4.0+ (wire protocol 16+) transmits DECFLOAT(16) (Decimal64, 8 bytes)
 * and DECFLOAT(34) (Decimal128, 16 bytes) over XDR in big-endian IEEE 754-2008
 * Densely Packed Decimal (DPD) format — matching extern/decNumber in Firebird
 * and FirebirdSQL/decimal-java (issue #450).
 */

// IEEE 754 Decimal64 constants (16 decimal digits of precision)
const DECIMAL64_DIGITS = 16;
const DECIMAL64_BIAS = 398;
const DECIMAL64_MAX_EXPONENT = 369;
const DECIMAL64_MAX_BIASED_EXPONENT = 767;
const DECIMAL64_MAX_COEFFICIENT = 9999999999999999n; // 10^16 - 1

// IEEE 754 Decimal128 constants (34 decimal digits of precision)
const DECIMAL128_DIGITS = 34;
const DECIMAL128_BIAS = 6176;
const DECIMAL128_MAX_EXPONENT = 6111;
const DECIMAL128_MAX_BIASED_EXPONENT = 12287;
const DECIMAL128_MAX_COEFFICIENT = 9999999999999999999999999999999999n; // 10^34 - 1

// Threshold (in exponent shift digits) beyond which decoded strings switch from
// plain fixed-point notation to compact scientific notation (matching Firebird).
const PLAIN_EXPONENT_LIMIT = 34;

// Special value 64-bit high-word patterns (identical in DPD and BID)
const DECIMAL64_INFINITY = 0x7800000000000000n;
const DECIMAL64_NEG_INFINITY = 0xF800000000000000n;
const DECIMAL64_NAN = 0x7C00000000000000n;
const DECIMAL64_NEG_NAN = 0xFC00000000000000n;
const DECIMAL64_SNAN = 0x7E00000000000000n;
const DECIMAL64_NEG_SNAN = 0xFE00000000000000n;

// Precomputed 3-digit (000..999) <-> 10-bit DPD declet (0..1023) lookup tables
// per IEEE 754-2008 §3.5.2 (Tables 3.5 & 3.6).
const TRIPLE_TO_DPD = new Uint16Array(1000);
const DPD_TO_TRIPLE = new Uint16Array(1024);

(function initDpdTables() {
    for (let d0 = 0; d0 < 10; d0++) {
        const x3 = (d0 >> 3) & 1, x2 = (d0 >> 2) & 1, x1 = (d0 >> 1) & 1, x0 = d0 & 1;
        for (let d1 = 0; d1 < 10; d1++) {
            const y3 = (d1 >> 3) & 1, y2 = (d1 >> 2) & 1, y1 = (d1 >> 1) & 1, y0 = d1 & 1;
            for (let d2 = 0; d2 < 10; d2++) {
                const z3 = (d2 >> 3) & 1, z2 = (d2 >> 2) & 1, z1 = (d2 >> 1) & 1, z0 = d2 & 1;
                const large = (x3 << 2) | (y3 << 1) | z3;
                let declet: number;
                switch (large) {
                    case 0: // (0,0,0): all digits < 8
                        declet = (x2 << 9) | (x1 << 8) | (x0 << 7) | (y2 << 6) | (y1 << 5) | (y0 << 4) | (z2 << 2) | (z1 << 1) | z0;
                        break;
                    case 1: // (0,0,1): d2 >= 8
                        declet = (x2 << 9) | (x1 << 8) | (x0 << 7) | (y2 << 6) | (y1 << 5) | (y0 << 4) | 0x08 | z0;
                        break;
                    case 2: // (0,1,0): d1 >= 8
                        declet = (x2 << 9) | (x1 << 8) | (x0 << 7) | (z2 << 6) | (z1 << 5) | (y0 << 4) | 0x0A | z0;
                        break;
                    case 4: // (1,0,0): d0 >= 8
                        declet = (z2 << 9) | (z1 << 8) | (x0 << 7) | (y2 << 6) | (y1 << 5) | (y0 << 4) | 0x0C | z0;
                        break;
                    case 6: // (1,1,0): d0, d1 >= 8, d2 < 8 (p6p5 = 00)
                        declet = (z2 << 9) | (z1 << 8) | (x0 << 7) | (y0 << 4) | 0x0E | z0;
                        break;
                    case 5: // (1,0,1): d0, d2 >= 8, d1 < 8 (p6p5 = 01)
                        declet = (y2 << 9) | (y1 << 8) | (x0 << 7) | 0x20 | (y0 << 4) | 0x0E | z0;
                        break;
                    case 3: // (0,1,1): d1, d2 >= 8, d0 < 8 (p6p5 = 10)
                        declet = (x2 << 9) | (x1 << 8) | (x0 << 7) | 0x40 | (y0 << 4) | 0x0E | z0;
                        break;
                    default: // 7 = (1,1,1): d0, d1, d2 >= 8 (p6p5 = 11, p9p8 = 00)
                        declet = (x0 << 7) | 0x60 | (y0 << 4) | 0x0E | z0;
                        break;
                }
                TRIPLE_TO_DPD[d0 * 100 + d1 * 10 + d2] = declet;
            }
        }
    }

    for (let p = 0; p < 1024; p++) {
        const p9 = (p >> 9) & 1, p8 = (p >> 8) & 1, p7 = (p >> 7) & 1;
        const p6 = (p >> 6) & 1, p5 = (p >> 5) & 1, p4 = (p >> 4) & 1;
        const p3 = (p >> 3) & 1, p2 = (p >> 2) & 1, p1 = (p >> 1) & 1, p0 = p & 1;
        let d0: number, d1: number, d2: number;
        if (!p3) {
            d0 = (p9 << 2) | (p8 << 1) | p7;
            d1 = (p6 << 2) | (p5 << 1) | p4;
            d2 = (p2 << 2) | (p1 << 1) | p0;
        } else {
            const mode = (p2 << 1) | p1;
            if (mode === 0) {
                d0 = (p9 << 2) | (p8 << 1) | p7;
                d1 = (p6 << 2) | (p5 << 1) | p4;
                d2 = 8 | p0;
            } else if (mode === 1) {
                d0 = (p9 << 2) | (p8 << 1) | p7;
                d1 = 8 | p4;
                d2 = (p6 << 2) | (p5 << 1) | p0;
            } else if (mode === 2) {
                d0 = 8 | p7;
                d1 = (p6 << 2) | (p5 << 1) | p4;
                d2 = (p9 << 2) | (p8 << 1) | p0;
            } else {
                const sub = (p6 << 1) | p5;
                if (sub === 0) {
                    d0 = 8 | p7;
                    d1 = 8 | p4;
                    d2 = (p9 << 2) | (p8 << 1) | p0;
                } else if (sub === 1) {
                    d0 = 8 | p7;
                    d1 = (p9 << 2) | (p8 << 1) | p4;
                    d2 = 8 | p0;
                } else if (sub === 2) {
                    d0 = (p9 << 2) | (p8 << 1) | p7;
                    d1 = 8 | p4;
                    d2 = 8 | p0;
                } else {
                    d0 = 8 | p7;
                    d1 = 8 | p4;
                    d2 = 8 | p0;
                }
            }
        }
        DPD_TO_TRIPLE[p] = d0 * 100 + d1 * 10 + d2;
    }
})();

type ParsedDecimal =
    | { kind: 'special'; highWord: bigint }
    | { kind: 'finite'; sign: bigint; coefficient: bigint; exponent: number };

function parseDecimalInput(raw: number | string | bigint): ParsedDecimal {
    if (typeof raw === 'number') {
        if (Number.isNaN(raw)) {
            return { kind: 'special', highWord: DECIMAL64_NAN };
        }
        if (!Number.isFinite(raw)) {
            return { kind: 'special', highWord: raw > 0 ? DECIMAL64_INFINITY : DECIMAL64_NEG_INFINITY };
        }
        if (Object.is(raw, -0)) {
            return { kind: 'finite', sign: 1n, coefficient: 0n, exponent: 0 };
        }
        raw = raw.toString();
    } else if (typeof raw === 'bigint') {
        return raw < 0n
            ? { kind: 'finite', sign: 1n, coefficient: -raw, exponent: 0 }
            : { kind: 'finite', sign: 0n, coefficient: raw, exponent: 0 };
    }

    const str = String(raw).trim();
    if (!str.length) {
        throw new Error('Invalid decimal value: empty string');
    }

    let sign = 0n;
    let body = str;
    if (body[0] === '-') {
        sign = 1n;
        body = body.slice(1);
    } else if (body[0] === '+') {
        body = body.slice(1);
    }

    const lower = body.toLowerCase();
    if (lower === 'infinity' || lower === 'inf') {
        return { kind: 'special', highWord: sign ? DECIMAL64_NEG_INFINITY : DECIMAL64_INFINITY };
    }
    if (lower === 'nan' || lower === 'qnan') {
        return { kind: 'special', highWord: sign ? DECIMAL64_NEG_NAN : DECIMAL64_NAN };
    }
    if (lower === 'snan') {
        return { kind: 'special', highWord: sign ? DECIMAL64_NEG_SNAN : DECIMAL64_SNAN };
    }

    const match = /^(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:[eE]([+-]?\d+))?$/.exec(body);
    if (!match) {
        throw new Error(`Invalid decimal value: "${str}"`);
    }

    const intDigits = match[1] || '';
    const fracDigits = match[2] !== undefined ? match[2] : (match[3] || '');
    const expStr = match[4];

    const digits = (intDigits + fracDigits).replace(/^0+/, '');
    const expOffset = expStr !== undefined ? Number(expStr) : 0;
    if (!Number.isSafeInteger(expOffset)) {
        throw new Error(`Exponent out of range in "${str}"`);
    }

    if (digits.length === 0) {
        return { kind: 'finite', sign, coefficient: 0n, exponent: 0 };
    }

    const coefficient = BigInt(digits);
    const exponent = expOffset - fracDigits.length;
    return { kind: 'finite', sign, coefficient, exponent };
}

/**
 * Pack the 5-bit IEEE 754-2008 DPD combination field G0..G4 from the top 2 bits
 * of the biased exponent (0..2) and the most significant decimal digit (0..9).
 */
function encodeCombination(expTop: bigint, msd: number): bigint {
    if (msd <= 7) {
        // G0 G1 = expTop, G2 G3 G4 = msd
        return (expTop << 3n) | BigInt(msd);
    }
    // msd is 8 or 9: G0 G1 = 11, G2 G3 = expTop, G4 = msd & 1
    return 0x18n | (expTop << 1n) | BigInt(msd & 1);
}

/**
 * Encode `totalDigits` (16 or 34) decimal coefficient into `{ msd, cont }`
 * where `cont` holds the `(totalDigits - 1) / 3` 10-bit DPD declets.
 */
function packDpdCoefficient(coefficient: bigint, totalDigits: number): { msd: number; cont: bigint } {
    const padded = coefficient.toString().padStart(totalDigits, '0');
    const msd = padded.charCodeAt(0) - 48;
    let cont = 0n;
    for (let i = 1; i < totalDigits; i += 3) {
        const triple =
            (padded.charCodeAt(i) - 48) * 100 +
            (padded.charCodeAt(i + 1) - 48) * 10 +
            (padded.charCodeAt(i + 2) - 48);
        cont = (cont << 10n) | BigInt(TRIPLE_TO_DPD[triple]);
    }
    return { msd, cont };
}

/**
 * Unpack `msd` (0..9) plus `decletCount` 10-bit DPD declets into a trimmed
 * decimal digit string (or `'0'` when all digits are zero).
 */
function unpackDpdCoefficient(msd: number, cont: bigint, decletCount: number): string {
    let digits = msd > 0 ? String(msd) : '';
    for (let i = decletCount - 1; i >= 0; i--) {
        const declet = Number((cont >> BigInt(i * 10)) & 0x3FFn);
        const triple = DPD_TO_TRIPLE[declet];
        const d0 = Math.floor(triple / 100);
        const d1 = Math.floor((triple % 100) / 10);
        const d2 = triple % 10;
        if (digits.length > 0) {
            digits += String(d0) + String(d1) + String(d2);
        } else if (d0 > 0) {
            digits = String(d0) + String(d1) + String(d2);
        } else if (d1 > 0) {
            digits = String(d1) + String(d2);
        } else if (d2 > 0) {
            digits = String(d2);
        }
    }
    return digits || '0';
}

function formatDecodedDecimal(sign: bigint, coeffStr: string, unbias: number): string {
    const signStr = sign ? '-' : '';
    if (coeffStr === '0') {
        return signStr + '0';
    }

    if (unbias === 0) {
        return signStr + coeffStr;
    }

    if (unbias > 0) {
        if (unbias <= PLAIN_EXPONENT_LIMIT) {
            return signStr + coeffStr + '0'.repeat(unbias);
        }
        const sciExp = unbias + coeffStr.length - 1;
        const mantissa = coeffStr.length === 1 ? coeffStr : coeffStr[0] + '.' + coeffStr.slice(1);
        return signStr + mantissa + 'E+' + sciExp;
    }

    const absExp = -unbias;
    if (absExp < coeffStr.length) {
        const split = coeffStr.length - absExp;
        return signStr + coeffStr.slice(0, split) + '.' + coeffStr.slice(split);
    }

    if (absExp <= PLAIN_EXPONENT_LIMIT) {
        return signStr + '0.' + '0'.repeat(absExp - coeffStr.length) + coeffStr;
    }

    const sciExp = unbias + coeffStr.length - 1;
    const mantissa = coeffStr.length === 1 ? coeffStr : coeffStr[0] + '.' + coeffStr.slice(1);
    return signStr + mantissa + 'E' + (sciExp >= 0 ? '+' + sciExp : String(sciExp));
}

/**
 * Encode a number to IEEE 754-2008 DPD Decimal64 format (8 bytes, big-endian).
 */
export function encodeDecimal64(value: number | string | bigint | Buffer | null | undefined): Buffer {
    if (value === null || value === undefined) {
        return Buffer.alloc(8);
    }
    if (Buffer.isBuffer(value)) {
        return value.slice(0, 8);
    }

    const parsed = parseDecimalInput(value);
    if (parsed.kind === 'special') {
        return bigIntToBuffer(parsed.highWord, 8);
    }

    let { sign, coefficient, exponent } = parsed;
    if (typeof value === 'number' && coefficient > DECIMAL64_MAX_COEFFICIENT) {
        const rounded = parseDecimalInput(Math.abs(value).toPrecision(DECIMAL64_DIGITS));
        if (rounded.kind === 'finite') {
            coefficient = rounded.coefficient;
            exponent = rounded.exponent;
        }
    }
    if (coefficient === 0n) {
        const expBig = BigInt(DECIMAL64_BIAS);
        const combo = encodeCombination((expBig >> 8n) & 0x3n, 0);
        const encoded = (sign << 63n) | (combo << 58n) | ((expBig & 0xFFn) << 50n);
        return bigIntToBuffer(encoded, 8);
    }

    while (coefficient % 10n === 0n && exponent < DECIMAL64_MAX_EXPONENT) {
        coefficient /= 10n;
        exponent++;
    }
    while (exponent > DECIMAL64_MAX_EXPONENT && coefficient * 10n <= DECIMAL64_MAX_COEFFICIENT) {
        coefficient *= 10n;
        exponent--;
    }

    if (coefficient > DECIMAL64_MAX_COEFFICIENT) {
        throw new Error(`Coefficient ${coefficient} exceeds Decimal64 maximum`);
    }

    const biasedExponent = exponent + DECIMAL64_BIAS;
    if (biasedExponent < 0 || biasedExponent > DECIMAL64_MAX_BIASED_EXPONENT) {
        throw new Error(`Exponent ${exponent} out of Decimal64 range`);
    }

    const { msd, cont } = packDpdCoefficient(coefficient, DECIMAL64_DIGITS);
    const expBig = BigInt(biasedExponent);
    const combo = encodeCombination((expBig >> 8n) & 0x3n, msd);
    const encoded = (sign << 63n) | (combo << 58n) | ((expBig & 0xFFn) << 50n) | (cont & 0x3FFFFFFFFFFFFn);
    return bigIntToBuffer(encoded, 8);
}

/**
 * Decode IEEE 754-2008 DPD Decimal64 format (8 bytes, big-endian) to a string
 * (or `Infinity` / `-Infinity` / `NaN` for IEEE special values).
 */
export function decodeDecimal64(buffer: Buffer): string | number {
    if (buffer.length !== 8) {
        throw new Error('Decimal64 buffer must be 8 bytes');
    }

    const encoded = bufferToBigInt(buffer);
    const sign = (encoded >> 63n) & 0x1n;
    const combo = (encoded >> 58n) & 0x1Fn;

    if ((combo & 0x1En) === 0x1En) {
        if ((combo & 0x1n) === 0n) {
            return sign ? -Infinity : Infinity;
        }
        return NaN;
    }

    let msd: number;
    let expTop: bigint;
    if ((combo & 0x18n) !== 0x18n) {
        expTop = (combo >> 3n) & 0x3n;
        msd = Number(combo & 0x7n);
    } else {
        expTop = (combo >> 1n) & 0x3n;
        msd = 8 + Number(combo & 0x1n);
    }

    const expLow = (encoded >> 50n) & 0xFFn;
    const biasedExponent = Number((expTop << 8n) | expLow);
    const coeffCont = encoded & 0x3FFFFFFFFFFFFn;
    const coeffStr = unpackDpdCoefficient(msd, coeffCont, 5);

    return formatDecodedDecimal(sign, coeffStr, biasedExponent - DECIMAL64_BIAS);
}

/**
 * Encode a number to IEEE 754-2008 DPD Decimal128 format (16 bytes, big-endian).
 */
export function encodeDecimal128(value: number | string | bigint | Buffer | null | undefined): Buffer {
    if (value === null || value === undefined) {
        return Buffer.alloc(16);
    }
    if (Buffer.isBuffer(value)) {
        return value.slice(0, 16);
    }

    const parsed = parseDecimalInput(value);
    if (parsed.kind === 'special') {
        const buf = Buffer.alloc(16);
        bufferWriteBigInt(buf, parsed.highWord, 0, 8);
        return buf;
    }

    let { sign, coefficient, exponent } = parsed;
    if (coefficient === 0n) {
        const expBig = BigInt(DECIMAL128_BIAS);
        const combo = encodeCombination((expBig >> 12n) & 0x3n, 0);
        const high = (sign << 63n) | (combo << 58n) | ((expBig & 0xFFFn) << 46n);
        const buf = Buffer.alloc(16);
        bufferWriteBigInt(buf, high, 0, 8);
        return buf;
    }

    while (coefficient % 10n === 0n && exponent < DECIMAL128_MAX_EXPONENT) {
        coefficient /= 10n;
        exponent++;
    }
    while (exponent > DECIMAL128_MAX_EXPONENT && coefficient * 10n <= DECIMAL128_MAX_COEFFICIENT) {
        coefficient *= 10n;
        exponent--;
    }

    if (coefficient > DECIMAL128_MAX_COEFFICIENT) {
        throw new Error(`Coefficient ${coefficient} exceeds Decimal128 maximum`);
    }

    const biasedExponent = exponent + DECIMAL128_BIAS;
    if (biasedExponent < 0 || biasedExponent > DECIMAL128_MAX_BIASED_EXPONENT) {
        throw new Error(`Exponent ${exponent} out of Decimal128 range`);
    }

    const { msd, cont } = packDpdCoefficient(coefficient, DECIMAL128_DIGITS);
    const expBig = BigInt(biasedExponent);
    const combo = encodeCombination((expBig >> 12n) & 0x3n, msd);

    const high =
        (sign << 63n) |
        (combo << 58n) |
        ((expBig & 0xFFFn) << 46n) |
        ((cont >> 64n) & 0x3FFFFFFFFFFFn);
    const low = cont & 0xFFFFFFFFFFFFFFFFn;

    const buf = Buffer.alloc(16);
    bufferWriteBigInt(buf, high, 0, 8);
    bufferWriteBigInt(buf, low, 8, 8);
    return buf;
}

/**
 * Decode IEEE 754-2008 DPD Decimal128 format (16 bytes, big-endian) to a string
 * (or `Infinity` / `-Infinity` / `NaN` for IEEE special values).
 */
export function decodeDecimal128(buffer: Buffer): string | number {
    if (buffer.length !== 16) {
        throw new Error('Decimal128 buffer must be 16 bytes');
    }

    const high = bufferToBigInt(buffer.subarray(0, 8));
    const low = bufferToBigInt(buffer.subarray(8, 16));

    const sign = (high >> 63n) & 0x1n;
    const combo = (high >> 58n) & 0x1Fn;

    if ((combo & 0x1En) === 0x1En) {
        if ((combo & 0x1n) === 0n) {
            return sign ? -Infinity : Infinity;
        }
        return NaN;
    }

    let msd: number;
    let expTop: bigint;
    if ((combo & 0x18n) !== 0x18n) {
        expTop = (combo >> 3n) & 0x3n;
        msd = Number(combo & 0x7n);
    } else {
        expTop = (combo >> 1n) & 0x3n;
        msd = 8 + Number(combo & 0x1n);
    }

    const expLow = (high >> 46n) & 0xFFFn;
    const biasedExponent = Number((expTop << 12n) | expLow);
    const coeffCont = ((high & 0x3FFFFFFFFFFFn) << 64n) | low;
    const coeffStr = unpackDpdCoefficient(msd, coeffCont, 11);

    return formatDecodedDecimal(sign, coeffStr, biasedExponent - DECIMAL128_BIAS);
}

function bigIntToBuffer(value: bigint, size: number): Buffer {
    const buf = Buffer.alloc(size);
    let val = value;
    for (let i = size - 1; i >= 0; i--) {
        buf[i] = Number(val & 0xFFn);
        val >>= 8n;
    }
    return buf;
}

function bufferToBigInt(buffer: Buffer): bigint {
    let result = 0n;
    for (let i = 0; i < buffer.length; i++) {
        result = (result << 8n) | BigInt(buffer[i]);
    }
    return result;
}

function bufferWriteBigInt(buffer: Buffer, value: bigint, offset: number, size: number): void {
    let val = value;
    for (let i = offset + size - 1; i >= offset; i--) {
        buffer[i] = Number(val & 0xFFn);
        val >>= 8n;
    }
}
