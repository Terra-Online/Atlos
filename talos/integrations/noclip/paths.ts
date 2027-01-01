import { resolve } from 'node:path';

export const sourceRoot = resolve(import.meta.dirname, 'source');

// An explicitly supplied external checkout keeps its own code and layout.
// Built-in calls use the same entry points as the workspace CLI.
export function extractorFile(root: string, file: string) {
    if (resolve(root) !== sourceRoot) return resolve(root, 'packages/extractor/src', file);
    if (file === 'game/ground-data.ts' || file === 'commands/player-ground.ts' || file === 'commands/player-scene.ts') {
        return resolve(import.meta.dirname, '../../packages/3d-data-builder/src/physics', file);
    }
    return resolve(sourceRoot, 'apps/noclip/packer/src', file);
}
