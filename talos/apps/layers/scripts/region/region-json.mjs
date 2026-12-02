export function stringifyRegionJson(data) {
    const rotorAngles = new WeakSet();
    return JSON.stringify(data, function (key, value) {
        if (key === 'landmark' && Array.isArray(value?.rotors)) {
            for (const { motion } of value.rotors) {
                if (Array.isArray(motion?.angles)) rotorAngles.add(motion.angles);
            }
        }
        if (typeof value !== 'number' || !Number.isFinite(value) || Number.isInteger(value)) return value;
        const rounded = Math.round(value * 1000) / 1000;
        // Keep valid rotor angles within the landmark loader's range after rounding.
        if (Math.abs(value) <= Math.PI && Math.abs(rounded) > Math.PI && rotorAngles.has(this)) {
            return Math.sign(value) * 3.141;
        }
        return Object.is(rounded, -0) ? 0 : rounded;
    });
}
