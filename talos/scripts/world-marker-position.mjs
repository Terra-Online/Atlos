import { resolve } from 'node:path';

import { createServer } from 'vite';

// Resolve scene profiles with the same map code that places the minimap marker.
// Only the checked-out application is executable, even for a historical data root.
export async function markerPosition() {
    const root = resolve(import.meta.dirname, '..');
    const server = await createServer({
        root,
        configFile: false,
        resolve: { alias: { '@': resolve(root, 'src') } },
        server: { middlewareMode: true, watch: null, hmr: false },
        optimizeDeps: { noDiscovery: true },
    });
    const { convertMapMarkerToEFGamePosition, convertEFPosition } = await server
        .ssrLoadModule('/src/services/endfield/locatorTransform.ts')
        .finally(() => server.close());
    return (marker, scene, level, region) => {
        const { mode } = convertEFPosition({ mapId: scene, levelId: level, pos: { x: 0, y: 0, z: 0 }, isOnline: true });
        if (mode === 'default') throw new Error('No coordinate profile for ' + scene + '/' + level);
        const { x, y, z } = convertMapMarkerToEFGamePosition(marker, region, mode, 'scene');
        return [x, y, z];
    };
}
