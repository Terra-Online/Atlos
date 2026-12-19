// A named edition is published once. Viewer builds share its URLs, while
// content digests still bind the receipt and the browser's package cache.
export function regionCatalog(mount: unknown): string {
    if (typeof mount !== 'string' || !/^[A-Za-z][\w-]*\/v[1-9]\d*$/.test(mount))
        throw new Error('Expected a region and edition such as Dijiang/v1');
    return mount + '/index.json';
}

export function regionMetadata(file: string): string {
    if (/^(?:points\/[\w-]+|navigation)\.json$/.test(file)) return file;
    const match = /^packages\/\w+\/(core|boot)\.czar$/.exec(file);
    if (!match) throw new Error('Invalid region metadata path');
    return match[1] + '.bin';
}

export function regionFolder(folder: unknown): string {
    if (
        typeof folder !== 'string' ||
        !/^(?:assets|cells|light)\/[\w-]+$/.test(folder)
    )
        throw new Error('Invalid region archive folder');
    return folder;
}
