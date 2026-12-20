import favicon from '../../../public/favicon.svg?url';
import { isWindowsChrome } from '@/platform/platform';
import { readLaunch } from './route';
import { createScenes } from './services/scene';
import { transport } from './services/transport';

declare const __WORLD_EDITIONS__: Parameters<typeof createScenes>[1];

// World has its own Vite root. Bundle the shared map icon for both dev and preview.
const icon = document.createElement('link');
icon.rel = 'icon';
icon.href = favicon;
document.head.append(icon);

// Start release I/O while the renderer, locale and GPU initialize. Keep the
// entry independent of the React/WebGPU graph so its download cannot block us.
async function boot() {
    const url = new URL(location.href);
    if (import.meta.env.DEV && url.searchParams.has('benchmark'))
        transport.operation('open-scene');
    const launch = readLaunch(
        url,
        import.meta.env.VITE_WORLD_CATALOG_URL as string | undefined,
    );
    const scenes = createScenes(launch, __WORLD_EDITIONS__);
    // A freeze was reported on Chrome 158.0.8127.109. Windows Chrome usually
    // exposes only its milestone, so pause before probing the adapter there.
    const guardOnOpen = isWindowsChrome(158);
    if (!guardOnOpen && 'gpu' in navigator) scenes.start(scenes.initial);
    try {
        const { mount } = await import('./main');
        await mount(scenes, guardOnOpen);
    } catch (error) {
        scenes.stop();
        throw error;
    }
}

void boot().catch((error: unknown) => {
    const alert = document.createElement('main');
    alert.setAttribute('role', 'alert');
    alert.textContent = error instanceof Error ? error.message : String(error);
    document.getElementById('root')?.replaceChildren(alert);
});
