import { describe, expect, it } from 'vitest';
import { HoverOrder } from './canvasOcclusion';

describe('hover occlusion', () => {
  it('promotes in 110ms and returns to the base order in 140ms', () => {
    const order = new HoverOrder<string>();
    order.retarget('A', 0);
    expect(order.layers(0)[0]).toEqual({ top: undefined, weight: 1 });
    expect(order.layers(55).find(layer => layer.top === 'A')?.weight).toBeGreaterThan(0.5);
    expect(order.active(109)).toBe(true);
    expect(order.layers(110)).toEqual([{ top: 'A', weight: 1 }]);

    order.retarget(undefined, 110);
    expect(order.active(249)).toBe(true);
    expect(order.layers(250)).toEqual([{ top: undefined, weight: 1 }]);
  });

  it('continues from the current pixels when interrupted by a third order or reversed', () => {
    const order = new HoverOrder<string>();
    const visible = (now: number) => order.layers(now).filter(layer => layer.weight > 0);
    order.retarget('A', 0);
    const first = visible(40);
    order.retarget('B', 40);
    expect(visible(40)).toEqual(first);
    expect(visible(68)).toHaveLength(3);

    const second = visible(68);
    order.retarget('A', 68);
    expect(visible(68)).toEqual(second);
    expect(visible(178)).toEqual([{ top: 'A', weight: 1 }]);
  });
});
