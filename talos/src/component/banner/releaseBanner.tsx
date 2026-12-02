import { useEffect, useState } from 'react';
import { useTranslateUI } from '@/locale';
import { useTheme } from '@/platform/useTheme';
import { PillButton } from '@/component/button/button';
import Banner from './banner';

const CHECK_INTERVAL = 60_000;

function moduleEntry(page: Document, base: string): URL | undefined {
    // The font bootstrap inserts a separate module before Vite's application entry.
    const scripts = page.querySelectorAll('script[type="module"][src]');
    const src = scripts.item(scripts.length - 1)?.getAttribute('src');
    if (!src || !URL.canParse(src, base)) return undefined;
    const url = new URL(src, base);
    return url.pathname.endsWith('.js') ? url : undefined;
}

export default function ReleaseBanner({ entry }: { entry: string }) {
    const t = useTranslateUI();
    const schema = useTheme() === 'dark' ? 'light' : 'dark';
    const [available, setAvailable] = useState(false);

    useEffect(() => {
        if (!import.meta.env.PROD) return undefined;
        const current = moduleEntry(document, document.baseURI);
        if (!current) return undefined;
        const controller = new AbortController();
        let lastCheck = -Infinity;
        let pending = false;
        const check = () => {
            if (pending || document.hidden || navigator.onLine === false) return;
            const now = Date.now();
            if (now - lastCheck < CHECK_INTERVAL) return;
            lastCheck = now;
            pending = true;
            const url = new URL(entry, window.location.origin);
            void fetch(url, {
                cache: 'no-store',
                redirect: 'error',
                headers: { Accept: 'text/html' },
                signal: AbortSignal.any([controller.signal, AbortSignal.timeout(8_000)]),
            }).then(async (response) => {
                if (response.status !== 200 || !response.headers.get('Content-Type')?.startsWith('text/html')) return;
                const page = new DOMParser().parseFromString(await response.text(), 'text/html');
                const latest = moduleEntry(page, url.href);
                // Each channel serves its own app entry. A challenge or other app is not a release signal.
                if (!latest || new URL('.', latest).href !== new URL('.', current).href || controller.signal.aborted) return;
                setAvailable(latest.href !== current.href);
            }).catch(() => undefined).finally(() => { pending = false; });
        };
        window.addEventListener('focus', check);
        window.addEventListener('online', check);
        window.addEventListener('vite:preloadError', check);
        const onPageShow = (event: PageTransitionEvent) => { if (event.persisted) check(); };
        window.addEventListener('pageshow', onPageShow);
        document.addEventListener('visibilitychange', check);
        return () => {
            controller.abort();
            window.removeEventListener('focus', check);
            window.removeEventListener('online', check);
            window.removeEventListener('vite:preloadError', check);
            window.removeEventListener('pageshow', onPageShow);
            document.removeEventListener('visibilitychange', check);
        };
    }, [entry]);

    const chinese = document.documentElement.lang.toLowerCase().startsWith('zh');
    const message = t('common.releaseAvailable') || (chinese ? '新版本已发布。' : 'An update is available.');
    const label = t('common.reload') || (chinese ? '刷新' : 'Reload');
    return <Banner open={available} content={<span role="status">{message}</span>}
        action={<PillButton schema={schema} showCloseIcon={false} onClick={() => window.location.reload()}>
            {label}
        </PillButton>} />;
}
