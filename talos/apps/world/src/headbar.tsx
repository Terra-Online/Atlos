import { lazy, Suspense, useEffect, useState } from 'react';
import type { Viewer } from '@endfield/noclip-viewer/host';
import { HeadBar, HeadItem } from '@/component/shared/siteShell/headBar/headBar';
import LanguageIcon from '@/assets/logos/i18n.svg?react';
import ConfigIcon from '@/assets/images/UI/config.svg?react';
import { useTranslateUI } from '@/locale';

const Language = lazy(() => import('@/component/shared/language/language'));
const Graphics = lazy(() => import('./graphics-modal'));

type Dialog = 'language' | 'graphics';

export function WorldHeadBar({ viewer }: { viewer: Viewer }) {
    const t = useTranslateUI();
    const [dialog, setDialog] = useState<Dialog>();
    const [open, setOpen] = useState(false);
    const show = (next: Dialog) => {
        setDialog(next);
        setOpen(true);
    };
    const close = () => setOpen(false);

    useEffect(() => {
        if (!open) return;
        viewer.controls.setInputEnabled(false);
        return () => viewer.controls.setInputEnabled(true);
    }, [open, viewer]);

    // The viewer and the initial locale load in parallel.
    const title = t('world.graphics.title');
    if (!title) return null;

    return (
        <div
            className='world-headbar'
            onKeyDown={(event) => {
                if (event.code === 'Space') event.stopPropagation();
            }}
        >
            <HeadBar>
                <HeadItem
                    icon={LanguageIcon}
                    tooltip={t('headbar.language')}
                    guideKey='language'
                    onClick={() => show('language')}
                />
                <HeadItem
                    icon={ConfigIcon}
                    iconScale={0.84}
                    tooltip={title}
                    guideKey='graphics'
                    onClick={() => show('graphics')}
                />
            </HeadBar>
            <Suspense fallback={null}>
                {dialog === 'language' && (
                    <Language open={open} onClose={close} />
                )}
                {dialog === 'graphics' && (
                    <Graphics viewer={viewer} open={open} onClose={close} />
                )}
            </Suspense>
        </div>
    );
}
