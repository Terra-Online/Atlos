import { expect, it } from 'vitest';
import { MarkerCoverage } from './canvasCoverage';

it('only clips pixels inside a later opaque marker throughout the supported zoom range', () => {
  const coverage = new MarkerCoverage(4, -10, -10, 20, 20);
  const full = { x: -30, y: -30, width: 60, height: 66 };
  // Cover the entire right edge, not just the middle of the marker.
  const centers = [4, 6, 8].flatMap(x => [-8, -6, -4, -2, 0, 2, 4, 6, 8, 10].map(y => ({ x, y })));
  expect(coverage.clip(0, 0, full)).toEqual(full);
  for (const { x, y } of centers) coverage.cover(x, y);
  const cut = coverage.clip(0, 0, full);
  expect(cut?.width).toBeLessThan(full.width);
  for (const zoom of [coverage.min, 4, coverage.max]) {
    let missing = 0;
    for (let y = -30; y < 36; y += 0.5) for (let x = -30; x < 30; x += 0.5) {
      if (cut && x >= cut.x && x < cut.x + cut.width && y >= cut.y && y < cut.y + cut.height) continue;
      if (!centers.some(c => Math.hypot(x - c.x * zoom, y - c.y * zoom) <= 13)) missing++;
    }
    expect(missing).toBe(0);
  }
  for (let i = -10; i <= 10; i += 2) for (let j = -10; j <= 10; j += 2) coverage.cover(i, j);
  expect(coverage.clip(0, 0, full)).toBeUndefined();
  expect(coverage.clip(20, 20, full)).toEqual(full);
});
