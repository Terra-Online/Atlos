import { lazy, Suspense, useEffect, useState } from 'react';
import type { Viewer } from '@endfield/noclip-viewer/host';
import { flightKey } from '@endfield/noclip-viewer/controls';
import {
    HeadBar,
    HeadItem,
} from '@/component/shared/siteShell/headBar/headBar';
import LanguageIcon from '@/assets/logos/i18n.svg?react';
import ConfigIcon from '@/assets/images/UI/config.svg?react';
import { useTranslateUI } from '@/locale';

const Language = lazy(() => import('@/component/shared/language/language'));
const Graphics = lazy(() => import('./graphics-panel'));

export function WorldHeadBar({ viewer }: { viewer: Viewer }) {
    const t = useTranslateUI();
    // Defer each import until first use. Keep the panel's scroll position on close.
    const [language, setLanguage] = useState<boolean>();
    const [graphics, setGraphics] = useState<boolean>();

    useEffect(() => {
        if (!language) return;
        viewer.controls.setInputEnabled(false);
        return () => viewer.controls.setInputEnabled(true);
    }, [language, viewer]);

    // The viewer and the initial locale load in parallel.
    const title = t('world.graphics.title');
    if (!title) return null;

    return (
        <div
            className='world-headbar'
            onClick={(event) => {
                // Mouse dismissal should hand Space back to flight. Keyboard
                // activation keeps focus on the button for normal navigation.
                if (
                    graphics &&
                    event.detail > 0 &&
                    event.target instanceof Element &&
                    event.target.closest('button[data-guide="graphics"]')
                )
                    viewer.controls.element.focus({ preventScroll: true });
            }}
            onKeyDown={(event) => {
                const code = flightKey(event.nativeEvent);
                if (code === 'Space' || code === 'ShiftLeft' || code === 'ShiftRight')
                    event.stopPropagation();
            }}
        >
            <HeadBar>
                <HeadItem
                    icon={LanguageIcon}
                    tooltip={t('headbar.language')}
                    guideKey='language'
                    onClick={() => setLanguage(true)}
                />
                <HeadItem
                    icon={ConfigIcon}
                    iconScale={0.84}
                    tooltip={title}
                    guideKey='graphics'
                    active={graphics}
                    onClick={() => setGraphics((open) => !open)}
                />
            </HeadBar>
            <Suspense fallback={null}>
                {language !== undefined && (
                    <Language
                        open={language}
                        onClose={() => setLanguage(false)}
                    />
                )}
            </Suspense>
            <Suspense fallback={null}>
                {graphics !== undefined && (
                    <Graphics viewer={viewer} open={graphics} />
                )}
            </Suspense>
        </div>
    );
}
