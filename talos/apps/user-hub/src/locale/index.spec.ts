import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { flush } from '../testSetup';
import {
    getCurrentLocale,
    i18nInitPromise,
    setLocale,
    translateUI,
    useTranslateUI,
} from './index';
import {
    getCurrentLocale as getMainLocale,
    i18nInitPromise as mainReady,
    setLocale as setMainLocale,
    translateUI as translateMainUI,
} from '@main/locale';

const { switchFontRegion } = vi.hoisted(() => ({
    switchFontRegion: vi.fn((_region: string | null, _isCurrent: () => boolean) => Promise.resolve(undefined)),
}));
vi.mock('@main/locale/fontLoader', () => ({ switchFontRegion, preloadFontRuns: vi.fn() }));

const japanese = vi.hoisted(() => {
    let release!: () => void;
    const ready = new Promise<void>((resolve) => { release = resolve; });
    return { ready, release };
});
vi.mock('./data/ui/ja-JP.json', async (original) => {
    await japanese.ready;
    return original();
});

afterEach(async () => {
    vi.restoreAllMocks();
    await setLocale('en-US');
});

it('switches app labels and Chinese font regions without changing the main catalog', async () => {
    await Promise.all([i18nInitPromise, mainReady]);
    await setMainLocale('en-US');
    const node = document.createElement('div');
    document.body.append(node);
    const root = createRoot(node);
    const Label = () =>
        createElement('span', null, useTranslateUI()('userHub.tabs.profile'));
    try {
        await flush(() => root.render(createElement(Label)));
        expect(node.textContent).toBe('Personal info');
        await act(async () => {
            await setLocale('zh-TW');
        });
        expect(getCurrentLocale()).toBe('zh-HK');
        expect(node.textContent).toBe('個人資料');
        expect(switchFontRegion).toHaveBeenCalledWith(
            'HK',
            expect.any(Function),
        );
        expect(localStorage.getItem('talos:locale')).toBe('zh-HK');
        expect(document.documentElement.lang).toBe('zh-HK');
        expect(getMainLocale()).toBe('en-US');
        expect(translateMainUI('userHub.tabs.profile', 'absent')).toBe(
            'absent',
        );
        expect(translateMainUI('idcard.profile.title')).toBe('Profile');
    } finally {
        await flush(() => root.unmount());
        node.remove();
    }
});

it('loads the French catalog and preserves placeholders and missing-key fallbacks', async () => {
    await i18nInitPromise;
    await setLocale('fr-FR');
    expect(getCurrentLocale()).toBe('fr-FR');
    expect(translateUI('userHub.tabs.contributions')).toBe('Centre de contenu');
    expect(translateUI('userHub.avatarChoice')).toBe('Avatar {index}');
    expect(translateUI('missing.key', 'missing')).toBe('missing');
});

it('still switches language when locale storage is unavailable', async () => {
    await i18nInitPromise;
    vi.spyOn(window.localStorage, 'setItem').mockImplementation(() => {
        throw new Error('Storage unavailable');
    });
    await setLocale('zh-CN');
    expect(translateUI('userHub.tabs.contributions')).toBe('内容中心');
    expect(switchFontRegion).toHaveBeenCalledWith('CN', expect.any(Function));
});

it('keeps the newest locale and font request when an earlier catalog is slow', async () => {
    await i18nInitPromise;
    const older = setLocale('ja-JP');
    const staleGuard = switchFontRegion.mock.lastCall?.[1];
    await setLocale('zh-HK');
    japanese.release();
    await older;
    expect(staleGuard?.()).toBe(false);
    expect(switchFontRegion).toHaveBeenLastCalledWith('HK', expect.any(Function));
    expect(switchFontRegion.mock.lastCall?.[1]()).toBe(true);
    expect(getCurrentLocale()).toBe('zh-HK');
    expect(localStorage.getItem('talos:locale')).toBe('zh-HK');
    expect(document.documentElement.lang).toBe('zh-HK');
});

it('commits while fonts are pending and keeps the new locale when they fail', async () => {
    await i18nInitPromise;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    let reject!: (error: Error) => void;
    switchFontRegion.mockImplementationOnce(
        () => new Promise<undefined>((_resolve, fail) => { reject = fail; }),
    );
    await setLocale('zh-CN');
    expect(getCurrentLocale()).toBe('zh-CN');
    expect(document.documentElement.lang).toBe('zh-CN');
    expect(localStorage.getItem('talos:locale')).toBe('zh-CN');
    expect(translateUI('userHub.tabs.contributions')).toBe('内容中心');
    expect(warn).not.toHaveBeenCalled();
    reject(new Error('font unavailable'));
    await vi.waitFor(() => expect(warn).toHaveBeenCalledOnce());
    expect(getCurrentLocale()).toBe('zh-CN');
    expect(document.documentElement.lang).toBe('zh-CN');
});
