// Only the portion of the generated renderer consumed by the Layers app is public here.
declare module '*/.dial-runtime/fxaa.js' {
    import type { Camera, Scene, WebGLRenderer, WebGLRenderTarget } from 'three';
    export class RegionMapFXAA {
        constructor(renderer: WebGLRenderer);
        rt: WebGLRenderTarget;
        scene: Scene;
        quadCam: Camera;
        setSize(width: number, height: number): void;
        render(scene: Scene, camera: Camera): void;
        dispose(): void;
    }
}

declare module '*/.dial-runtime/interact.js' {
    import type { Camera, Object3D, ShaderMaterial, Vector2 } from 'three';
    export class MapParallax {
        constructor(pivot: Object3D);
        setPointer(x: number, y: number): boolean;
        setManualOrbit(pitch: number, yaw: number): void;
        isSettled(): boolean;
        update(seconds: number): void;
    }
    export class MapPicking {
        constructor(camera: Camera, panel: Object3D, tracks?: unknown[]);
        groups: Map<string, Set<ShaderMaterial>>;
        buildGroups(): Map<string, Set<ShaderMaterial>>;
        hover(pointer: Vector2): string | null;
        setHover(level: string | null): void;
        update(seconds: number): void;
        isSettled(): boolean;
    }
}

declare module '*/.dial-runtime/materials.js' {
    import type { IUniform, Matrix4, MeshBasicMaterial, ShaderMaterial, Vector2, Vector3 } from 'three';
    export function createMaterials(url: (file: string) => string, textures: unknown): {
        createMaterial: (name: string, definition: unknown, options: { nativeRegion?: boolean }) => ShaderMaterial | MeshBasicMaterial;
        texturesReady: () => Promise<unknown>;
        shared: Record<string, IUniform> & {
            uTime: IUniform<number>;
            uResolution: IUniform<Vector2>;
            uViewProj: IUniform<Matrix4>;
            uViewDir: IUniform<Vector3>;
        };
    };
}

declare module '*/.dial-runtime/loader.js' {
    import type { Scene } from 'three';
    export function loadAssets(url: (file: string) => string, signal: AbortSignal, region: string): Promise<import('./runtimeTypes').Assets>;
    export function buildScene(assets: import('./runtimeTypes').Assets, scene: Scene,
        factory: ReturnType<typeof import('*/.dial-runtime/materials.js').createMaterials>['createMaterial']): import('./runtimeTypes').BuiltScene;
}
