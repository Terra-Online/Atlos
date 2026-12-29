const float = new Float32Array(1);
const uint = new Uint32Array(float.buffer);

// Round the discarded bits to nearest, choosing the even result at a tie.
function roundRight(bits, shift) {
    const retained = bits >>> shift;
    const midpoint = 1 << (shift - 1);
    const discarded = bits & ((1 << shift) - 1);
    return retained + Number(discarded > midpoint || (discarded === midpoint && (retained & 1) !== 0));
}

export function float32ToHalfBits(value) {
    float[0] = value;
    const bits = uint[0];
    const sign = (bits >>> 16) & 0x8000;
    const exponent = (bits >>> 23) & 0xff;
    const fraction = bits & 0x7fffff;
    if (exponent === 0xff) return sign | (fraction ? 0x7e00 : 0x7c00);
    if (exponent > 142) return sign | 0x7c00;
    if (exponent < 102) return sign;
    if (exponent < 113) return sign | roundRight(0x800000 | fraction, 126 - exponent);
    // Addition carries a rounded fraction into the exponent, including overflow.
    return sign | (((exponent - 112) << 10) + roundRight(fraction, 13));
}

export function halfBitsToFloat32Bits(bits) {
    const sign = (bits & 0x8000) << 16;
    const exponent = (bits >>> 10) & 0x1f;
    const fraction = bits & 0x3ff;
    if (exponent === 0x1f) return (sign | 0x7f800000 | (fraction << 13)) >>> 0;
    if (exponent !== 0) return (sign | ((exponent + 112) << 23) | (fraction << 13)) >>> 0;
    if (fraction === 0) return sign >>> 0;
    // Normalize the leading one of a half subnormal into the implicit bit.
    const shift = Math.clz32(fraction) - 21;
    return (sign | ((113 - shift) << 23) | (((fraction << shift) & 0x3ff) << 13)) >>> 0;
}
