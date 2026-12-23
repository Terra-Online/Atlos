/** Query the walking surface beneath a label without moving its authored X/Z. */
export function labelHeight(parts, [x, authored, z], floor, reference) {
    if (Number.isFinite(authored) && authored !== 0) return authored;

    const preferred = parts.get(floor);
    const batches = floor && preferred?.indices.length ? [preferred] : parts.values();
    let closest = Infinity;
    let best;
    const accept = (distance, y) => {
        const preferredHeight = reference === undefined ? y > best : Math.abs(y - reference) < Math.abs(best - reference);
        if (distance < closest || (distance === closest && preferredHeight)) {
            closest = distance;
            best = y;
        }
    };
    for (const { positions: p, indices } of batches) {
        for (let i = 0; i < indices.length; i += 3) {
            const a = indices[i] * 3, b = indices[i + 1] * 3, c = indices[i + 2] * 3;
            const bx = p[b] - p[a], bz = p[b + 2] - p[a + 2];
            const cx = p[c] - p[a], cz = p[c + 2] - p[a + 2];
            const det = bx * cz - bz * cx;
            if (Math.abs(det) <= 1e-8) continue;
            const dx = x - p[a], dz = z - p[a + 2];
            const u = (dx * cz - dz * cx) / det;
            const v = (bx * dz - bz * dx) / det;
            if (u >= -1e-6 && v >= -1e-6 && u + v <= 1 + 1e-6) {
                accept(0, p[a + 1] + u * (p[b + 1] - p[a + 1]) + v * (p[c + 1] - p[a + 1]));
                continue;
            }
            if (closest === 0 || reference !== undefined) continue;
            for (const [from, to] of [[a, b], [b, c], [c, a]]) {
                const vx = p[to] - p[from], vz = p[to + 2] - p[from + 2];
                const length = vx * vx + vz * vz;
                if (!length) continue;
                const t = Math.max(0, Math.min(1, ((x - p[from]) * vx + (z - p[from + 2]) * vz) / length));
                const distance = (p[from] + t * vx - x) ** 2 + (p[from + 2] + t * vz - z) ** 2;
                accept(distance, p[from + 1] + t * (p[to + 1] - p[from + 1]));
            }
        }
    }
    // A nearby authored area can sit below or above every walking surface at the label's X/Z.
    // Keep its height when the ray only finds a different storey.
    if (best === undefined) return reference ?? 0;
    return !floor && reference !== undefined && Math.abs(best - reference) > 18 ? reference : best;
}
