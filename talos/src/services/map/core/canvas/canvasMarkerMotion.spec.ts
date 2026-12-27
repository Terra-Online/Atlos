import { describe, expect, it } from 'vitest';
import { curves, ease, MarkerMotionPool } from './canvasMarkerMotion';

describe('Marker appearance opacity', () => {
  it('keeps independent hover timing when a replacement icon reveals a previously hidden ring', () => {
    const pool = new MarkerMotionPool();
    const bare = pool.transition(pool.initial, 0, 0, true, false, false);
    const early = pool.transition(bare, 8, 1000, true, false, false);
    const late = pool.transition(bare, 8, 1100, true, false, false);
    // Both icons switch to framed artwork during one reconciliation.
    const a = pool.transition(early, 8, 1150, false, false, false);
    const b = pool.transition(late, 8, 1150, false, false, false);
    expect(a.ringAlpha.value(1150)).toBeGreaterThan(b.ringAlpha.value(1150));
    expect(a.ringAlpha.value(1150)).toBe(early.ringAlpha.value(1150));
    expect(b.ringAlpha.value(1150)).toBe(late.ringAlpha.value(1150));
  });

  it('stops hover repainting when the last visible part settles, including on a reversed hover', () => {
    const pool = new MarkerMotionPool();
    const hover = (noFrame: boolean, companion: boolean) => {
      const idle = pool.transition(pool.initial, 0, 0, noFrame, false, companion);
      return pool.transition(idle, 8, 1000, noFrame, false, companion);
    };
    const bare = hover(true, false), framed = hover(false, false), paired = hover(false, true);
    expect(bare.active(1001)).toBe(false);
    expect(framed.paintActive(1249)).toBe(true);
    expect(framed.active(1250)).toBe(false);
    expect(paired.paintActive(1349)).toBe(true);
    const leaving = pool.transition(paired, 0, 1200, false, false, true);
    expect(leaving.paintActive(1699)).toBe(true);
    expect(leaving.active(1700)).toBe(false);
    expect(pool.transition(bare, 32, 1200, true, false, false).pulseOnly(1201)).toBe(true);
  });

  it.each([{ noFrame: false, alpha: 0.3 }, { noFrame: true, alpha: 0.5 }])(
    'dims the completed cluster body and badge once: %j', ({ noFrame, alpha }) => {
      const pool = new MarkerMotionPool();
      const checked = pool.transition(pool.initial, 2, 1000, noFrame, true);
      expect(checked.opacity(1300)).toBe(alpha);
      expect(checked.imageAlpha.value(1300)).toBe(1);
    },
  );

  it.each([
    { noFrame: false, offLayer: false, alpha: 0.3 },
    { noFrame: false, offLayer: true, alpha: 0.3 },
    { noFrame: true, offLayer: false, alpha: 1 },
    { noFrame: true, offLayer: true, alpha: 1 },
  ])('joins the settled checked pose without a jump: %j', ({ noFrame, offLayer, alpha }) => {
    const pool = new MarkerMotionPool(), checked = 2 | (offLayer ? 4 : 0);
    const appearing = pool.transition(pool.initial, checked | 64, 1000, noFrame, false);
    expect(appearing.opacity(1000)).toBe(0);
    for (const elapsed of [25, 75, 125, 149]) {
      expect(appearing.opacity(1000 + elapsed)).toBeCloseTo(alpha * ease(elapsed / 150, curves.easeOut), 8);
    }
    expect(appearing.opacity(1150) - appearing.opacity(1149)).toBeLessThan(0.001);
    const settled = pool.transition(appearing, checked, 1150, noFrame, false);
    expect(settled.opacity(1150)).toBe(alpha);
    const disappearing = pool.transition(settled, checked | 128, 1200, noFrame, false);
    expect(disappearing.opacity(1200)).toBe(alpha);
    expect(disappearing.opacity(1275)).toBeCloseTo(alpha * (1 - ease(0.5, curves.easeIn)), 8);
    expect(disappearing.opacity(1350)).toBe(0);
  });
});
