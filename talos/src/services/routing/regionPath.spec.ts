import { expect, it } from 'vitest';
import { getPathPointToken, readRegionPageCode } from './path';
import { parseUrlState } from './parse';
import { generateShareUrl } from './share';
import useRegion from '@/store/region';
import { readRegionPathScope, restoreMapEntry, writeMapHistory } from './mapView';

it('keeps an indexed area on reload and overrides a different saved area', () => {
    const location = { pathname: '/r/WL/OD/', search: '' };
    const scope = { regionKey: 'Wuling', subregionKey: 'WL_11' };
    expect(parseUrlState(location)).toMatchObject({ ...scope, regionFromPath: true });
    expect(readRegionPathScope('/r/WL_11/')).toBeUndefined();
    expect(readRegionPathScope('/r/VL/OD/')).toBeUndefined();
    expect(readRegionPathScope('/r/WL/WL/')).toEqual({ regionKey: 'Wuling', subregionKey: 'WL_2' });
    expect(parseUrlState({ pathname: '/', search: '?r=WL&s=WL_11' }).subregionKey).toBeNull();
    expect(restoreMapEntry(location, { atlosMap: { view: 'map', scope: { ...scope, subregionKey: 'WL_2' } } }).explicit).toEqual(scope);
    window.history.replaceState(null, '', location.pathname);
    try {
        writeMapHistory('map', scope);
        expect(window.location.pathname).toBe(location.pathname);
    } finally {
        window.history.replaceState(null, '', '/');
    }
});

it('does not treat a region page as a point token', () => {
    expect(readRegionPageCode('/r/WL/')).toBe('WL');
    expect(readRegionPageCode('/r/NO/')).toBeNull();
    expect(getPathPointToken('/r/WL/')).toBeNull();
    expect(getPathPointToken('/AbC1234/')).toBe('AbC1234');
    expect(readRegionPageCode('/AbC1234/')).toBeNull();
    expect(parseUrlState({ pathname: '/r/DJ/', search: '' })).toMatchObject({
        regionKey: 'Dijiang',
        regionFromPath: true,
        pathPointToken: null,
    });
    expect(parseUrlState({ pathname: '/r/DJ/', search: '?r=WL' }).regionFromPath).toBe(false);
});

it('shares a region page as a query-string card', () => {
    useRegion.setState({ currentRegionKey: 'Wuling', currentSubregionKey: 'WL_11' });
    window.history.replaceState(null, '', '/r/WL/');
    try {
        const url = new URL(generateShareUrl());
        expect(url.pathname).toBe('/');
        expect(url.searchParams.get('r')).toBe('WL');
        expect(url.searchParams.get('s')).toBe('OD');
    } finally {
        window.history.replaceState(null, '', '/');
    }
});
