import { hash } from 'node:crypto';

// Keep the source partitions intact. An ambiguous ID, scene or partition
// must be rejected before the shared packer assigns a single blob address.
export function joinCatalogs(catalogs, release) {
    const [base] = catalogs;
    if (catalogs.length < 2 || !base?.source)
        throw new Error('Expected at least two regional catalogs');
    const maps = ['packages', 'files', 'pointIndex', 'pointScenes'];
    const result = { ...base, release, framing: { ...base.framing, points: 0 } };
    for (const key of maps) result[key] = Object.create(null);
    const paths = new Set();
    for (const catalog of catalogs) {
        if (
            catalog.source.buildGuid !== base.source.buildGuid ||
            catalog.source.contentHash !== base.source.contentHash
        )
            throw new Error('Regional catalogs use different game builds');
        if (
            catalog.format !== base.format ||
            catalog.version !== base.version ||
            catalog.framing?.version !== 7 ||
            catalog.framing.profile !== 'completed' ||
            catalog.navigation !== 'navigation.json' ||
            !catalog.pointScenes ||
            Object.keys(catalog.pointIndex).length !== catalog.framing.points ||
            Object.keys(catalog.pointScenes).length !== catalog.framing.points
        )
            throw new Error('Expected complete v7 catalogs with indexed points');
        for (const [id, partition] of Object.entries(catalog.pointIndex)) {
            if (
                !Object.hasOwn(catalog.files, partition) ||
                !Object.hasOwn(catalog.pointScenes, id) ||
                !Object.hasOwn(catalog.packages, catalog.pointScenes[id])
            )
                throw new Error('Unbound regional point: ' + id);
        }
        for (const key of maps) {
            for (const [name, row] of Object.entries(catalog[key])) {
                if (Object.hasOwn(result[key], name))
                    throw new Error('Overlapping ' + key + ': ' + name);
                result[key][name] = row;
            }
        }
        for (const path of Object.values(catalog.files)) {
            if (paths.has(path)) throw new Error('Duplicate partition file: ' + path);
            paths.add(path);
        }
        result.framing.points += catalog.framing.points;
    }
    return result;
}

// Project a checked v7 release onto the selected scenes without copying archives.
// Shared partitions can contain points in several scenes, so filtering only the
// package table would leave reachable tokens referring to missing packages.
export async function selectScene(source, selection, read) {
    const names = selection.split(',');
    const selected = new Set(names);
    if (
        selected.size !== names.length ||
        names.some((name) => !Object.hasOwn(source.packages, name)) ||
        !source.pointScenes ||
        !source.navigation
    )
        throw new Error('Expected an indexed scene with navigation: ' + selection);
    const packages = Object.fromEntries(
        Object.entries(source.packages).filter(([name]) => selected.has(name)),
    );
    const pointScenes = Object.fromEntries(
        Object.entries(source.pointScenes).filter(([, name]) => selected.has(name)),
    );
    const ids = Object.keys(pointScenes);
    if (new Set(Object.values(pointScenes)).size !== selected.size)
        throw new Error('Scene has no indexed points: ' + selection);
    const pointIndex = Object.fromEntries(ids.map((id) => [id, source.pointIndex[id]]));
    const files = {};
    const companions = new Map();
    const seen = new Set();
    for (const region of new Set(Object.values(pointIndex))) {
        const file = source.files[region];
        const partition = await read(file);
        const points = partition.points.filter((p) => selected.has(p.scene));
        if (partition.release !== source.release || !points.length)
            throw new Error('Mismatched point partition: ' + file);
        for (const point of points) {
            if (
                seen.has(point.id) ||
                pointIndex[point.id] !== region ||
                pointScenes[point.id] !== point.scene
            )
                throw new Error('Mismatched point index: ' + point.id);
            seen.add(point.id);
        }
        files[region] = file;
        companions.set(file, { ...partition, points });
    }
    if (seen.size !== ids.length)
        throw new Error('Incomplete scene point coverage: ' + selection);

    const navigation = await read(source.navigation);
    const routes = navigation.routes.filter(
        (r) => selected.has(r.scene) && Object.hasOwn(files, r.subregion),
    );
    const generations = Object.fromEntries(
        Object.entries(packages).map(([name, pack]) => [name, pack.generation]),
    );
    if (
        navigation.release !== source.release ||
        names.some((name) => navigation.generations[name] !== generations[name]) ||
        ids.some(
            (id) =>
                !routes.some(
                    (r) => r.scene === pointScenes[id] && r.subregion === pointIndex[id],
                ),
        )
    )
        throw new Error('Incomplete scene navigation: ' + selection);
    companions.set(source.navigation, {
        ...navigation,
        routes,
        generations,
    });
    const catalog = {
        ...source,
        packages,
        pointIndex,
        pointScenes,
        files,
        framing: { ...source.framing, points: ids.length },
    };
    // Keep saved views and opener state isolated from the parent release. The
    // new identity covers the selected metadata and original package digests,
    // independently of the delivery shard size.
    catalog.release = hash('sha256', JSON.stringify([catalog, ...companions])).slice(
        0,
        16,
    );
    for (const value of companions.values()) value.release = catalog.release;
    return { catalog, companions };
}
