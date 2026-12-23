import type { Material } from 'three';

export function createMaterialFade(materials: readonly Material[]) {
    const authored = materials.map((material) => ({
        material, opacity: material.opacity, transparent: material.transparent, depthWrite: material.depthWrite,
    }));
    return (opacity: number) => {
        for (const base of authored) {
            const { material } = base;
            material.opacity = base.opacity * opacity;
            material.depthWrite = base.depthWrite && opacity === 1;
            const transparent = base.transparent || opacity < 1;
            if (material.transparent !== transparent) {
                material.transparent = transparent;
                material.needsUpdate = true;
            }
        }
    };
}
