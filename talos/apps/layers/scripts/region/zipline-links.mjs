export function ziplineLinks(files) {
    const poles = new Map();
    for (const [, file] of files) for (const row of file.interactives ?? []) {
        if (row.entityDataIdKey !== 'int_simple_travel_pole_wrdg') continue;
        const id = String(row.levelLogicId);
        const { x, y, z } = row.position;
        const position = [x, y, z];
        const targets = row.properties?.find(({ key }) => key === 'target_list')?.value;
        if (poles.has(id) || !position.every(Number.isFinite) || targets?.type !== 14 || !targets.valueArray?.length) {
            throw new Error('Invalid zipline placement ' + id);
        }
        poles.set(id, { position, targets: new Set(targets.valueArray.map(({ valueBit64 }) => String(valueBit64))) });
    }

    const links = [];
    for (const [id, pole] of poles) for (const target of pole.targets) {
        const other = poles.get(target);
        if (target === id || !other?.targets.has(id)) {
            throw new Error('Invalid reciprocal zipline pair ' + id + ':' + target);
        }
        // Each endpoint lists the other. Emit one stroke per authored pair.
        if (id < target) links.push({ id: `zipline:${id}:${target}`, positions: [pole.position, other.position] });
    }
    return links;
}
