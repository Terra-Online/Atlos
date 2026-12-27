/**
 * useMapMultiSelect — Cmd/Ctrl + drag to lasso-select markers on the map.
 *
 * Gesture layer only — fires lightweight Leaflet events:
 *   talos:lassoHighlight  – once per animation frame with latest pointer bounds
 *   talos:lassoSelect     – on pointer-up with final bounds + collected ids
 *   talos:lassoClear      – on cancel (mod key released mid-drag)
 *
 * The marker-side logic (filtering and scene state) lives in
 * `registerLassoHandler`, which is called once from MarkerLayer.
 *
 * Shift + Mod + Drag enters *deselect* mode (removes markers from selection).
 */

import { useEffect, useRef } from 'react';
import L from 'leaflet';
import { useMarkerStore } from '@/store/marker';
import { commitPointProgress } from '@/store/history';
import { isModKeyPressed } from '@/platform/shortcuts';
import type { IMarkerData } from '@/data/marker';
import { getActivePoints } from '@/store/userRecord';
import { useUiPrefsStore } from '@/store/uiPrefs';
import lassoStyles from '@/services/map/selection/lasso.module.scss';
import { existingCanvasSurface } from '@/services/map/core/canvas/canvasMarkerSurface';
import { getMarkerState, setMarkerSelected, setMarkerState } from '@/services/map/core/canvas/markerModel';

import { commitLasso, hasId, watchLassoSelection } from './activateMarker';

export { isLassoSelected, batchCheckSelectedPoints } from './activateMarker';

// Only this map has applied the transition. Consecutive store writes, another
// canvas, or a changed temporary selection still need normal reconciliation.
const applied = new WeakMap<L.Map, { from: string[]; to: string[]; temporary: string[] }>();
export function hasLassoPreview(map: L.Map, from: string[], to: string[], temporary: string[]): boolean {
    const record = applied.get(map);
    return record?.from === from && record.to === to && record.temporary === temporary;
}

// ─── Lasso context for marker-side handler ───────────────────

export interface LassoContext {
    markerDataDict: Record<string, IMarkerData>;
    markerDict: Record<string, L.Layer>;
    getActiveFilterKeys: () => string[];
    getMarkerVersion?: () => number;
    isSubregionVisible: (subregionId: string) => boolean;
}

type Preview = (id: string, inside: boolean, marker?: L.Marker) => void;
interface Cell {
    rows: number[];
    south: number;
    north: number;
    west: number;
    east: number;
    covered?: boolean;
}

// Keep dictionary order without sorting large results on pointer-up. During a
// drag only the bounds change, so the hot loop reads contiguous numbers, not
// Leaflet objects, and emits just the crossings of the rectangle's edges.
class LassoIndex {
    private ids: string[];
    private markers: (L.Marker | undefined)[];
    private lat: Float64Array;
    private lng: Float64Array;
    private eligible: Uint8Array;
    private inside: Uint8Array;
    private crossings: Uint32Array;
    private cells: Cell[] = [];
    private regions = new Map<string, boolean>();
    private filters?: string[];
    private hidden?: string[];

    constructor(private ctx: LassoContext, readonly version?: number) {
        const ids = this.ids = Object.keys(ctx.markerDataDict);
        this.markers = new Array<L.Marker | undefined>(ids.length);
        this.lat = new Float64Array(ids.length);
        this.lng = new Float64Array(ids.length);
        this.eligible = new Uint8Array(ids.length);
        this.inside = new Uint8Array(ids.length);
        this.crossings = new Uint32Array(Math.ceil(ids.length / 32));
        let south = Infinity, west = Infinity, north = -Infinity, east = -Infinity;
        for (let i = 0; i < ids.length; i++) {
            const { pos, subregId } = ctx.markerDataDict[ids[i]];
            const marker = ctx.markerDict[ids[i]];
            if (marker instanceof L.Marker) this.markers[i] = marker;
            this.lat[i] = pos[0];
            this.lng[i] = pos[1];
            this.regions.set(subregId, false);
            if (Number.isFinite(pos[0]) && Number.isFinite(pos[1])) {
                south = Math.min(south, pos[0]); north = Math.max(north, pos[0]);
                west = Math.min(west, pos[1]); east = Math.max(east, pos[1]);
            }
        }
        // A compact grid avoids both a data-dependent sort and scanning the
        // entire interior on every mouse move. Keep the exact cell extents
        // so inclusive edge tests have no quantization or rounding errors.
        const side = Math.ceil(Math.sqrt(ids.length / 64));
        const grid: Cell[] = [];
        for (let i = 0; i < ids.length; i++) {
            const y = this.lat[i], x = this.lng[i];
            if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
            const col = Math.floor((x - west) / (east - west || 1) * side);
            const row = Math.floor((y - south) / (north - south || 1) * side);
            const key = row * (side + 1) + col;
            let cell = grid[key];
            if (!cell) {
                cell = grid[key] = { rows: [], south: y, north: y, west: x, east: x, covered: false };
                this.cells.push(cell);
            }
            cell.rows.push(i);
            cell.south = Math.min(cell.south, y); cell.north = Math.max(cell.north, y);
            cell.west = Math.min(cell.west, x); cell.east = Math.max(cell.east, x);
        }
        this.refresh();
    }

    private refresh() {
        const filters = this.ctx.getActiveFilterKeys();
        const completed = useUiPrefsStore.getState().prefsHideCompletedMarkers ? getActivePoints() : undefined;
        const hidden = completed?.length ? completed : undefined;
        const previousFilters = this.filters;
        let changed = this.hidden !== hidden || previousFilters?.length !== filters.length;
        if (!changed && previousFilters) for (let i = 0; i < filters.length; i++) {
            if (filters[i] !== previousFilters[i]) { changed = true; break; }
        }
        for (const [region, previous] of this.regions) {
            const active = this.ctx.isSubregionVisible(region);
            if (active !== previous) {
                this.regions.set(region, active);
                changed = true;
            }
        }
        if (!changed) return;
        if (this.filters) for (const cell of this.cells) cell.covered = undefined;
        this.filters = filters.slice();
        this.hidden = hidden;
        const active = new Set(filters);
        for (let i = 0; i < this.ids.length; i++) {
            const id = this.ids[i], data = this.ctx.markerDataDict[id];
            this.eligible[i] = Number(active.has(data.type) && this.regions.get(data.subregId)
                && (!hidden || !hasId(hidden, id)));
        }
    }

    update(bounds: L.LatLngBounds, preview?: Preview, collected?: string[]) {
        this.refresh();
        const south = bounds.getSouth(), north = bounds.getNorth(), west = bounds.getWest(), east = bounds.getEast();
        const { lat, lng, ids, inside, eligible, crossings } = this;
        for (const cell of this.cells) {
            const outside = cell.south > north || cell.north < south || cell.west > east || cell.east < west;
            const covered = outside ? false
                : cell.south >= south && cell.north <= north && cell.west >= west && cell.east <= east ? true : undefined;
            if (covered !== undefined && covered === cell.covered) continue;
            cell.covered = covered;
            for (const i of cell.rows) {
                const hit = !outside && !!eligible[i] && (covered ||
                    (lat[i] >= south && lat[i] <= north && lng[i] >= west && lng[i] <= east));
                if (inside[i] === +hit) continue;
                inside[i] = +hit;
                if (preview) crossings[i >>> 5] |= 1 << (i & 31);
            }
        }
        // Spatial cells touch markers in random memory order. Walk only the
        // changed bits in registration order before writing scene state.
        if (preview) for (let word = 0; word < crossings.length; word++) {
            let bits = crossings[word];
            if (!bits) continue;
            crossings[word] = 0;
            while (bits) {
                const i = (word << 5) + 31 - Math.clz32(bits & -bits);
                preview(ids[i], !!inside[i], this.markers[i]);
                bits &= bits - 1;
            }
        }
        if (collected) for (let i = 0; i < inside.length; i++) if (inside[i]) collected.push(ids[i]);
    }

    clear(restore?: Preview) {
        if (restore) {
            for (let i = 0; i < this.ids.length; i++) if (this.inside[i]) restore(this.ids[i], false, this.markers[i]);
        }
        this.inside.fill(0);
        for (const cell of this.cells) cell.covered = false;
    }
}

// ─── Marker-side handler (call once from MarkerLayer) ────────

/**
 * Registers map-level event listeners that resolve which markers fall inside
 * a lasso rectangle and update their scene state in real time.
 */
export function registerLassoHandler(map: L.Map, ctx: LassoContext) {
    const stopWatching = watchLassoSelection();
    let index: LassoIndex | undefined;
    let preview: { update: Preview; selected: string[]; temporary: string[]; checked: string[]; deselect: boolean } | undefined;

    const getIndex = () => {
        const version = ctx.getMarkerVersion?.();
        if (!index || version === undefined || index.version !== version) {
            if (preview) index?.clear(preview.update);
            index = new LassoIndex(ctx, version);
        }
        return index;
    };
    const getPreview = (deselect: boolean): Preview => {
        const { selectedPoints: selected, temporarySelectedPoints: temporary } = useMarkerStore.getState();
        const checked = getActivePoints();
        if (preview) {
            if (preview.deselect === deselect && preview.selected === selected && preview.temporary === temporary
                && (preview.checked === checked || (!preview.checked.length && !checked.length))) return preview.update;
            // A store update during the drag invalidates even fully covered cells.
            onLassoClear();
        }
        const update: Preview = (id, inside, marker) => {
            if (!marker) return;
            if (deselect) {
                const state = getMarkerState(marker);
                if (inside && !state.checked && !state.appearing && !state.disappearing) {
                    setMarkerSelected(marker, hasId(temporary, id));
                    return;
                }
                setMarkerState(marker, inside
                    ? { selected: hasId(temporary, id), checked: false, appearing: false, disappearing: false }
                    : { selected: hasId(selected, id) || hasId(temporary, id), checked: hasId(checked, id) });
            } else if (!hasId(selected, id) && !hasId(checked, id)) {
                setMarkerSelected(marker, inside || hasId(temporary, id));
            }
        };
        preview = { update, selected, temporary, checked, deselect };
        return update;
    };
    const onLassoHighlight = (evt: unknown) => {
        const { bounds, deselect } = evt as { bounds: L.LatLngBounds; deselect: boolean };
        const update = getPreview(deselect);
        getIndex().update(bounds, update);
    };

    // ── talos:lassoSelect — final selection on pointer-up ──
    const onLassoSelect = (evt: unknown) => {
        const { bounds, collected, deselect, apply } = evt as {
            bounds: L.LatLngBounds;
            collected: string[];
            deselect: boolean;
            apply?: boolean;
        };
        // Pointer-up may arrive before the queued preview, or at a different
        // coordinate. Restore points outside its exact final bounds first.
        const update = preview || apply ? getPreview(deselect) : undefined;
        const current = getIndex();
        current.update(bounds, update, collected);
        current.clear();
        preview = undefined;
    };

    // ── talos:lassoClear — cancel / abort ──
    const onLassoClear = () => {
        // Revert all highlighted markers to their store-truth state
        const { selectedPoints: selected, temporarySelectedPoints: temporary } = useMarkerStore.getState();
        const checked = getActivePoints();
        index?.clear((id, _inside, marker) => {
            if (marker) setMarkerState(marker, {
                selected: hasId(selected, id) || hasId(temporary, id), checked: hasId(checked, id),
            });
        });
        preview = undefined;
    };

    // A cold first drag should not have to enumerate the region dictionary.
    // The version check in getIndex also covers imports after this idle task.
    let idle: number | undefined;
    const prepare = () => {
        if (ctx.getMarkerVersion && idle === undefined) {
            idle = window.requestIdleCallback?.(() => {
                idle = undefined;
                if (!preview) getIndex();
            });
        }
    };
    map.on('talos:regionSwitched', prepare);
    map.on('talos:lassoHighlight', onLassoHighlight);
    map.on('talos:lassoSelect', onLassoSelect);
    map.on('talos:lassoClear', onLassoClear);

    /** Call this to remove all listeners (e.g. when MarkerLayer is destroyed). */
    return () => {
        stopWatching();
        applied.delete(map);
        if (idle !== undefined) window.cancelIdleCallback(idle);
        map.off('talos:regionSwitched', prepare);
        map.off('talos:lassoHighlight', onLassoHighlight);
        map.off('talos:lassoSelect', onLassoSelect);
        map.off('talos:lassoClear', onLassoClear);
    };
}

// ─── Hook ────────────────────────────────────────────────────

export function useMapMultiSelect(map: L.Map | undefined) {
    const overlayRef = useRef<HTMLDivElement | null>(null);
    const startPx = useRef<{ x: number; y: number } | null>(null);
    const startLatLng = useRef<L.LatLng | null>(null);
    const dragging = useRef(false);
    /** Whether the current drag is in deselect mode (shift held) */
    const deselectMode = useRef(false);
    /** Timer for fadeout cleanup */
    const fadeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

    useEffect(() => {
        if (!map) return;

        const container = map.getContainer();
        const keyupWindows = new Set<Window>();
        let frame: number | undefined, frameWindow: Window | undefined;
        let pending: { clientX: number; clientY: number } | undefined;
        let unloaded = false, restoreDragging = false, restoreBoxZoom = false;
        const restoreHandlers = () => {
            if (restoreDragging) map.dragging.enable();
            if (restoreBoxZoom) map.boxZoom?.enable();
            restoreDragging = false; restoreBoxZoom = false;
        };
        const cancelPreview = () => {
            if (frame !== undefined) frameWindow?.cancelAnimationFrame(frame);
            frame = undefined; frameWindow = undefined; pending = undefined;
        };

        // Create persistent overlay element
        const overlay = container.ownerDocument.createElement('div');
        overlay.className = lassoStyles.lassoOverlay;
        overlay.style.display = 'none';
        container.appendChild(overlay);
        overlayRef.current = overlay;

        /** Show the overlay with the appropriate mode class */
        const showOverlay = (deselect: boolean) => {
            // Cancel any pending fadeout
            if (fadeTimerRef.current) {
                clearTimeout(fadeTimerRef.current);
                fadeTimerRef.current = null;
            }
            overlay.style.display = '';
            overlay.classList.remove(lassoStyles.fadeOut);
            overlay.classList.toggle(lassoStyles.selectMode, !deselect);
            overlay.classList.toggle(lassoStyles.deselectMode, deselect);
        };

        /** Trigger fadeout animation then hide */
        const fadeOutOverlay = () => {
            overlay.classList.add(lassoStyles.fadeOut);
            fadeTimerRef.current = setTimeout(() => {
                overlay.style.display = 'none';
                overlay.classList.remove(
                    lassoStyles.fadeOut,
                    lassoStyles.selectMode,
                    lassoStyles.deselectMode,
                );
                fadeTimerRef.current = null;
            }, 250); // match CSS transition duration
        };

        /** Update overlay position from pixel coords */
        const updateOverlayRect = (x1: number, y1: number, x2: number, y2: number) => {
            overlay.style.left = `${Math.min(x1, x2)}px`;
            overlay.style.top = `${Math.min(y1, y2)}px`;
            overlay.style.width = `${Math.abs(x2 - x1)}px`;
            overlay.style.height = `${Math.abs(y2 - y1)}px`;
        };

        // ── pointer down ──
        const onPointerDown = (e: PointerEvent) => {
            if (unloaded || dragging.current || !isModKeyPressed(e)) return;
            bindKeyupWindow(container.ownerDocument.defaultView ?? window);
            const rect = container.getBoundingClientRect();
            // Restore only handlers that this gesture temporarily disabled.
            restoreDragging = map.dragging.enabled();
            restoreBoxZoom = map.boxZoom?.enabled() ?? false;
            map.dragging.disable();
            if (map.boxZoom) map.boxZoom.disable();

            const px = e.clientX - rect.left;
            const py = e.clientY - rect.top;

            startPx.current = { x: px, y: py };
            startLatLng.current = map.containerPointToLatLng(L.point(px, py));
            dragging.current = true;
            deselectMode.current = e.shiftKey;

            showOverlay(e.shiftKey);
            updateOverlayRect(px, py, px, py);

            container.style.cursor = 'crosshair';
        };

        const preview = () => {
            frame = undefined; frameWindow = undefined;
            const pointer = pending; pending = undefined;
            if (!pointer || !dragging.current || !startPx.current || !startLatLng.current) return;
            const rect = container.getBoundingClientRect();
            const curX = pointer.clientX - rect.left;
            const curY = pointer.clientY - rect.top;

            // Update CSS overlay
            updateOverlayRect(startPx.current.x, startPx.current.y, curX, curY);

            // Compute geographic bounds for marker hit-testing
            const currentLatLng = map.containerPointToLatLng(L.point(curX, curY));
            const bounds = L.latLngBounds(startLatLng.current, currentLatLng);

            // Fire live highlight event so markers get visual feedback
            map.fire('talos:lassoHighlight', { bounds, deselect: deselectMode.current });
            existingCanvasSurface(map)?.flush();
        };

        // Raw pointer events can outnumber display frames. Rect layout, queries
        // and scene writes are coalesced together, rather than just the paint.
        const onPointerMove = (e: PointerEvent) => {
            if (!dragging.current) return;
            pending = e;
            if (frame === undefined) {
                frameWindow = container.ownerDocument.defaultView ?? window;
                frame = frameWindow.requestAnimationFrame(preview);
                existingCanvasSurface(map)?.deferFrame();
            }
        };

        // ── pointer up ──
        const onPointerUp = (e: PointerEvent) => {
            if (!dragging.current || !startPx.current || !startLatLng.current) return;
            const rect = container.getBoundingClientRect();
            dragging.current = false;
            cancelPreview();
            unbindKeyupWindows();
            container.style.cursor = '';
            restoreHandlers();

            const endX = e.clientX - rect.left;
            const endY = e.clientY - rect.top;

            const endLatLng = map.containerPointToLatLng(L.point(endX, endY));
            const bounds = L.latLngBounds(startLatLng.current, endLatLng);

            // Final feedback and membership use the pointer-up coordinate even
            // when the last move has not reached its animation frame.
            updateOverlayRect(startPx.current.x, startPx.current.y, endX, endY);
            fadeOutOverlay();
            startPx.current = null;
            startLatLng.current = null;

            // Ignore tiny drags (likely accidental)
            const size = map.latLngToContainerPoint(bounds.getNorthEast())
                .subtract(map.latLngToContainerPoint(bounds.getSouthWest()));
            if (Math.abs(size.x) < 10 && Math.abs(size.y) < 10) {
                map.fire('talos:lassoClear');
                return;
            }

            // Query marker layer for ids in bounds
            const collected: string[] = [];
            const isDeselect = deselectMode.current;
            map.fire('talos:lassoSelect', { bounds, collected, deselect: isDeselect, apply: true });

            if (collected.length === 0) return;

            const markerState = useMarkerStore.getState();

            const selected = markerState.selectedPoints;
            const checked = getActivePoints();
            let next: string[] | undefined;
            if (isDeselect) {
                // ── Deselect mode — reset ALL state back to normal ──
                next = commitLasso(collected, true);
                const toRemoveChecked = checked.length ? collected.filter((id) => hasId(checked, id)) : [];
                if (toRemoveChecked.length) {
                    commitPointProgress(`Uncollect ${toRemoveChecked.length} markers`, {
                        uncollect: toRemoveChecked,
                    });
                }
            } else {
                // ── Select mode — only add normal-state markers ──
                const normalIds = selected.length || checked.length
                    ? collected.filter((id) => !hasId(selected, id) && !hasId(checked, id)) : collected;

                next = commitLasso(normalIds, false);
            }
            if (next) applied.set(map, { from: selected, to: next, temporary: markerState.temporarySelectedPoints });
        };

        // ── Cancel on key up ──
        const onKeyUp = (e: KeyboardEvent) => {
            if (dragging.current && !isModKeyPressed(e)) {
                dragging.current = false;
                cancelPreview();
                unbindKeyupWindows();
                container.style.cursor = '';
                restoreHandlers();
                fadeOutOverlay();
                startPx.current = null;
                startLatLng.current = null;
                map.fire('talos:lassoClear');
            }
        };

        const bindKeyupWindow = (targetWindow: Window) => {
            if (keyupWindows.has(targetWindow)) return;
            targetWindow.addEventListener('keyup', onKeyUp);
            keyupWindows.add(targetWindow);
        };

        const unbindKeyupWindows = () => {
            keyupWindows.forEach((targetWindow) => {
                targetWindow.removeEventListener('keyup', onKeyUp);
            });
            keyupWindows.clear();
        };

        const onUnload = () => {
            unloaded = true; cancelPreview(); unbindKeyupWindows();
            if (dragging.current) map.fire('talos:lassoClear');
            dragging.current = false; startPx.current = null; startLatLng.current = null;
            container.style.cursor = '';
        };
        map.on('unload', onUnload);
        container.addEventListener('pointerdown', onPointerDown);
        container.addEventListener('pointermove', onPointerMove);
        container.addEventListener('pointerup', onPointerUp);

        return () => {
            map.off('unload', onUnload);
            container.removeEventListener('pointerdown', onPointerDown);
            container.removeEventListener('pointermove', onPointerMove);
            container.removeEventListener('pointerup', onPointerUp);
            cancelPreview();
            if (dragging.current) {
                dragging.current = false;
                container.style.cursor = '';
                if (!unloaded) { restoreHandlers(); map.fire('talos:lassoClear'); }
            }
            startPx.current = null; startLatLng.current = null;
            unbindKeyupWindows();
            if (fadeTimerRef.current) clearTimeout(fadeTimerRef.current);
            if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
            overlayRef.current = null;
        };
    }, [map]);
}
