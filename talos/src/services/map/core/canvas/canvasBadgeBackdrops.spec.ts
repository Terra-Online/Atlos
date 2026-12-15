import { expect, it, vi } from 'vitest';
import { BadgeBackdrops } from './canvasBadgeBackdrops';

it('leaves rendering to Canvas without CSS backdrop support', () => {
    vi.stubGlobal('CSS', { supports: () => false });
    try {
        expect(BadgeBackdrops.create(document.createElement('div'))).toBeUndefined();
    } finally {
        vi.unstubAllGlobals();
    }
});

it('bounds the number of filters, reuses moving plates, and retires offscreen plates', () => {
    vi.stubGlobal('CSS', { supports: (property: string, value: string) => property === '-webkit-backdrop-filter' && value === 'blur(1px)' });
    try {
        const pane = document.createElement('div');
        const badges = BadgeBackdrops.create(pane)!;
        const places = Array.from({ length: 100 }, (_, x) => ({ owner: {}, x, y: 7, width: 18, height: 18 }));
        badges.sync(places);
        expect(pane.children).toHaveLength(64);
        const retained = pane.children[1] as HTMLElement;
        expect(retained.getAttribute('aria-hidden')).toBe('true');
        badges.sync([{ ...places[1], x: 15, y: 30, width: 24, height: 24 }]);
        expect(pane.children).toHaveLength(1);
        expect(pane.firstElementChild).toBe(retained);
        expect(retained.style.transform).toBe('translate(15px, 30px)');
        expect(retained.style.width).toBe('24px');
        expect(retained.style.height).toBe('24px');
        badges.remove(places[1].owner);
        expect(pane.children).toHaveLength(0);
        badges.sync(places);
        badges.clear();
        expect(pane.children).toHaveLength(0);
    } finally {
        vi.unstubAllGlobals();
    }
});
