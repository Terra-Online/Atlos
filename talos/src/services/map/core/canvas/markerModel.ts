import L from 'leaflet';
import type { MarkerArt } from '@/services/map/core/canvas/canvasMarkerPaint';
import type { MarkerState } from '@/services/map/core/canvas/canvasMarkerMotion';

/** Leaflet retains icon anchors; the scene consumes artwork without creating an icon element. */
export class SceneIcon extends L.DivIcon {
  readonly detail?: () => string;
  constructor(readonly art: MarkerArt, readonly label: string, { detail, ...options }: L.DivIconOptions & { detail?: () => string } = {}) {
    super({ iconSize: art.noFrame ? [50, 50] : [32, 32],
      iconAnchor: art.noFrame ? [25, 25] : [16, 32], popupAnchor: [0, 0], tooltipAnchor: [0, 0], ...options, html: false });
    this.detail = detail;
  }
}

export interface SceneState extends MarkerState {
  completed: boolean;
  opacity: number;
  tier: string;
}
const initial: Readonly<SceneState> = Object.freeze({ selected: false, checked: false, offLayer: false,
  hover: false, focus: false, pulsing: false, appearing: false, disappearing: false,
  completed: false, opacity: 1, tier: '' });
const selected = Object.freeze({ ...initial, selected: true });
const appearing = Object.freeze({ ...initial, appearing: true });
const state = Symbol('canvas marker state');
export const visualChanged = Symbol('canvas visual change');
export interface SceneMarker extends L.Marker {
  [state]?: Readonly<SceneState>;
  [visualChanged]?(selectionOnly: boolean): void;
}

export const getMarkerState = (marker: SceneMarker): Readonly<SceneState> => marker[state] ?? initial;

function publish(marker: SceneMarker, next: Readonly<SceneState>, selectionOnly = false): void {
  marker[state] = next;
  // Avoid one registered Leaflet listener and a synthetic event object per
  // point. Pulse cancellation and other observers still receive the event.
  marker[visualChanged]?.(selectionOnly);
  marker.fire('visualchange');
}

export function setMarkerSelected(marker: SceneMarker, value: boolean): void {
  const previous = getMarkerState(marker);
  if (previous.selected === value) return;
  if (previous === initial || previous === selected) publish(marker, value ? selected : initial, true);
  else publish(marker, { ...previous, selected: value }, true);
}

/** State remains valid while a cluster represents a point or filters detach it. */
export function setMarkerState(marker: SceneMarker, patch: Partial<SceneState>): void {
  const previous = getMarkerState(marker);
  const keys = Object.keys(patch) as (keyof SceneState)[];
  if (keys.length === 1 && keys[0] === 'appearing') {
    if (previous === initial && patch.appearing) return publish(marker, appearing);
    if (previous === appearing && !patch.appearing) return publish(marker, initial);
  }
  for (const key of keys) {
    if (patch[key] !== previous[key]) {
      publish(marker, { ...previous, ...patch });
      return;
    }
  }
}
