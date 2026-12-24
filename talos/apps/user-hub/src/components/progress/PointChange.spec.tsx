import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { readShortPointLink } from '@main/services/routing/runtime';
import PointChange from './PointChange';

vi.mock('@hub/locale', () => ({ useTranslateUI: () => (key: string) => key }));
vi.mock('@main/locale', () => ({ useTranslateGame: () => () => '' }));
afterEach(() => {
    vi.unstubAllGlobals();
    cleanup();
});

it.each([
    ['opendfieldmap.cn', 'opendfieldmap.cn'],
    ['opendfieldmap.org', 'oem.re'],
])(
    'opens the original point from %s without exposing a raw ID',
    async (hostname, expected) => {
        const original = window;
        vi.stubGlobal(
            'window',
            new Proxy(original, {
                get: (target, key): unknown =>
                    key === 'location'
                        ? { hostname }
                        : Reflect.get(target, key),
            }),
        );
        const id = '2100500004';
        render(<PointChange change={{ id, added: true }} />);
        const link = await screen.findByRole<HTMLAnchorElement>('link', {
            name: 'userHub.progress.view',
        });
        const url = new URL(link.href);
        expect(url.hostname).toBe(expected);
        expect(readShortPointLink(url)?.pointId).toBe(id);
        expect(screen.queryByText(id)).toBeNull();
    },
);
