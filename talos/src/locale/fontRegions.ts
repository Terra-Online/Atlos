import {
    faceKeys,
    type Region,
    loadManifest,
    prepareFonts,
    selectRuns,
    type Prepared,
    type Selection,
    type TextRun,
    type Face,
    type Manifest,
} from './fontShards';
import type { FontRegion } from '@/lib/i18n/lang';
import { manifests, requirements, type Parts } from './fontConfig';

let nextAreaId = 0;
const pendingName = (face: Face) => `"OEM-pending-${face}"`;
const selectParts = (
    manifest: Manifest,
    url: string,
    parts: Parts,
): Selection[] =>
    Object.entries(parts).flatMap(([face, keys]) =>
        (keys || []).flatMap((key) => {
            const part = manifest.faces[face as Face]?.[key];
            return part
                ? [
                      {
                          face: face as Face,
                          url: new URL(part.file, url).href,
                          range: manifest.maps[part.range ?? part.map],
                          bytes: part.bytes,
                      },
                  ]
                : [];
        }),
    );

/** Retain recently used shards, rather than duplicate overlapping collections. */
const MAX_IDLE_PARTS = 24;

export type FontScope = 'critical' | 'background';

export interface FontRegionOptions {
    scope?: FontScope;
}

/** Component ownership is explicit; loading never inspects layout or DOM
 * geometry to decide which font collection a region needs. */
export const createFontRegions = (doc: Document, initialRegion: FontRegion) => {
    let usageTick = 0;
    const alias = `area${++nextAreaId}`;
    const parts = new Map<
        string,
        {
            ready: Promise<Prepared>;
            refs: number;
            prepared?: Prepared;
            lastUsed: number;
        }
    >();
    const evictIdle = () => {
        const idle = [...parts.entries()]
            .filter(([, entry]) => entry.refs === 0)
            .sort(([, a], [, b]) => a.lastUsed - b.lastUsed);
        while (idle.length > MAX_IDLE_PARTS) {
            const [key, entry] = idle.shift()!;
            for (const font of entry.prepared?.fonts || [])
                doc.fonts.delete(font);
            if (parts.get(key) === entry) parts.delete(key);
        }
    };
    const leaseFonts = (selection: Selection[], next: Region) => {
        // One native face per document/locale/shard. Different owners can share
        // overlapping selections without decoding the same WOFF2 repeatedly.
        const entries = selection.map((part) => {
            const key = `${next}:${part.face}:${part.url}`;
            let entry = parts.get(key);
            if (!entry) {
                entry = {
                    ready: prepareFonts([part], `${alias}-${next}`),
                    refs: 0,
                    lastUsed: ++usageTick,
                };
                parts.set(key, entry);
                const current = entry;
                void entry.ready.catch(() => {
                    if (parts.get(key) === current) parts.delete(key);
                });
            }
            entry.lastUsed = ++usageTick;
            entry.refs++;
            return entry;
        });
        const ready = Promise.all(entries.map((entry) => entry.ready)).then(
            (prepared): Prepared => ({
                fonts: prepared.flatMap((part) => part.fonts),
                families: Object.assign(
                    {},
                    ...prepared.map((part) => part.families),
                ) as Prepared['families'],
            }),
        );
        let released = false;
        return {
            ready,
            activate(prepared: Prepared) {
                if (released) return;
                const added: FontFace[] = [];
                try {
                    for (const font of prepared.fonts) {
                        if (doc.fonts.has(font)) continue;
                        doc.fonts.add(font);
                        added.push(font);
                    }
                } catch (error) {
                    for (const font of added) doc.fonts.delete(font);
                    throw error;
                }
                entries.forEach((entry, index) => {
                    entry.prepared = {
                        fonts: [prepared.fonts[index]],
                        families: prepared.families,
                    };
                    entry.lastUsed = ++usageTick;
                });
            },
            release: () => {
                if (released) return;
                released = true;
                for (const entry of entries) {
                    if (--entry.refs === 0) entry.lastUsed = ++usageTick;
                }
                evictIdle();
            },
        };
    };
    type Lease = ReturnType<typeof leaseFonts>;
    interface Warmup {
        region: Region;
        leases: Lease[];
        ready: Promise<void>;
    }
    let warm: Warmup | undefined;
    const releaseWarm = () => {
        warm?.leases.forEach((lease) => lease.release());
        warm = undefined;
    };
    interface Plan {
        revision: number;
        region: FontRegion;
        key: string;
        selection: Selection[];
        lease?: Lease;
        prepared?: Prepared;
    }
    interface Owner {
        readonly revision: number;
        readonly ready: Promise<void>;
        /** Visible shell/UI owners keep the language transaction atomic. */
        isCritical(): boolean;
        hasLocalizedText(): boolean;
        prepare(next: FontRegion, isCurrent?: () => boolean): Promise<Plan>;
        deferInit(): void;
        markDeferred(): void;
        settlePending(): void;
        refresh(): void;
        retry(): void;
        commit(plan: Plan): boolean;
        notify(): void;
        stop(): void;
    }
    let region = initialRegion;
    let requested = initialRegion;
    let generation = 0;
    let transition: {
        generation: number;
        isCurrent: () => boolean;
        ready: Promise<void>;
    } | undefined;
    let regionFailed = false;
    let stopped = false;
    const pendingSwitch = () =>
        requested !== region && (Boolean(transition) || regionFailed);
    const areas = new Set<Owner>();
    const known = new Map<Region, Awaited<ReturnType<typeof loadManifest>>>();
    const source = async (next: Region) => {
        const result = known.get(next) || (await loadManifest(next));
        known.set(next, result);
        return result;
    };
    const select = (
        next: Region,
        { manifest, url }: Awaited<ReturnType<typeof loadManifest>>,
        runs: TextRun[] | null,
        changingLanguage = false,
    ) => {
        const preset = requirements[next];
        const staticParts: Parts = runs === null ? preset?.shell || {} : {};
        for (const { faces } of runs || [])
            for (const face of faces) staticParts[face] = preset?.ui[face] || [];
        return [
            ...new Map(
                [
                    ...selectParts(manifest, url, staticParts),
                    ...selectRuns(
                        manifest,
                        url,
                        (runs || []).map((run) =>
                            changingLanguage && run.localized
                                ? { ...run, text: '' }
                                : run,
                        ),
                    ),
                ].map((part) => [`${part.face}:${part.url}`, part]),
            ).values(),
        ].sort((a, b) => a.url.localeCompare(b.url));
    };
    const keyFor = (selection: Selection[]) =>
        JSON.stringify(selection.map((part) => [part.face, part.url]));
    const register = (
        element: HTMLElement,
        initialRuns: TextRun[] | null = null,
        options: FontRegionOptions = {},
    ) => {
        const isCritical = () => options.scope !== 'background';
        const originalOwner = element.getAttribute('data-font-owner');
        element.setAttribute('data-font-owner', '');
        let runs = initialRuns;
        let revision = 0;
        let work = 0;
        let disposed = false;
        let signature = JSON.stringify(runs);
        let active: Plan | undefined;
        let ready = Promise.resolve();
        let settleReady: (() => void) | undefined;
        let inFallback = false;
        let failed = false;
        let deferredUpdate = false;
        const deferReady = () => {
            if (settleReady) return;
            ready = new Promise<void>((resolve) => {
                settleReady = resolve;
            });
        };
        const finishReady = () => {
            settleReady?.();
            settleReady = undefined;
        };
        const original = faceKeys.map((face) =>
            element.style.getPropertyValue(`--font-${face}`),
        );
        const fallback = () => {
            if (inFallback) return;
            for (const face of faceKeys)
                element.style.setProperty(`--font-${face}`, pendingName(face));
            inFallback = true;
            changed();
        };
        const changed = () =>
            element.dispatchEvent(
                new Event('fontregionchange', { bubbles: true }),
            );
        const prepare = async (
            next: FontRegion,
            isCurrent = () => true,
        ): Promise<Plan> => {
            const snapshot = runs;
            const version = revision;
            const changingLanguage = next !== region;
            const manifest =
                next && manifests[next] ? await source(next) : undefined;
            const selection =
                next && manifest && isCurrent()
                    ? select(next, manifest, snapshot, changingLanguage)
                    : [];
            const plan: Plan = {
                revision: version,
                region: next,
                key: keyFor(selection),
                selection,
            };
            if (
                disposed ||
                stopped ||
                version !== revision ||
                !selection.length
            )
                return plan;
            if (!next) return plan;
            const lease = leaseFonts(selection, next);
            try {
                plan.prepared = await lease.ready;
                plan.lease = lease;
                return plan;
            } catch (error) {
                lease.release();
                throw error;
            }
        };
        const bind = (plan: Plan) => {
            for (const face of faceKeys)
                element.style.setProperty(
                    `--font-${face}`,
                    plan.prepared?.families[face]
                        ? `"${plan.prepared.families[face]}"`
                        : pendingName(face),
                );
            inFallback = !plan.prepared;
        };
        const commit = (plan: Plan) => {
            if (disposed || stopped || plan.revision !== revision) {
                plan.lease?.release();
                return false;
            }
            const unchanged =
                !inFallback &&
                active?.key === plan.key &&
                active.region === plan.region;
            if (!unchanged && plan.prepared) {
                try {
                    plan.lease?.activate(plan.prepared);
                } catch (error) {
                    plan.lease?.release();
                    throw error;
                }
            }
            deferredUpdate = false;
            work++;
            if (unchanged) {
                plan.lease?.release();
                finishReady();
                return false;
            }
            bind(plan);
            const previous = active;
            active = plan;
            previous?.lease?.release();
            finishReady();
            return true;
        };
        const refresh = () => {
            deferredUpdate = false;
            failed = false;
            const request = ++work;
            const target = region;
            const isCurrent = () =>
                request === work && target === region && target === requested;
            const cached = target ? known.get(target) : undefined;
            const selection =
                target && cached ? select(target, cached, runs) : [];
            if (active?.region === target && cached) {
                const existing = new Set(
                    active.selection.map((part) => `${part.face}:${part.url}`),
                );
                // Text changes that remain fully covered must not reset fonts.
                if (
                    selection.every((part) =>
                        existing.has(`${part.face}:${part.url}`),
                    )
                ) {
                    if (!settleReady) ready = Promise.resolve();
                    if (inFallback) {
                        bind(active);
                        changed();
                    }
                    finishReady();
                    return;
                }
            }
            // Keep the previous complete collection while new text is prepared.
            // Dropping its aliases here makes every existing glyph flash fallback.
            if (!active) {
                // Initial waiters follow the owner across superseded loads.
                deferReady();
                fallback();
            }
            const run = prepare(target, isCurrent)
                .then((plan) => {
                    if (!isCurrent()) {
                        if (request === work) deferredUpdate = true;
                        plan.lease?.release();
                        return;
                    }
                    if (commit(plan)) changed();
                })
                .catch((error: unknown) => {
                    if (request !== work) return;
                    if (target !== region || target !== requested) {
                        deferredUpdate = true;
                        return;
                    }
                    failed = true;
                    signature = '';
                    finishReady();
                    console.warn('Font region preparation failed:', error);
                });
            if (!settleReady) ready = run;
        };
        const area = {
            get revision() {
                return revision;
            },
            get ready() {
                return ready;
            },
            isCritical,
            hasLocalizedText: () => runs?.some((run) => run.localized) ?? false,
            prepare,
            deferInit() {
                if (active) return;
                work++;
                deferredUpdate = true;
                deferReady();
            },
            markDeferred() {
                deferredUpdate = true;
            },
            settlePending() {
                // Let callers use fallback while keeping the update for retry.
                if (deferredUpdate) finishReady();
            },
            refresh,
            retry() {
                if (failed || deferredUpdate || (active && active.region !== region))
                    refresh();
            },
            commit,
            notify: changed,
            update(next: TextRun[]) {
                const nextSignature = JSON.stringify(next);
                if (signature === nextSignature) {
                    if (pendingSwitch() && !transition && regionFailed)
                        triggerPendingRetry();
                    return;
                }
                signature = nextSignature;
                runs = next;
                revision++;
                if (pendingSwitch()) {
                    // Keep active aliases (or fallback while initializing) and let
                    // the target region prepare the revised runs without loading old-region glyphs.
                    work++;
                    deferredUpdate = true;
                    if (!active) fallback();
                    if (!transition && regionFailed) triggerPendingRetry();
                } else refresh();
            },
            stop() {
                if (disposed) return;
                disposed = true;
                revision++;
                work++;
                finishReady();
                active?.lease?.release();
                faceKeys.forEach((face, index) => {
                    if (original[index])
                        element.style.setProperty(
                            `--font-${face}`,
                            original[index],
                        );
                    else element.style.removeProperty(`--font-${face}`);
                });
                if (originalOwner === null)
                    element.removeAttribute('data-font-owner');
                else element.setAttribute('data-font-owner', originalOwner);
                areas.delete(area);
            },
        };
        areas.add(area);
        if (pendingSwitch()) {
            // Join the pending or failed target region instead of requesting
            // old-region shards for new-locale text.
            area.deferInit();
            fallback();
            if (!transition && regionFailed) triggerPendingRetry();
        } else refresh();
        return area;
    };
    const changeRegion = async (
        next: FontRegion,
        request: number,
        isCurrent: () => boolean,
    ) => {
        if (next === region) {
            for (const area of areas) area.retry();
            await Promise.all(
                [...areas].filter((area) => area.isCritical()).map((area) => area.ready),
            );
            return;
        }
        while (!stopped && request === generation && isCurrent()) {
            const snapshot = [...areas].filter((area) => area.isCritical());
            const versions = snapshot.map((area) => area.revision);
            // Keep old aliases and native faces until the entire language
            // transaction is ready. A failed request leaves them intact.
            const results = await Promise.allSettled(
                snapshot.map((area) => area.prepare(next)),
            );
            const plans = results.flatMap((result) =>
                result.status === 'fulfilled' ? [result.value] : [],
            );
            const release = () =>
                plans.forEach((plan) => plan.lease?.release());
            if (stopped || request !== generation || !isCurrent()) {
                release();
                return;
            }
            const currentCritical = [...areas].filter((area) =>
                area.isCritical(),
            );
            if (
                snapshot.length !== currentCritical.length ||
                snapshot.some(
                    (area, index) =>
                        !currentCritical.includes(area) ||
                        area.revision !== versions[index],
                )
            ) {
                release();
                continue;
            }
            const failed = results.find(
                (result) => result.status === 'rejected',
            );
            if (failed?.status === 'rejected') {
                release();
                throw failed.reason;
            }
            try {
                for (const plan of plans)
                    if (plan.prepared) plan.lease?.activate(plan.prepared);
            } catch (error) {
                release();
                throw error;
            }
            region = next;
            const changed = snapshot.filter((area, index) =>
                area.commit(plans[index]),
            );
            // A newer region request can cancel the post-commit task. Keep
            // its work available if that request returns to this region.
            for (const area of areas)
                if (!area.isCritical() || area.hasLocalizedText()) area.markDeferred();
            for (const area of changed) area.notify();

            // Reconcile localized runs in the new region once the
            // critical aliases are active. Background owners use the
            // latest runs when this task starts.
            setTimeout(() => {
                if (stopped || request !== generation) return;
                for (const area of areas)
                    if (!area.isCritical() || area.hasLocalizedText()) area.refresh();
                    else area.retry();
            }, 0);
            return;
        }
    };
    const startRegion = (next: FontRegion, isCurrent?: () => boolean) => {
        if (requested !== next) {
            requested = next;
            generation++;
            regionFailed = false;
        }
        const existing = transition;
        if (existing?.generation === generation) {
            // A lang attribute notification joins without replacing the
            // explicit locale request's guard.
            if (isCurrent) existing.isCurrent = isCurrent;
            return existing.ready;
        }
        regionFailed = false;
        const request = generation;
        const work = {
            generation: request,
            isCurrent: isCurrent ?? (() => true),
            ready: Promise.resolve(),
        };
        transition = work;
        if (next !== region)
            for (const area of areas) area.deferInit();
        let failedTransition = false;
        work.ready = changeRegion(next, request, () => work.isCurrent())
            .catch((error: unknown) => {
                failedTransition = true;
                throw error;
            })
            .finally(() => {
                if (transition !== work) return;
                transition = undefined;
                if (next !== region) {
                    if (
                        failedTransition &&
                        !stopped &&
                        request === generation &&
                        work.isCurrent()
                    ) {
                        regionFailed = true;
                        for (const area of areas) area.settlePending();
                    } else {
                        if (!stopped && request === generation)
                            requested = region;
                        for (const area of areas) area.retry();
                    }
                }
            });
        return work.ready;
    };
    const retryPendingRegion = () => {
        if (stopped || transition || !regionFailed || requested === region)
            return undefined;
        return startRegion(requested);
    };
    const triggerPendingRetry = () => {
        void retryPendingRegion()?.catch((error: unknown) =>
            console.warn('Font language switch failed:', error),
        );
    };
    return {
        register,
        preload(next: Region): Promise<void> {
            if (warm?.region === next) return warm.ready;
            releaseWarm();
            const critical = [...areas].filter((area) => area.isCritical());
            const request: Warmup = {
                region: next,
                leases: [],
                ready: Promise.allSettled(
                    critical.map(async (area) => {
                        const { lease } = await area.prepare(next);
                        if (warm === request && lease) request.leases.push(lease);
                        else lease?.release();
                    }),
                ).then((results) => {
                    if (warm === request && results.some((result) => result.status === 'rejected'))
                        releaseWarm();
                }),
            };
            warm = request;
            return request.ready;
        },
        /** Warm only the static shell; content regions remain demand-driven. */
        async preloadShell(next: Region) {
            const { manifest, url } = await source(next);
            const selection = select(next, { manifest, url }, null);
            if (!selection.length) return;
            const lease = leaseFonts(selection, next);
            try {
                await lease.ready;
            } finally {
                lease.release();
            }
        },
        async preloadRuns(runs: TextRun[], next: FontRegion = region) {
            if (!next || stopped || !manifests[next]) return;
            const selection = select(next, await source(next), runs);
            if (!selection.length) return;
            const lease = leaseFonts(selection, next);
            try {
                const prepared = await lease.ready;
                if (!stopped) lease.activate(prepared);
            } finally {
                lease.release();
            }
        },
        setRegion: startRegion,
        retryPendingRegion,
        stop() {
            stopped = true;
            generation++;
            regionFailed = false;
            releaseWarm();
            for (const area of [...areas]) area.stop();
            for (const entry of parts.values())
                for (const font of entry.prepared?.fonts || [])
                    doc.fonts.delete(font);
            parts.clear();
        },
    };
};
