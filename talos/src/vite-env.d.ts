/// <reference types="vite/client" />

interface ImportMetaEnv {
    readonly VITE_LAYERS_DIAL_ASSETS: string;
}

declare module '*.svg?react' {
    import { FC, SVGProps } from 'react';
    const ReactComponent: FC<SVGProps<SVGSVGElement>>;
    export default ReactComponent;
}
