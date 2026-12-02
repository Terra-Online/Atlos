const retentionMs = 14 * 24 * 60 * 60 * 1000;

// Main Vite output uses 12 hash characters. Older builds used an eight-character
// hash followed by the 12-character Git revision. Shared assets and app paths
// can be requested by historical app builds independently of a main release.
export const isManagedAsset = (key) =>
    /^assets\/[^/\\]+-(?:[\w-]{12}|[\w-]{8}-[a-f0-9]{12})\.[a-z0-9]+$/i.test(key);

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
