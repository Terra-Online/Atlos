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
const state = Symbol('canvas marker state');
export const visualChanged = Symbol('canvas visual change');
interface SceneMarker extends L.Marker {
  [state]?: Readonly<SceneState>;
  [visualChanged]?(): void;
}

export const getMarkerState = (marker: SceneMarker): Readonly<SceneState> => marker[state] ?? initial;

function publish(marker: SceneMarker, next: Readonly<SceneState>): void {
  marker[state] = next;
  // Avoid one registered Leaflet listener and a synthetic event object per
  // point. Pulse cancellation and other observers still receive the event.
  marker[visualChanged]?.();
  marker.fire('visualchange');
}

export function setMarkerSelected(marker: SceneMarker, value: boolean): void {
  const previous = getMarkerState(marker);
  if (previous.selected === value) return;
  if (previous === initial || previous === selected) publish(marker, value ? selected : initial);
  else publish(marker, { ...previous, selected: value });
}

/** State remains valid while a cluster represents a point or filters detach it. */
export function setMarkerState(marker: SceneMarker, patch: Partial<SceneState>): void {
  const previous = getMarkerState(marker);
  for (const key of Object.keys(patch) as (keyof SceneState)[]) {
    if (patch[key] !== previous[key]) {
      publish(marker, { ...previous, ...patch });
      return;
    }
  }
}
