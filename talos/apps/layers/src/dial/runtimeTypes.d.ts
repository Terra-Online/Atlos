import type { Group, Mesh, Object3D, ShaderMaterial } from 'three';

export type MaterialFactory = (name: string, definition: unknown, options: { nativeRegion?: boolean }) => ShaderMaterial;

export interface Assets { textures: unknown; materials: Record<string, unknown> }
export interface BuiltScene {
    panel: Group;
    nativeRegion?: string;
    vfsWuling?: boolean;
    buildings?: Group;
    grounds?: Group;
    decorations?: Group;
    hull?: { vertices: Float32Array; normals: Float32Array; indices: Uint16Array | Uint32Array };
    hoverTracks?: unknown[];
    stats: {
        byName: Map<string, Object3D[]>;
        terrainMats: { mesh: Mesh; mat: ShaderMaterial }[];
    };
}
