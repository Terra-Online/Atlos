export function stringifyDialJson(data) {
    return JSON.stringify(data, (_, value) => {
        if (typeof value !== 'number' || !Number.isFinite(value) || Number.isInteger(value)) return value;
        const text = String(value);
        const decimal = text.indexOf('.');
        if (!/[eE]/.test(text) && (decimal < 0 || text.length - decimal - 1 <= 6)) return value;
        const rounded = Math.round(value * 1e6) / 1e6;
        return Object.is(rounded, -0) ? 0 : rounded;
    });
}
