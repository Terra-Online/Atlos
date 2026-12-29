import { encodePointIdToken } from '@/services/routing/pointToken';
import { pointPath } from '@/services/noclip/route';
import { expect, it } from 'vitest';
import { areaPath, readLaunch } from './route';
import { REGION_DICT } from '@/data/map';
const catalog = 'https://cdn.opendfieldmap.org/world/releases/fixed/index.json';

it('leaves the main map namespace intact when sharing a World point', () => {
    const home = new URL('https://opendfieldmap.org/world/');
    expect(readLaunch(home, catalog).home).toBe(true);
    home.pathname = pointPath('9800000002', home.pathname);
    expect(home.pathname).toBe('/world/0Xn5Ku1');
    expect(readLaunch(home, catalog).point).toBe('9800000002');
    expect(() =>
        readLaunch(new URL('/world/other/0Xn5Ku1', home), catalog),
    ).toThrow('Invalid point token');
});
it('uses the configured release even when a share URL supplies deployment parameters', () => {
    const launch = readLaunch(
        new URL(
            'https://world.oem.re/' +
                encodePointIdToken('123') +
                '?release=old&oem=https://evil.test/data&session=old',
        ),
        catalog,
    );
    expect(launch.point).toBe('123');
    expect(launch.catalog).toBe(catalog);
});
it('resolves legacy Ruan Yi links before selecting the Wuling edition', () => {
    const old = new URL('https://world.oem.re/0V8vZjS');
    expect(readLaunch(old, catalog).point).toBe('68000000001');
    expect(pointPath(readLaunch(old, catalog).point)).toBe('/0eG1hdS');
});

it('opens an overview from the short region link or default entry', () => {
    expect(
        readLaunch(new URL('https://world.oem.re/?region=DJ_1'), catalog),
    ).toMatchObject({ region: 'Dijiang', subregion: 'DJ_1', point: '' });
    expect(readLaunch(new URL('https://world.oem.re/'), catalog).region).toBe(
        'Valley_4',
    );
    for (const query of [
        '?region=invalid',
        '?region=',
        '?region=__proto__',
        '?region=WL_2&region=VL_1',
        'rBadArea',
    ]) {
        expect(
            readLaunch(new URL('https://world.oem.re/' + query), catalog),
        ).toMatchObject({
            region: 'Valley_4',
            subregion: 'VL_1',
            point: '',
            home: true,
        });
    }
    expect(() =>
        readLaunch(new URL('https://world.oem.re/'), undefined),
    ).toThrow('not configured');
});

it('round-trips distinct overview links without publishing internal area identifiers', () => {
    const links = new Set<string>();
    for (const [region, entry] of Object.entries(REGION_DICT)) {
        for (const subregion of entry.subregions) {
            const path = areaPath(subregion, '/world/0Xn5Ku1');
            expect(path.startsWith('/world/')).toBe(true);
            expect(path).not.toContain(subregion);
            expect(path).not.toContain('?');
            expect(links.has(path)).toBe(false);
            links.add(path);
            const link = new URL(path, 'https://opendfieldmap.org');
            expect(readLaunch(link, catalog)).toMatchObject({
                region,
                subregion,
                point: '',
            });
        }
    }
    expect(areaPath('VL_1')).toBe('/');
    expect(
        readLaunch(
            new URL('https://world.oem.re/0Xn5Ku1?region=invalid'),
            catalog,
        ).point,
    ).toBe('9800000002');
});

it('round-trips OEM short tokens and rejects invalid tokens instead of selecting a different point', () => {
    const id = '9800000001';
    const url = new URL(pointPath(id), 'https://world.oem.re');
    expect(url.pathname).toBe('/' + encodePointIdToken(id));
    expect(url.search).toBe('');
    expect(readLaunch(url, catalog).point).toBe(id);
    expect(() =>
        readLaunch(new URL('https://world.oem.re/invalid!'), catalog),
    ).toThrow('Invalid point token');
});
