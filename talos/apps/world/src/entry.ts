import favicon from '../../../public/favicon.svg?url';
import { readLaunch } from './route';
import { createScenes } from './services/scene';
import { transport } from './services/transport';
import { prepareAdapter } from '@endfield/noclip-viewer/package-source';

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
    if (
        'gpu' in navigator && (
            !Map.prototype.getOrInsertComputed || !WeakMap.prototype.getOrInsertComputed ||
            !Promise.withResolvers || !Map.groupBy || !Set.prototype.isSubsetOf ||
            !Array.prototype.toSorted || !Array.prototype.toSpliced ||
            typeof Iterator === 'undefined' || !Iterator.prototype.map ||
            !Iterator.prototype.some || !Iterator.prototype.toArray
        )
    ) {
        await import('./runtime-compat');
    }
    const launch = readLaunch(
        url,
        import.meta.env.VITE_WORLD_CATALOG_URL as string | undefined,
    );
    const scenes = createScenes(launch, __WORLD_EDITIONS__);
    if ('gpu' in navigator) prepareAdapter();
    const initial = 'gpu' in navigator ? scenes.start(scenes.initial) : undefined;
    try {
        const { mount } = await import('./main');
        await mount(scenes, initial);
    } catch (error) {
        scenes.stop();
        throw error;
    }
}

void boot().catch(async (error: unknown) => {
    const reason = error instanceof Error ? error.message : String(error);
    const target = document.getElementById('root');
    if (!target) return;
    // Keep the error visible even if the UI bundle itself cannot be fetched.
    const alert = document.createElement('main');
    alert.setAttribute('role', 'alert');
    alert.textContent = reason;
    target.replaceChildren(alert);
    try {
        const { showFailure } = await import('./entry-failure');
        showFailure(target, reason);
    } catch (failure) {
        console.warn('Could not load World error controls', failure);
    }
});
