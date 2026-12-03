import { useId, useRef, useState } from 'react';
import { useTranslateGame, useTranslateUI } from '@/locale';
import { useOverlayLayer } from '@/lib/dom/useOverlayLayer';
import { getSubregionLabel } from '@/services/map/subregionLabel';
import { heatmapWindows } from '@/services/heatmap/client';
import type { Scene } from '@/services/heatmap/scenes';
import type { useHeatmap } from './useHeatmap';
import styles from './HeatmapControls.module.scss';

type Props = {
    enabled: boolean;
    visible: boolean;
    scenes: readonly Scene[];
    scene?: Scene;
    onSelectScene: (levelId: string) => void;
    onToggle: (value: boolean) => void;
    heatmap: ReturnType<typeof useHeatmap>;
};

const sceneLabels: Record<string, string> = {
    indie_dg005: 'heatmap.mainPillarOffice',
    indie_dg007: 'heatmap.markerStoneInteriors',
};

export default function HeatmapControls({ enabled, visible, scenes, scene, onSelectScene, onToggle, heatmap }: Props) {
    const t = useTranslateUI();
    const tGame = useTranslateGame();
    const id = useId();
    const trigger = useRef<HTMLButtonElement>(null);
    const panel = useRef<HTMLElement>(null);
    const [open, setOpen] = useState(false);
    const { period, setPeriod, status, retry } = heatmap;
    const expanded = visible && enabled && open;
    const labelFor = (item: Scene) => sceneLabels[item.levelId] ? t(sceneLabels[item.levelId]) : getSubregionLabel(item.subregion, tGame);

    useOverlayLayer({ present: expanded, ownerDocument: trigger.current?.ownerDocument ?? null, elementRef: panel,
        triggerRef: trigger, closeOnEscape: true, closeOnOutside: true, restoreFocus: true, onDismiss: () => setOpen(false) });

    return <>
        <button ref={trigger} type="button" className={styles.trigger} data-heatmap-trigger data-enabled={enabled} aria-expanded={expanded}
            aria-controls={expanded ? id : undefined} onClick={() => {
                if (!enabled) onToggle(true);
                setOpen(!expanded);
            }}>
            {t('heatmap.title')}
        </button>
        {expanded && <section ref={panel} id={id} aria-label={t('heatmap.title')} className={styles.panel}>
            <div className={styles.header}>
                {scene && (scenes.length > 1 ?
                    <select aria-label={t('heatmap.area')} value={scene.levelId} onChange={(event) => onSelectScene(event.target.value)}>
                        {scenes.map((item) => <option key={item.id} value={item.levelId}>{labelFor(item)}</option>)}
                    </select> : <span className={styles.area}>{labelFor(scene)}</span>)}
                <button type="button" onClick={() => { onToggle(false); setOpen(false); }}>{t('heatmap.hide')}</button>
            </div>
            <div className={styles.presets} role="group" aria-label={t('heatmap.timeRange')}>
                {heatmapWindows.map((window) => <button key={window} type="button" aria-pressed={period === window}
                    onClick={() => setPeriod(window)}>
                    {t(`heatmap.${window}`)}
                </button>)}
            </div>
            {status !== 'ready' && <div className={styles.status} role="status">
                {t(status === 'loading' ? 'common.loading' : `heatmap.${status}`)}
                {status === 'error' && <button type="button" onClick={retry}>{t('common.reload')}</button>}
            </div>}
        </section>}
    </>;
}
