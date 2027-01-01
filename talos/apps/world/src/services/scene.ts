import { createDelivery } from './delivery';
import { opening } from './opening';
import { restoringView } from '../view-storage';
import { pointOpening, unpackIndex, type Openings, type PackedIndex } from './edition';
import { loadMetadata, transport } from './transport';
import {
    isNavigation,
    matchesNavigation,
    type Navigation,
} from '@endfield/noclip-format/navigation';
import {
    isCatalog,
    isCompanion,
    type Catalog,
    type Companion,
} from '@endfield/noclip-format/oem';
import { openTraversalPicks } from '@endfield/noclip-format/story';
import type { Viewer } from '@endfield/noclip-viewer/host';
import {
    httpSource,
    preloadPackage,
    preloadRanges,
    type PackageSource,
} from '@endfield/noclip-viewer/package-source';
import type { Destination } from '../navigation';
import { defaultArea, type Launch } from '../route';

export type SceneRequest =
    | { point: string }
    | { region: string; subregion: string }
    | { stream: Destination };

function read(url: URL, signal: AbortSignal): Promise<unknown> {
    return loadMetadata(signal, async () => {
        const response = await transport.fetch('scene', url, { signal });
        if (!response.ok) throw new Error(`Scene data: HTTP ${response.status}`);
        return response.json();
    });
}

// The URL, the opener and StrictMode can all ask for the same bytes. A newer
// selection reuses matching work and releases requests for a different asset.
function currentAsset<T>() {
    let current:
        | { key: string; abort: AbortController; ready: Promise<T> }
        | undefined;
    const clear = () => {
        current?.abort.abort();
        current = undefined;
    };
    return {
        clear,
        get(key: string, load: (signal: AbortSignal) => Promise<T>) {
            if (current?.key === key) return current.ready;
            clear();
            const abort = new AbortController();
            const ready = load(abort.signal);
            current = { key, abort, ready };
            void ready.catch(() => {
                if (current?.ready === ready) current = undefined;
            });
            return ready;
        },
    };
}

/** The build verifies every catalog. The default one owns points absent from the lookup. */
interface Edition extends Openings {
    catalog: string;
    subregions: string[];
    points: string[];
    index?: PackedIndex;
    overviews?: Record<string, { scene: string; level: string; focus: number[] }>;
}

export function createScenes(launch: Launch, editions: Edition[] = []) {
    const subregions = new Map<string, string>();
    const singleScene = new Map<string, string | null>();
    const points = new Map<string, string>();
    const bundled = new Map<string, Catalog>();
    for (const edition of editions) {
        for (const region of edition.subregions) subregions.set(region, edition.catalog);
        // A shared edition contains several scenes even when the chosen
        // subregion needs only one. Mixed partitions must wait for a target.
        for (const [partition, scene] of edition.index?.groups ?? []) {
            const previous = singleScene.get(partition);
            singleScene.set(partition, previous === undefined || previous === scene ? scene : null);
        }
        const catalog = edition.index && unpackIndex(edition.index);
        if (catalog) bundled.set(edition.catalog, catalog);
        for (const id of catalog ? Object.keys(catalog.pointIndex) : edition.points)
            points.set(id, edition.catalog);
    }
    const initial: SceneRequest = launch.point
        ? { point: launch.point }
        : { region: launch.region, subregion: launch.subregion };
    let destination = initial;
    let displayed = initial;
    const index = currentAsset<Catalog>();
    const navigation = currentAsset<Navigation>();
    const partitionFile = currentAsset<Companion>();
    const core = currentAsset<PackageSource>();
    const companions = new Map<string, Companion>();
    let revision = 0;
    let active = launch.catalog;
    let delivery: ReturnType<typeof createDelivery> = null;
    const resource = (file: string) =>
        delivery?.metadata(file) ?? new URL(file, active);

    const clear = () => {
        core.clear();
        index.clear();
        navigation.clear();
        partitionFile.clear();
        companions.clear();
        delivery = null;
    };

    const getCatalog = async (signal: AbortSignal) => {
        const value = bundled.get(active) ?? await read(new URL(active), signal);
        if (!isCatalog(value)) throw new Error('OEM release mismatch');
        signal.throwIfAborted();
        delivery = createDelivery(value, active, signal);
        return value;
    };

    const getNavigation = (catalog: Catalog) => {
        const file = catalog.navigation;
        if (!file) return null;
        return navigation.get(file, async (signal) => {
            const data = await read(resource(file), signal);
            if (!isNavigation(data) || !matchesNavigation(data, catalog))
                throw new Error('navigation does not match OEM release');
            return data;
        });
    };

    const companionFor = (catalog: Catalog, file: string) => {
        return partitionFile.get(file, async (signal) => {
            const cached = companions.get(file);
            if (cached) return cached;
            const value = await read(resource(file), signal);
            signal.throwIfAborted();
            if (!isCompanion(value) || value.release !== catalog.release)
                throw new Error('OEM companion mismatch');
            companions.set(file, value);
            return value;
        });
    };

    const prepareCore = (catalog: Catalog, scene: string, focus?: () => number[] | Promise<number[]>, initialLoad = false) =>
        core.get(scene, async (signal) => {
            const pack = catalog.packages[scene];
            let source =
                delivery?.source(pack) ??
                httpSource(
                    new URL(pack.path, active).href,
                    (input, init, range) =>
                        transport.fetch('scene', input, init, range?.content),
                    pack,
                );
            // A restored free camera can be far from the default view.
            const edition = editions.find((e) => e.catalog === active);
            const point = initialLoad && 'point' in initial ? initial.point : undefined;
            const hint = point && edition?.index && pointOpening(edition.index.groups, point);
            const file = point ? hint && hint.scene === scene && hint.file : edition?.openings?.[scene];
            if (file && focus && source.openingRequests && !(initialLoad && restoringView(catalog.release))) {
                const batches = opening(file, pack.generation, focus, signal, point, source.rangeWindow?.batch);
                source = preloadRanges(source, batches, signal);
            }
            return preloadPackage(source, signal);
        });

    const select = async (request: SceneRequest, id: number) => {
        const url = ('point' in request
            ? points.get(request.point)
            : subregions.get('stream' in request ? request.stream.route.subregion : request.subregion)
        ) ?? launch.catalog;
        if (url !== active) {
            // Different editions reuse names such as navigation.json. Cancel
            // old work before it can install a companion from another release.
            clear();
            active = url;
        }
        const catalog = await index.get(active, getCatalog);
        if (id !== revision) return null;
        // A region can be valid on the main map but absent from this release.
        // Only recover an initial overview. Never retarget points or live navigation.
        const home = request === initial && 'region' in request &&
            (launch.home || !Object.hasOwn(catalog.files, request.subregion));
        const partition =
            'point' in request
                ? catalog.pointIndex[request.point]
                : 'stream' in request
                  ? request.stream.route.subregion
                  : home
                    ? (Object.hasOwn(catalog.files, defaultArea) ? defaultArea : Object.keys(catalog.files)[0])
                    : request.subregion;
        if (!Object.hasOwn(catalog.files, partition))
            throw new Error('point is not in this OEM release');
        const file = catalog.files[partition];
        // Only the companion can authorize a point. A scene hint avoids a
        // network round trip, but may be absent in an older catalog.
        const overview = 'region' in request
            ? editions.find((e) => e.catalog === active)?.overviews?.[partition]
            : undefined;
        const packages = Object.keys(catalog.packages);
        const hint =
            'point' in request
                ? catalog.pointScenes?.[request.point]
                : packages.length === 1
                  ? packages[0]
                  : overview?.scene ?? singleScene.get(partition);
        const partitionReady = companionFor(catalog, file);
        const early =
            hint && Object.hasOwn(catalog.packages, hint)
                ? prepareCore(catalog, hint, overview
                    ? () => overview.focus
                    : request === initial && 'point' in request
                      ? async () => (await partitionReady).points.find(p => p.id === request.point && p.scene === hint)?.view?.focus ?? []
                      : undefined, request === initial)
                : undefined;
        const [companion, routes] = await Promise.all([
            partitionReady,
            getNavigation(catalog),
        ]);
        if (id !== revision) return null;
        // The level's bounding-box centre puts the camera outside the hull.
        // Use the verified central hall pose for a region visit, without
        // turning it into a selected point or adding a marker.
        const entrance =
            'region' in request && partition === 'DJ_1'
                ? companion.points.find(
                      (p) => p.id === '9800000002' && p.view?.clear,
                  )
                : undefined;
        const target =
            entrance ??
            ('stream' in request
                ? companion.points.find(
                      (p) =>
                          p.scene === request.stream.route.scene &&
                          p.level === request.stream.route.level &&
                          p.tier === request.stream.tier,
                  )
                : undefined) ??
            companion.points.find((p) =>
                'point' in request
                    ? p.id === request.point
                    : 'stream' in request
                      ? p.scene === request.stream.route.scene &&
                        p.level === request.stream.route.level
                      : p.subregion === partition &&
                        (home || !request.region || p.region === request.region),
            );
        if (!target || !Object.hasOwn(catalog.packages, target.scene))
            throw new Error('point has no scene package');
        const source = await (early && hint === target.scene
            ? early
            : prepareCore(catalog, target.scene));
        if (id !== revision) return null;
        return {
            catalog,
            navigation: routes,
            companion,
            target,
            entrance: !!entrance,
            focus: overview?.scene === target.scene && overview.level === target.level ? overview.focus : undefined,
            pack: catalog.packages[target.scene],
            source,
        };
    };

    return {
        initial,
        get destination() { return destination; },
        // The URL and its saved camera still describe the previous destination
        // until the viewer finishes framing the newly requested point or area.
        get canResumeView() { return destination === displayed; },
        markDisplayed(request: SceneRequest) {
            if (request === destination) displayed = destination;
        },
        subregions: subregions.size ? [...subregions.keys()] : undefined,
        start(request: SceneRequest) {
            if (!('stream' in request)) destination = request;
            const id = ++revision;
            const ready = select(request, id);
            // A superseded selection may never reach the serialized viewer.
            // Keep its rejection observed while allowing the current caller to report it.
            void ready.catch(() => {
                if (id === revision) core.clear();
            });
            return { request, ready };
        },
        stop() {
            // StrictMode remounts synchronously with a new selection.
            const id = revision;
            queueMicrotask(() => {
                if (id !== revision) return;
                revision++;
                clear();
            });
        },
    };
}

export type Scenes = ReturnType<typeof createScenes>;

export function sceneReference(viewer: Viewer): {
    generation: string;
    state: 'fully-enabled';
} {
    const manifest = viewer.scene?.pkg.manifest;
    if (!manifest) throw new Error('Scene is not ready');
    const expected = openTraversalPicks(manifest.states.controls);
    const actual = viewer.scenePicks;
    if (
        Object.keys(expected).length !== Object.keys(actual).length ||
        Object.entries(expected).some(([key, value]) => actual[key] !== value)
    )
        throw new Error('Routing supports the fully enabled scene state');
    return { generation: manifest.generation, state: 'fully-enabled' };
}
