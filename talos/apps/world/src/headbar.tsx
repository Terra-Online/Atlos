import { lazy, Suspense, useEffect, useState } from 'react';
import { Clapperboard } from 'lucide-react';
import type { Viewer } from '@endfield/noclip-viewer/host';
import { flightKey } from '@endfield/noclip-viewer/controls';
import {
    HeadBar,
    HeadItem,
} from '@/component/shared/siteShell/headBar/headBar';
import LanguageIcon from '@/assets/logos/i18n.svg?react';
import HideUI from '@/assets/logos/hideUI.svg?react';
import { Shortcut } from '@/component/shortcut';
import { modKey } from '@/platform/shortcuts';
import ConfigIcon from '@/assets/images/UI/config.svg?react';
import { useTranslateUI } from '@/locale';
import { applyLocaleData, preloadLocale, useWorld } from './locale';

const Language = lazy(() => import('@/component/shared/language/language'));
const Graphics = lazy(() => import('./graphics-panel'));

export function WorldHeadBar({
    viewer,
    visible,
    onToggle,
    minimap,
    onMinimapChange,
    studioOpen,
    onStudio,
}: {
    viewer: Viewer;
    visible: boolean;
    onToggle: () => void;
    minimap: boolean;
    onMinimapChange: (visible: boolean) => void;
    studioOpen: boolean;
    onStudio?: () => void;
}) {
    const t = useTranslateUI();
    // Defer each import until first use. Keep the panel's scroll position on close.
    const [language, setLanguage] = useState<boolean>();
    const [graphics, setGraphics] = useState<boolean>();

    useEffect(() => {
        if (visible) return;
        setLanguage(undefined);
        setGraphics(undefined);
        const restore = (event: KeyboardEvent) => {
            if (event.key === 'Escape' && !event.repeat) onToggle();
        };
        document.addEventListener('keydown', restore, true);
        return () => document.removeEventListener('keydown', restore, true);
    }, [visible, onToggle]);

    useEffect(() => {
        if (!language) return;
        viewer.controls.setInputEnabled(false);
        return () => viewer.controls.setInputEnabled(true);
    }, [language, viewer]);

    // The viewer and the initial locale load in parallel.
    const { title } = useWorld().graphics;
    if (!t('headbar.language')) return null;
    const toggleLabel = t(visible ? 'headbar.hideUI' : 'settings.shortcuts.toggleUI');

    return (
        <div
            className='world-headbar'
            onClick={(event) => {
                // Mouse dismissal should hand Space back to flight. Keyboard
                // activation keeps focus on the button for normal navigation.
                if (event.detail <= 0 || !(event.target instanceof Element)) return;
                const action = event.target.closest('button')?.dataset.guide;
                if (action === 'hide-ui' || (action === 'graphics' && graphics))
                    viewer.controls.element.focus({ preventScroll: true });
            }}
            onKeyDown={(event) => {
                const code = flightKey(event.nativeEvent);
                if (code === 'Space' || code === 'ShiftLeft' || code === 'ShiftRight')
                    event.stopPropagation();
            }}
        >
            <HeadBar compact={!visible}>
                <HeadItem
                    icon={HideUI}
                    tooltip={
                        <span>
                            {toggleLabel}{'\u2002'}
                            <Shortcut keys={[{ label: modKey(), variant: 'mod' }, { label: 'H' }]} scale={0.72} />
                        </span>
                    }
                    ariaLabel={`${toggleLabel} (${modKey()}+H)`}
                    guideKey='hide-ui'
                    active={!visible}
                    onClick={onToggle}
                />
                <HeadItem
                    icon={LanguageIcon}
                    tooltip={t('headbar.language')}
                    guideKey='language'
                    onClick={() => setLanguage(true)}
                />
                {onStudio && (
                    <HeadItem
                        icon={Clapperboard}
                        tooltip='相机轨迹'
                        active={studioOpen}
                        onClick={() => {
                            setGraphics(undefined);
                            onStudio();
                        }}
                    />
                )}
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
                {visible && language !== undefined && (
                    <Language
                        open={language}
                        prepareLocale={preloadLocale}
                        commitLocale={applyLocaleData}
                        onClose={() => setLanguage(false)}
                    />
                )}
            </Suspense>
            <Suspense fallback={null}>
                {visible && graphics !== undefined && (
                    <Graphics
                        viewer={viewer}
                        open={graphics}
                        minimap={minimap}
                        onMinimapChange={onMinimapChange}
                    />
                )}
            </Suspense>
        </div>
    );
}
