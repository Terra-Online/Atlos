import { describe, expect, it, vi } from 'vitest';
import type { IMarkerType } from '@/data/marker';
import { MarkerPainter } from '@/services/map/core/canvas/canvasMarkerPaint';
import { MARKER_ICON_DICT } from './markerRenderer';
import { createClusterArt } from './markerIcon';

vi.mock('@/data/marker', async (importOriginal) => {
    const original = await importOriginal<typeof import('@/data/marker')>();
    const type: IMarkerType = {
        key: 'bounce_device',
        category: { main: 'general', sub: 'facility' },
    };
    return {
        ...original,
        MARKER_TYPE_DICT: {
            ...original.MARKER_TYPE_DICT,
            bounce_device: type,
            empty_icon: { ...type, key: 'empty_icon', icon: '' },
            explicit_icon: { ...type, key: 'explicit_icon', icon: 'device' },
            ferrium_spot: { ...type, key: 'ferrium_spot', subIcon: 'mine_spot' },
        },
    };
});

describe('Marker artwork', () => {
    it('renders an empty-icon marker without waiting for a missing image', () => {
        const icon = MARKER_ICON_DICT.empty_icon;
        const painter = new MarkerPainter(1, () => {});
        try {
            expect(icon.art.image).toBe('');
            expect(icon.art.noFrame).toBe(false);
            expect(painter.isArtReady(icon.art)).toBe(true);
        } finally {
            painter.dispose();
        }
    });

    it('preserves default, explicit and gathering artwork paths', () => {
        expect(MARKER_ICON_DICT.bounce_device.art.image).toBe('/assets/images/item/bounce_device.webp');
        expect(MARKER_ICON_DICT.explicit_icon.art.image).toBe('/assets/images/item/device.webp');
        const gathering = MARKER_ICON_DICT.ferrium_spot;
        expect(gathering.art.image).toBe('/assets/images/marker/ferrium_spot.webp');
        expect(gathering.art.subImage).toBe('/assets/images/marker/sub/mine_spot.webp');
        const collapsed = createClusterArt({ key: 'ferrium_spot', category: { main: 'general', sub: 'collection' }, subIcon: 'mine_spot' }, 8);
        expect(collapsed.image).toBe(gathering.art.image);
        expect(collapsed.subImage).toBe('');
    });

    it('keeps framed and crate gauges on their outlines, and moves other unframed gauges into the badge', () => {
        const category = { main: 'general', sub: 'collection' } as const;
        expect(createClusterArt({ key: 'aurylene', category }, 8).progressShape).toBeUndefined();
        expect(createClusterArt({ key: 'crate_ii', category, noFrame: true }, 8).progressShape).toBe('diamond');
        expect(createClusterArt({ key: 'fixture', category, noFrame: true }, 8).progressShape).toBe('badge');
    });

    it('loads the resized Boing Mushroom through a fresh framed artwork URL', () => {
        const art = MARKER_ICON_DICT.boing_mushroom.art;
        expect(art.image).toBe('/assets/images/item/boing_mushroom.webp?v=460ea91d9b2c');
        expect(art.noFrame).toBe(false);
    });
});
