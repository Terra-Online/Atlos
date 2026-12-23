import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import LanguageModal from './language';
import type { FontRegion } from '@/lib/i18n/lang';
import { getCurrentLocale, i18nInitPromise, setLocale, SUPPORTED_LANGS } from '@/locale';
import { deferred, translate as t } from '../testFixtures';
import { installResizeObserver } from '../../../../test-support/browser';

const fonts = vi.hoisted(() => ({ region: vi.fn(), manifests: vi.fn(), switch: vi.fn<(region: FontRegion, guard: () => boolean) => Promise<void>>().mockResolvedValue(undefined), retry: vi.fn().mockResolvedValue(undefined), runs: vi.fn().mockResolvedValue(undefined) }));
vi.mock('@/locale/fontLoader', () => ({
    preloadFontRegion: fonts.region, preloadFontManifests: fonts.manifests,
    preloadFontRuns: fonts.runs, switchFontRegion: fonts.switch, retryPendingFontRegion: fonts.retry,
    registerFontRegion: () => ({ update: () => {}, stop: () => {} }),
}));
vi.mock('@/platform/pictureInPicture', async () => (await import('../testFixtures')).pipFixture);

beforeEach(async () => {
    installResizeObserver();
    fonts.switch.mockResolvedValue(undefined);
    await i18nInitPromise;
    await setLocale('en-US');
    vi.clearAllMocks();
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it('prepares fixed native-language labels before the picker opens', () => {
    const descriptor = Object.getOwnPropertyDescriptor(document, 'fonts');
    const load = vi.fn().mockResolvedValue([]);
    Object.defineProperty(document, 'fonts', { configurable: true, value: { load, ready: Promise.resolve() } });
    try {
        const view = render(<LanguageModal open={false} onClose={vi.fn()} />);
        expect(load).toHaveBeenCalledExactlyOnceWith("700 1rem 'Lang Origin'", '简体中文繁體中文日本語');
        expect(fonts.manifests).not.toHaveBeenCalled();
        view.rerender(<LanguageModal open onClose={vi.fn()} />);
        expect(load).toHaveBeenCalledTimes(1);
        expect(getCurrentLocale()).toBe('en-US');
    } finally {
        if (descriptor) Object.defineProperty(document, 'fonts', descriptor);
        else Reflect.deleteProperty(document, 'fonts');
    }
});

it('lists every supported locale as a radio and warms intent without changing the committed locale', async () => {
    const prepare = vi.fn().mockResolvedValue({});
    const warmFonts = vi.fn();
    render(<LanguageModal open onClose={vi.fn()} prepareLocale={prepare} preloadFonts={warmFonts} />);
    expect(screen.getAllByRole('radio')).toHaveLength(SUPPORTED_LANGS.length);
    expect(screen.getByRole('radio', { checked: true }).getAttribute('aria-label')).toBe(t('language.names.en-US'));
    expect(fonts.manifests).toHaveBeenCalledOnce();
    expect(fonts.region).not.toHaveBeenCalled();
    const row = screen.getByRole('radio', { name: t('language.names.ja-JP') });
    fireEvent.mouseEnter(row);
    fireEvent.focus(row);
    await act(async () => {});
    expect(prepare.mock.calls.filter(([lang]) => lang === 'ja-JP')).toHaveLength(2); // initial CJK catalog warmup plus row intent
    expect(warmFonts).toHaveBeenCalledWith('ja-JP');
    expect(getCurrentLocale()).toBe('en-US');
});

it('commits shared and app catalogs together and calls onSelected only for the winning choice', async () => {
    const japanese = deferred<{ language: string }>();
    const pendingFonts = deferred<void>();
    fonts.switch.mockReturnValue(pendingFonts.promise);
    const chinese = deferred<{ language: string }>();
    const prepare = vi.fn((lang: string) => lang === 'ja-JP' ? japanese.promise : lang === 'zh-CN' ? chinese.promise : Promise.resolve({ language: lang }));
    const commit = vi.fn();
    const selected = vi.fn();
    render(<LanguageModal open onClose={vi.fn()} prepareLocale={prepare} commitLocale={commit} onSelected={selected} />);
    const japaneseRow = screen.getByRole('radio', { name: t('language.names.ja-JP') });
    const chineseRow = screen.getByRole('radio', { name: t('language.names.zh-CN') });
    fireEvent.click(japaneseRow);
    expect(japaneseRow.getAttribute('aria-busy')).toBe('true');
    expect(japaneseRow.getAttribute('aria-checked')).toBe('false');
    fireEvent.click(chineseRow);
    expect(japaneseRow.hasAttribute('aria-busy')).toBe(false);
    expect(chineseRow.getAttribute('aria-busy')).toBe('true');
    expect(getCurrentLocale()).toBe('en-US');
    expect(commit).not.toHaveBeenCalled();
    expect(fonts.switch).toHaveBeenNthCalledWith(1, 'JP', expect.any(Function));
    expect(fonts.switch).toHaveBeenNthCalledWith(2, 'CN', expect.any(Function));
    expect(fonts.switch.mock.calls[0][1]()).toBe(false);
    await act(async () => { chinese.resolve({ language: 'zh-CN' }); await chinese.promise; });
    await waitFor(() => expect(getCurrentLocale()).toBe('zh-CN'));
    expect(commit).toHaveBeenCalledOnce();
    expect(commit).toHaveBeenCalledWith('zh-CN', { language: 'zh-CN' });
    expect(selected).toHaveBeenCalledOnce();
    expect(selected).toHaveBeenCalledWith('zh-CN');
    expect(chineseRow.hasAttribute('aria-busy')).toBe(false);
    await act(async () => { japanese.resolve({ language: 'ja-JP' }); await japanese.promise; });
    expect(getCurrentLocale()).toBe('zh-CN');
    expect(selected).toHaveBeenCalledOnce();
    expect(commit).toHaveBeenCalledOnce();
    expect(fonts.switch.mock.calls[1][1]()).toBe(true);
    pendingFonts.resolve();
});

it('keeps the old language after preparation fails and allows retrying the same row', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const prepare = vi.fn().mockResolvedValue({}).mockImplementationOnce(() => Promise.resolve({}));
    const selected = vi.fn();
    render(<LanguageModal open onClose={vi.fn()} prepareLocale={prepare} commitLocale={vi.fn()} onSelected={selected} />);
    prepare.mockRejectedValueOnce(new Error('app catalog unavailable'));
    fireEvent.click(screen.getByRole('radio', { name: t('language.names.ja-JP') }));
    await act(async () => {});
    await waitFor(() => expect(console.warn).toHaveBeenCalled());
    expect(getCurrentLocale()).toBe('en-US');
    expect(fonts.switch).toHaveBeenNthCalledWith(1, 'JP', expect.any(Function));
    expect(fonts.switch).toHaveBeenNthCalledWith(2, null, expect.any(Function));
    expect(screen.getByRole('radio', { name: t('language.names.ja-JP') }).hasAttribute('aria-busy')).toBe(false);
    expect(selected).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('radio', { name: t('language.names.ja-JP') }));
    await waitFor(() => expect(getCurrentLocale()).toBe('ja-JP'));
    expect(selected).toHaveBeenCalledWith('ja-JP');
});

it('retries pending font recovery without re-switching when the already selected locale is clicked', () => {
    const selected = vi.fn();
    render(<LanguageModal open onClose={vi.fn()} onSelected={selected} />);
    fireEvent.click(screen.getByRole('radio', { checked: true }));
    expect(fonts.retry).toHaveBeenCalledOnce();
    expect(fonts.switch).not.toHaveBeenCalled();
    expect(selected).not.toHaveBeenCalled();
});

it('treats a failed intent prefetch as optional and can still select that locale afterward', async () => {
    const prepare = vi.fn().mockResolvedValue({});
    render(<LanguageModal open onClose={vi.fn()} prepareLocale={prepare} />);
    prepare.mockRejectedValueOnce(new Error('prefetch offline'));
    act(() => screen.getByRole('radio', { name: t('language.names.de-DE') }).focus());
    await act(async () => {});
    expect(prepare).toHaveBeenCalledWith('de-DE');
    expect(getCurrentLocale()).toBe('en-US');
    fireEvent.click(screen.getByRole('radio', { name: t('language.names.de-DE') }));
    await waitFor(() => expect(getCurrentLocale()).toBe('de-DE'));
});

it('uses the latest app callbacks when the picker receives updated integration props', () => {
    const oldFonts = vi.fn();
    const newFonts = vi.fn();
    const oldPrepare = vi.fn().mockResolvedValue({});
    const newPrepare = vi.fn().mockResolvedValue({});
    const view = render(<LanguageModal open onClose={vi.fn()} preloadFonts={oldFonts} prepareLocale={oldPrepare} />);
    view.rerender(<LanguageModal open onClose={vi.fn()} preloadFonts={newFonts} prepareLocale={newPrepare} />);
    newPrepare.mockClear();
    act(() => screen.getByRole('radio', { name: t('language.names.de-DE') }).focus());
    expect(newFonts).toHaveBeenCalledWith('de-DE');
    expect(oldFonts).not.toHaveBeenCalled();
    expect(newPrepare).toHaveBeenCalledWith('de-DE');
});
