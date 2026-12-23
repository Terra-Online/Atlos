const retentionMs = 14 * 24 * 60 * 60 * 1000;

export const managedPrefixes = [
    'assets/', 'intel/assets/', 'me/assets/', 'layer/assets/', 'layer/regions/', 'layer/dial/',
];

// Vite used 8 characters, then 8 plus a Git revision, then 12 on main.
// Only accept known output layouts. assets/shared has independent consumers.
export const isManagedAsset = (key) => {
    const asset = /^(?:(?:intel|me|layer)\/)?assets\/(.+)$/.exec(key)?.[1];
    // A plain word of the right length (e.g. "fallback") is ambiguous.
    if (asset && /-(?:[a-z]{8,12}|[A-Z]{8,12})\.[a-z0-9]+$/.test(asset)) return false;
    if (asset) return (
        /^[\w.-]+-(?:[\w-]{8}|[\w-]{12}|[\w-]{8}-[a-f0-9]{12})\.(?:js|css|png|webp|woff2?|ttf|otf)$/.test(asset) ||
        /^fonts\/(?:Fedra|Harmony|Novecento|UD_ShinGo)\/[\w.-]+-[\w-]{8}\.(?:woff2?|ttf|otf)$/.test(asset) ||
        /^fonts\/shards\/v1\/(?:CN|HK|JP)-(?:[a-f0-9]{20}\.json|(?:b|db|h|m|r)-(?:base|labels|reading|full\d+)-[a-f0-9]{20}\.woff2)$/.test(asset)
    );
    return /^layer\/regions\/(?:[\w-]+-[a-f0-9]{12}\.bin|[a-f0-9]{16}\/[\w-]+\.json)$/.test(key) ||
        /^layer\/dial\/[a-f0-9]{16}\/(?:assets\/(?:[\w-]+\/)*[\w.-]+\.(?:bin|json|webp|png)|(?:js|vendor)\/[\w.-]+\.js)$/.test(key);
};

export function cleanupCandidates({ active, retired }, objects, now, protectedMeshes) {
    const keep = new Set([...active, ...protectedMeshes]);
    const expired = new Set(expiredReleaseAssets({ active, retired }, now));
    return objects.filter(({ file, modified }) =>
        isManagedAsset(file) && !keep.has(file) &&
        Number.isSafeInteger(modified) && modified > 0 && modified < now - retentionMs &&
        // Old bytes can have been retired yesterday, including after rollback.
        (!Object.hasOwn(retired, file) || expired.has(file))
    ).map(({ file }) => file);
}

export const protectReleaseAssets = (previous, files) => {
    const active = [...new Set([...(previous?.active ?? []), ...files])];
    const retired = { ...previous?.retired };
    for (const file of active) delete retired[file];
    return { active, retired };
};

export const retireReleaseAssets = (protectedAssets, files, now) => {
    const active = new Set(files);
    const retired = { ...protectedAssets.retired };
    for (const file of protectedAssets.active) {
        if (!active.has(file)) retired[file] = now;
    }
    return { active: files, retired };
};

export const expiredReleaseAssets = ({ active, retired }, now) => {
    const activeSet = new Set(active);
    return Object.entries(retired)
        .filter(([file, since]) => isManagedAsset(file) && !activeSet.has(file)
            && Number.isSafeInteger(since) && since > 0 && now - since >= retentionMs)
        .map(([file]) => file);
};
