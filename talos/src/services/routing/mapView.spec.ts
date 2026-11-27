import { expect, it } from 'vitest';
import { mapViewUrl, readMapScope } from './mapView';

const scope = { regionKey: 'Valley_4', subregionKey: 'VL_5' };
const locationFor = (href: string) => new URL(href);

it.each([
    ['https://opendfieldmap.cn/satellite/', 'https://opendfieldmap.cn/layer/'],
    ['https://opendfieldmap.org/', 'https://opendfieldmap.org/layer/'],
    ['https://satellite.opendfieldmap.cn/', 'https://opendfieldmap.cn/layer/'],
    ['https://satellite.opendfieldmap.org/', 'https://opendfieldmap.org/layer/'],
    ['https://satellite.oem.re/', 'https://layer.oem.re/'],
    ['http://localhost:5173/', 'http://127.0.0.1:5177/'],
])('opens Layers from %s with the selected region and subregion', (source, target) => {
    const url = mapViewUrl('layers', scope, locationFor(source));
    expect(url.href).toBe(target + '?view=layers&r=VL&s=VL_5');
    expect(readMapScope(url.searchParams)).toEqual(scope);
});

it.each([
    ['https://opendfieldmap.cn/layer/', 'https://opendfieldmap.cn/'],
    ['https://opendfieldmap.org/layer/', 'https://opendfieldmap.org/'],
    ['http://127.0.0.1:5177/', 'http://localhost:5173/'],
])('returns from %s to the selected map view', (source, target) => {
    expect(mapViewUrl('map', scope, locationFor(source)).href).toBe(target + '?view=map&r=VL&s=VL_5');
    expect(mapViewUrl('satellite', scope, locationFor(source)).href).toBe(target + '?view=satellite&r=VL&s=VL_5');
});
