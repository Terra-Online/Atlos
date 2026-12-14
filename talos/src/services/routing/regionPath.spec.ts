import { expect, it } from 'vitest';
import { getPathPointToken, readRegionPageCode } from './path';
import { parseUrlState } from './parse';
import { generateShareUrl } from './share';
import useRegion from '@/store/region';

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
    useRegion.setState({ currentRegionKey: 'Wuling', currentSubregionKey: null });
    window.history.replaceState(null, '', '/r/WL/');
    try {
        const url = new URL(generateShareUrl());
        expect(url.pathname).toBe('/');
        expect(url.searchParams.get('r')).toBe('WL');
    } finally {
        window.history.replaceState(null, '', '/');
    }
});
