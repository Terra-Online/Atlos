import { expect, it } from 'vitest';
import { layerPreviewUrl, mapViewUrl, readMapHistory, readMapScope, restoreMapEntry, supportedMapView, writeMapHistory } from './mapView';
import { readMapView } from './entry';

const scope = { regionKey: 'Valley_4', subregionKey: 'VL_5' };

it.each([
    'https://opendfieldmap.cn/',
    'https://opendfieldmap.org/layer/',
    'https://satellite.opendfieldmap.org/satellite/',
    'http://localhost:5173/',
    'http://127.0.0.1:5177/',
])('uses clean paths for each view when switching from %s', (source) => {
    for (const [view, path] of [['map', '/'], ['satellite', '/satellite/'], ['layers', '/layer/']] as const) {
        const url = mapViewUrl(view, { href: source });
        expect(url.href).toBe(new URL(path, source).href);
    }
});

it('keeps unrelated parameters and removes the previous view and point scope', () => {
    const url = mapViewUrl('map', {
        href: 'https://opendfieldmap.org/layer/?view=layers&r=VL&s=OP&x=abcdefg&auth_code=code',
    });
    expect(url.href).toBe('https://opendfieldmap.org/?auth_code=code');
    expect(mapViewUrl('map', { href: 'https://layer.opendfieldmap.org/layer/' }).pathname).toBe('/layer/');
});

it('opens the Layers entry or its standalone dev entry without an explicit view', () => {
    expect(readMapView(new URL('https://opendfieldmap.org/layer/'))).toBe('layers');
    expect(readMapView(new URL('http://127.0.0.1:5177/'), 'layers')).toBe('layers');
});

it.each(['layer.opendfieldmap.cn', 'layer.opendfieldmap.org'])('opens Layers from %s without a redirect', (host) => {
    expect(readMapView(new URL(`https://${host}/?r=WL`))).toBe('layers');
    expect(readMapView(new URL(`https://${host}/?view=map&r=WL`))).toBe('map');
    expect(readMapView(new URL(`https://${host}/?view=satellite&r=WL`))).toBe('satellite');
    expect(readMapView(new URL(`https://${host}.example.com/`))).toBe('map');
});

it('links ORG dioramas by point only, without carrying private query data across origins', () => {
    const target = { regionKey: 'Wuling', subregionKey: 'WL_10', pointId: '37900010119' };
    const link = layerPreviewUrl(target, { href: 'https://opendfieldmap.org/?s=SP&auth_code=secret#private' });
    expect(link.href).toBe('https://layer.opendfieldmap.org/0GxBmzc');
    expect(readMapView(link)).toBe('layers');
    expect(readMapView(new URL(link.href + '/'))).toBe('layers');
    expect(readMapView(new URL(link.href + '?view=map'))).toBe('map');
    expect(readMapView(new URL('https://opendfieldmap.org/0GxBmzc'))).toBe('map');
    expect(readMapView(new URL('https://layer.opendfieldmap.org/other/0GxBmzc'))).toBe('map');
    expect(layerPreviewUrl(target, { href: 'https://opendfieldmap.cn/' }).href)
        .toBe('https://opendfieldmap.cn/layer/?s=SP&p=37900010119');
});

it('restores the point with its exact subregion when opening a diorama preview', () => {
    const target = { regionKey: 'Wuling', subregionKey: 'WL_4', pointId: '200100000001' };
    const entry = layerPreviewUrl(target, { href: 'https://opendfieldmap.cn/satellite/?p=21' });
    expect(entry.pathname).toBe('/layer/');
    expect(entry.search).toBe('?s=MS&p=200100000001');
    expect(readMapScope(entry.searchParams)).toEqual(target);
    expect(readMapView(entry)).toBe('layers');
    expect(mapViewUrl('satellite', entry).search).toBe('');
});

it('opens Layers for the Dijiang main deck', () => {
    const target = { regionKey: 'Dijiang', subregionKey: 'DJ_1' };
    const entry = layerPreviewUrl(target, { href: 'https://opendfieldmap.cn/' });
    expect(readMapScope(entry.searchParams)).toEqual(target);
    expect(supportedMapView(target.regionKey, readMapView(entry))).toBe('layers');
});

it('keeps a saved subregion when restoring a region path without query parameters', () => {
    const history = { atlosMap: { view: 'map' as const, scope: { regionKey: 'Wuling', subregionKey: 'WL_11' } } };
    expect(restoreMapEntry({ pathname: '/r/WL/', search: '' }, history)).toEqual({
        entry: history.atlosMap,
    });
    expect(restoreMapEntry({ pathname: '/r/WL/', search: '?s=JY' }, history).explicit?.subregionKey).toBe('WL_1');
    expect(restoreMapEntry({ pathname: '/r/VL/', search: '' }, history).explicit).toEqual({
        regionKey: 'Valley_4', subregionKey: null,
    });
});

it('keeps a region path in the address bar and leaves the homepage alone', () => {
    window.history.replaceState(null, '', '/r/WL/');
    const summary = document.createElement('article');
    summary.id = 'region-summary';
    summary.dataset.region = 'WL';
    summary.textContent = 'Wuling';
    const template = document.createElement('template');
    template.id = 'region-summary-VL';
    template.innerHTML = '<h1>Valley IV</h1>';
    document.body.append(summary, template);
    try {
        writeMapHistory('map', { regionKey: 'Wuling', subregionKey: 'WL_11' });
        expect(window.location.pathname).toBe('/r/WL/');
        writeMapHistory('map', { regionKey: 'Valley_4', subregionKey: null });
        expect(window.location.pathname).toBe('/r/VL/');
        expect(summary.textContent).toBe('Valley IV');
        expect(document.body.hasAttribute('data-region-page')).toBe(true);
        writeMapHistory('satellite', { regionKey: 'Valley_4', subregionKey: null });
        expect(window.location.pathname).toBe('/satellite/');
        expect(document.body.hasAttribute('data-region-page')).toBe(false);
        window.history.replaceState(null, '', '/');
        writeMapHistory('map', { regionKey: 'Wuling', subregionKey: null });
        expect(window.location.pathname).toBe('/');
    } finally {
        summary.remove();
        template.remove();
        window.history.replaceState(null, '', '/');
    }
});

it('retains the Layers destination in history while dropping its launch parameters', () => {
    window.history.replaceState({ extra: true }, '', '/layer/?r=VL&s=OP&p=3400010026');
    try {
        const target = { ...scope, pointId: '3400010026' };
        writeMapHistory('layers', target);
        expect(window.location.search).toBe('');
        expect(readMapHistory(window.history.state)).toEqual({ view: 'layers', scope: target });
        expect(window.history.state).toMatchObject({ extra: true });
    } finally {
        window.history.replaceState(null, '', '/');
    }
});
