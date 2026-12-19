import { hash } from 'node:crypto';

// Project a checked v7 release onto one scene without copying its large archives.
// Shared partitions can contain points in several scenes, so filtering only the
// package table would leave reachable tokens referring to missing packages.
export async function selectScene(source, scene, read) {
    if (
        !Object.hasOwn(source.packages, scene) ||
        !source.pointScenes ||
        !source.navigation
    )
        throw new Error('Expected an indexed scene with navigation: ' + scene);
    const pack = source.packages[scene];
    const pointScenes = Object.fromEntries(
        Object.entries(source.pointScenes).filter(([, name]) => name === scene),
    );
    const ids = Object.keys(pointScenes);
    if (!ids.length) throw new Error('Scene has no indexed points: ' + scene);
    const pointIndex = Object.fromEntries(
        ids.map((id) => [id, source.pointIndex[id]]),
    );
    const files = {};
    const companions = new Map();
    const seen = new Set();
    for (const region of new Set(Object.values(pointIndex))) {
        const file = source.files[region];
        const partition = await read(file);
        const points = partition.points.filter((p) => p.scene === scene);
        if (partition.release !== source.release || !points.length)
            throw new Error('Mismatched point partition: ' + file);
        for (const point of points) {
            if (seen.has(point.id) || pointIndex[point.id] !== region)
                throw new Error('Mismatched point index: ' + point.id);
            seen.add(point.id);
        }
        files[region] = file;
        companions.set(file, { ...partition, points });
    }
    if (seen.size !== ids.length)
        throw new Error('Incomplete scene point coverage: ' + scene);

    const navigation = await read(source.navigation);
    const routes = navigation.routes.filter(
        (r) => r.scene === scene && Object.hasOwn(files, r.subregion),
    );
    if (
        navigation.release !== source.release ||
        navigation.generations[scene] !== pack.generation ||
        Object.keys(files).some(
            (key) => !routes.some((r) => r.subregion === key),
        )
    )
        throw new Error('Incomplete scene navigation: ' + scene);
    companions.set(source.navigation, {
        ...navigation,
        routes,
        generations: { [scene]: pack.generation },
    });
    const catalog = {
        ...source,
        packages: { [scene]: pack },
        pointIndex,
        pointScenes,
        files,
        framing: { ...source.framing, points: ids.length },
    };
    // Keep saved views and opener state isolated from the parent release. The
    // new identity covers the selected metadata and original package digests,
    // independently of the delivery shard size.
    catalog.release = hash(
        'sha256',
        JSON.stringify([catalog, ...companions]),
    ).slice(0, 16);
    for (const value of companions.values()) value.release = catalog.release;
    return { catalog, companions };
}
