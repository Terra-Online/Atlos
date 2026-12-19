import { useEffect } from 'react';
import { useLocale, useTranslateUI } from '@/locale';

const hasRegionMetadata = () => Boolean(document.querySelector('title[data-region-meta]'));

export const MetaHelper = ({ layerPreview = false }: { layerPreview?: boolean }) => {
    const locale = useLocale();
    const t = useTranslateUI();

    useEffect(() => {
        const app = document.getElementById('root');
        if (hasRegionMetadata() && app) app.lang = locale;
        else document.documentElement.lang = locale;
    }, [locale]);

    useEffect(() => {
        if (hasRegionMetadata()) return;
        const siteTitle = t('meta.title') || 'Open Endfield Map';
        const title = layerPreview
            ? t('detail.noclip.layers') + (locale.startsWith('zh-') ? '｜' : ' - ') + siteTitle
            : siteTitle;
        const description = t('meta.description') || document.querySelector<HTMLMetaElement>('meta[name="description"]')?.content;
        
        document.title = title;
        
        // Helper to set meta content
        const setMeta = (selector: string, content: string) => {
            let el = document.querySelector(selector);
            // Some tags like og:title might be property instead of name
            if (!el) {
                 // Try to create only for standard name tags if missing
                 if (selector.includes('[name=')) {
                     el = document.createElement('meta');
                     const name = selector.match(/name="([^"]+)"/)?.[1];
                     if(name) {
                         el.setAttribute('name', name);
                         document.head.appendChild(el);
                     }
                 }
            }
            if (el) el.setAttribute('content', content);
        };

        if (description) setMeta('meta[name="description"]', description);
        setMeta('meta[property="og:title"]', title);
        if (description) setMeta('meta[property="og:description"]', description);
        setMeta('meta[name="twitter:title"]', title);
        if (description) setMeta('meta[name="twitter:description"]', description);

    }, [t, locale, layerPreview]);

    return null;
};
