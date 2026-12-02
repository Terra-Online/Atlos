// Internal official visual contract; this is not a renderer customization API.
import styles from '@/services/map/core/marker/marker.module.scss';
import type { MarkerPainter } from './canvasMarkerPaint';

export const markerClasses: Record<string, string> = styles;

export function readMarkerStyles(painter: MarkerPainter, host: HTMLElement): void {
  const doc = host.ownerDocument, view = doc.defaultView;
  if (!view) return;
  const classes = markerClasses;
  // A short-lived probe reads official typography and decoration styles once.
  const probe = doc.createElement('div'), sub = doc.createElement('div');
  probe.className = classes.markerInner; probe.dataset.tier = 'L1';
  probe.style.cssText = 'position:absolute;visibility:hidden;width:32px;height:32px;pointer-events:none';
  sub.className = classes.subIconContainer; probe.append(sub); host.append(probe);
  // Official canvas typography is slightly smaller; retain our centered line box.
  // Read individual fields because the shorthand is empty with OpenType features.
  const font = (style: CSSStyleDeclaration, scale: number) => `${style.fontStyle} ${style.fontWeight} ${parseFloat(style.fontSize) * scale}px ${style.fontFamily}`;
  painter.font = font(view.getComputedStyle(probe, '::after'), 10.5 / 11);
  const count = doc.createElement('span'); count.className = classes.clusterCount;
  probe.classList.add(classes.clusterMarker); probe.append(count);
  painter.countFont = font(view.getComputedStyle(count), 11.5 / 12);
  const url = (pseudo: string) => view.getComputedStyle(sub, pseudo).backgroundImage.match(/^url\(["']?(.*?)["']?\)$/)?.[1] ?? '';
  painter.hoverDecoration = url('::before'); painter.selectedDecoration = url('::after');
  probe.remove();
  painter.preload(painter.hoverDecoration); painter.preload(painter.selectedDecoration);
}
