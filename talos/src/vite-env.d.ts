/// <reference types="vite/client" />

interface ImportMetaEnv {
    readonly VITE_ORG_BETA?: '0' | '1';
    readonly VITE_LAYERS_DIAL_ASSETS: string;
    readonly VITE_LAYERS_MANIFEST_BASE?: string;
    readonly VITE_LAYERS_GEOMETRY_BASE?: string;
    readonly VITE_HEATMAP_VIEWER?: string;
}

declare module '*.svg?react' {
    import { FC, SVGProps } from 'react';
    const ReactComponent: FC<SVGProps<SVGSVGElement>>;
    export default ReactComponent;
}
