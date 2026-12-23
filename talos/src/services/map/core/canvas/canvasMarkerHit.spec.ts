import { describe, expect, it } from 'vitest';
import { DESKTOP_HIT_PADDING, TOUCH_HIT_PADDING, markerHitDistance } from './canvasMarkerHit';
import { companionHits, framelessHits } from './canvasHitAtlas';
import type { MarkerArt } from './canvasMarkerPaint';
import markerTypes from '@/data/marker/type.json';

const none = { countBadge: () => undefined, tierBadge: () => undefined, companionBounds: () => undefined };
const art = (key: string, extra: Partial<MarkerArt> = {}): MarkerArt => ({
  image: `/assets/images/item/${key}.webp?v=fixture`, subImage: '', noFrame: true, tier: '', ...extra,
});
const distance = (icon: MarkerArt, x: number, y: number, selected = 0, parts: Parameters<typeof markerHitDistance>[0] = none) =>
  markerHitDistance(parts, icon, x, y, selected, TOUCH_HIT_PADDING);
const inside = (icon: MarkerArt, x: number, y: number) => distance(icon, x, y) <= DESKTOP_HIT_PADDING;

describe('Marker hit geometry', () => {
  it('covers the registered frameless atlas without a blanket 50px square', () => {
    const registered = Object.values(markerTypes).filter(type => 'noFrame' in type && type.noFrame && !('subIcon' in type));
    // New or renamed icons must get an authored outline, not silently use the fallback.
    expect([...framelessHits.keys()].sort()).toEqual(registered.map(({ key }) => key).sort());
    const subIcons = Object.values(markerTypes).flatMap(type => 'subIcon' in type ? [type.subIcon] : []);
    expect([...companionHits.keys()].sort()).toEqual([...new Set(subIcons)].sort());
    for (const { key } of registered) {
      const icon = art(key);
      expect(distance(icon, 0, 0), key).toBeLessThan(0);
      for (const far of [[-24, -24], [-24, 24], [24, -24], [24, 24]])
        expect(inside(icon, far[0], far[1]), key).toBe(false);
    }
    expect(inside(art('unknown-next-release'), 14, 0)).toBe(true);
    expect(inside(art('unknown-next-release'), 20, 0)).toBe(false);
    expect(inside(art('', { image: '' }), 0, 0)).toBe(false);
  });

  it('keeps the atlas silhouettes distinct and their inner designs solid', () => {
    const gather = art('gather'), chest = art('crate_ii'), butterfly = art('guiding_butterflies'), rope = art('rope');
    expect(inside(gather, -13, 8)).toBe(true);
    expect(inside(gather, -18, -18)).toBe(false);
    expect(inside(gather, 0, 0)).toBe(true); // Do not reproduce the gaps between the three triangles.
    expect(inside(chest, 15, 0)).toBe(true);
    expect(inside(chest, 13, 13)).toBe(false);
    expect(inside(butterfly, 12, -11)).toBe(true);
    expect(inside(butterfly, 12, 11)).toBe(false);
    expect(inside(rope, -7, -9)).toBe(true);
    expect(inside(rope, 2, 11)).toBe(true);
    expect(inside(rope, -8, 11)).toBe(false);
    const talosite = art('talosite'), teleport = art('tp_point');
    expect(inside(talosite, -13, -13)).toBe(true);
    expect(inside(talosite, -13, 11)).toBe(false);
    expect(inside(teleport, 0, 14)).toBe(true);
    expect(inside(teleport, 11, 11)).toBe(false);
  });

  it('keeps companion targets disconnected and omits the sub-image unless drawable', () => {
    for (const key of ['ore_spot', 'gas_spot', 'plant_spot', 'mine_spot']) {
      const icon = art('ferrium_spot', { noFrame: false, subImage: `/assets/images/marker/sub/${key}.webp` });
      const loaded = { ...none, companionBounds: () => ({ x: 16, y: -20, width: 40, height: 40 }) };
      expect(distance(icon, 36, 0, 0, loaded), key).toBeLessThan(0);
      expect(distance(icon, 21, 8, 0, loaded), key).toBeGreaterThan(DESKTOP_HIT_PADDING);
      expect(distance(icon, 54, 17, 0, loaded), key).toBeGreaterThan(DESKTOP_HIT_PADDING);
      expect(distance(icon, 36, 0), key).toBeGreaterThan(TOUCH_HIT_PADDING);
    }
    const collapsed = art('ferrium_spot', { noFrame: false, count: '6', progress: 1 });
    expect(distance(collapsed, 36, 0)).toBeGreaterThan(TOUCH_HIT_PADDING);
    expect(inside(collapsed, 0, 0)).toBe(true);
  });

  it('rotates the narrow pointer with selection and uses round badge edges', () => {
    const framed = art('originium_spot', { noFrame: false, subImage: '/assets/images/marker/sub/ore_spot.webp' });
    expect(distance(framed, 0, 24)).toBeLessThan(0);
    expect(distance(framed, 24, 0)).toBeGreaterThan(DESKTOP_HIT_PADDING);
    expect(distance(framed, 24, 0, 1)).toBeLessThan(0);
    expect(distance(framed, 0, 24, 1)).toBeGreaterThan(DESKTOP_HIT_PADDING);
    const cluster = art('gather', { progressShape: 'badge', count: '123' });
    const badge = { ...none, countBadge: () => ({ x: -10, y: -25, width: 34, height: 34, baseline: 0, version: 0 }) };
    expect(distance(cluster, 7, -24, 0, badge)).toBeLessThan(0);
    expect(distance(cluster, 23, -24, 0, badge)).toBeGreaterThan(DESKTOP_HIT_PADDING);
    const tier = { ...none, tierBadge: () => ({ x: 6, y: -23, width: 18, height: 16, baseline: 0, version: 0 }) };
    expect(distance(framed, 16, -22, 0, tier)).toBeLessThan(0);
  });
});
