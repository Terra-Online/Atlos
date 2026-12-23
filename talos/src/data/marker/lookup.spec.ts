import { beforeEach, expect, it, vi } from 'vitest';
import encodedLookup from './lookup.json';
import { decodeLookup } from './lookupCodec.mjs';

const lookup = decodeLookup(encodedLookup);

beforeEach(() => vi.resetModules());

it('opens old Ruan Yi links at the same manual boss marker as new links', async () => {
    const markers = await import('./index');
    expect(await markers.getMarkerSubregion('23300000261')).toBe('WL_3');
    const point = await markers.findMarkerById('23300000261');
    expect(point).toMatchObject({ id: '68000000001', type: 'ruan_yi', subregId: 'WL_3' });
    expect(point).toBe(await markers.findMarkerById('68000000001'));
    expect(lookup.points).not.toHaveProperty('23300000261');
});

it('loads only the owning source shard for a shared point and reuses that result', async () => {
    const markers = await import('./index');
    const id = '2100500004';
    const point = await markers.findMarkerById(id);
    expect(point?.id).toBe(id);
    expect(Object.keys(markers.SUBREGION_MARKS_MAP)).toEqual(['VL_1']);
    expect(await markers.findMarkerById(id)).toBe(point);
});

it('rejects missing points and ambiguous archive types without loading map data', async () => {
    const markers = await import('./index');
    const ambiguous = Object.keys(lookup.archives).find((key) => lookup.archives[key] === null);
    expect(await markers.findMarkerById('not-a-point')).toBeNull();
    expect(await markers.findMarkerById('__proto__')).toBeNull();
    expect(await markers.findUniqueArchiveMarkerByType(ambiguous ?? '__proto__')).toBeNull();
    expect(Object.keys(markers.SUBREGION_MARKS_MAP)).toEqual([]);
});

it('resolves a startup region from the index before fetching point rows', async () => {
    const markers = await import('./index');
    expect(await markers.getMarkerSubregion('2100500004')).toBe('VL_1');
    expect(Object.keys(markers.SUBREGION_MARKS_MAP)).toEqual([]);
});

it('keeps legacy storage IDs without exposing unregistered rows as user points', async () => {
    const markers = await import('./index');
    const point = await markers.findMarkerById('2800000983');
    expect(point).toBeNull();
    expect(await markers.getMarkerSubregion('2800000983')).toBe('VL_7');
    expect(await markers.getMarkerIds()).toContain('2800000983');
    expect(markers.getLoadedSubregionMarkers('VL_7').some(marker => marker.id === '2800000983')).toBe(false);
    expect(Object.keys(markers.SUBREGION_MARKS_MAP)).toEqual(['VL_7']);
});

it('resolves a unique archive and a demonstration type without requesting the world', async () => {
    const markers = await import('./index');
    const type = Object.keys(lookup.archives).find((key) => lookup.archives[key] !== null)!;
    const point = await markers.findUniqueArchiveMarkerByType(type);
    expect(point?.type).toBe(type);
    expect(await markers.findFirstMarkerByType(type)).toBe(point);
    expect(Object.keys(markers.SUBREGION_MARKS_MAP)).toHaveLength(1);
});
