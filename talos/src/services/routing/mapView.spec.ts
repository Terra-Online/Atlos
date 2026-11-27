import { expect, it } from 'vitest';
import { mapViewUrl, readMapScope } from './mapView';
import { readMapView } from './entry';

const scope = { regionKey: 'Valley_4', subregionKey: 'VL_5' };

it.each([
    'https://opendfieldmap.cn/',
    'https://opendfieldmap.org/layer/',
    'https://satellite.opendfieldmap.org/satellite/',
    'http://localhost:5173/',
    'http://127.0.0.1:5177/',
])('restores a switched mode on the same entry %s', (source) => {
    for (const view of ['map', 'satellite', 'layers'] as const) {
        const url = mapViewUrl(view, scope, { href: source });
        expect(url.href).toBe(source + '?view=' + view + '&r=VL&s=VL_5');
        expect(readMapScope(url.searchParams)).toEqual(scope);
        expect(readMapView(url)).toBe(view);
    }
});

it('keeps unrelated parameters and removes the previous view and point scope', () => {
    const url = mapViewUrl('map', { regionKey: 'Dijiang', subregionKey: 'VL_5' }, {
        href: 'https://opendfieldmap.org/layer/?view=layers&r=VL&s=VL_5&x=abcdefg&auth_code=code',
    });
    expect(url.search).toBe('?auth_code=code&view=map&r=DJ');
});

it('opens the Layers entry or its standalone dev entry without an explicit view', () => {
    expect(readMapView(new URL('https://opendfieldmap.org/layer/'))).toBe('layers');
    expect(readMapView(new URL('http://127.0.0.1:5177/'), 'layers')).toBe('layers');
});
