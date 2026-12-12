import { useId, useRef, useState } from 'react';
import classNames from 'classnames';
import IconButton from '@/component/button/IconButton';
import switchStyles from '@/component/regionSwitch/regionSwitch.module.scss';
import SegmentedControl from '@/component/segmentedControl/SegmentedControl';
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
    mobile?: boolean;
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

export default function HeatmapControls({ enabled, visible, mobile, scenes, scene, onSelectScene, onToggle, heatmap }: Props) {
    const t = useTranslateUI();
    const tGame = useTranslateGame();
    const id = useId();
    const trigger = useRef<HTMLButtonElement>(null);
    const panel = useRef<HTMLElement>(null);
    const [open, setOpen] = useState(false);
    const { period, setPeriod, status, retry } = heatmap;
    const expanded = visible && enabled && open;
    const title = t('heatmap.title');
    const labelFor = (item: Scene) => sceneLabels[item.levelId] ? t(sceneLabels[item.levelId]) : getSubregionLabel(item.subregion, tGame);

    useOverlayLayer({ present: expanded, ownerDocument: trigger.current?.ownerDocument ?? null, elementRef: panel,
        triggerRef: trigger, closeOnEscape: true, closeOnOutside: true, restoreFocus: true, onDismiss: () => setOpen(false) });

    return <>
        <div className={classNames(switchStyles.regswitch, mobile && switchStyles.mobile)} data-heatmap-control>
            <div className={classNames(switchStyles.regItem, enabled && switchStyles.selected)}>
                <IconButton ref={trigger} className={switchStyles.mainAction} label={title} title={title}
                    pressed={enabled} aria-expanded={expanded} aria-controls={expanded ? id : undefined} onClick={() => {
                        if (!enabled) onToggle(true);
                        setOpen(!expanded);
                    }}>
                    <span className={switchStyles.icon} aria-hidden="true">
                        <svg viewBox="0 0 24 24">
                            <path d="M2 2h6v6H2zm14 0h6v6h-6zM2 16h6v6H2z" opacity=".4" />
                            <path d="M9 2h6v6H9zM2 9h6v6H2zm14 7h6v6h-6z" opacity=".7" />
                            <path d="M9 9h6v6H9zm7 0h6v6h-6zm-7 7h6v6H9z" />
                        </svg>
                    </span>
                </IconButton>
            </div>
        </div>
        {expanded && <section ref={panel} id={id} aria-label={title} className={styles.panel} data-heatmap-panel>
            <div className={styles.header}>
                <span>{title}</span>
                <button type="button" onClick={() => { onToggle(false); setOpen(false); }}>{t('heatmap.hide')}</button>
            </div>
            {scene && (scenes.length > 1 ?
                <select aria-label={t('heatmap.area')} value={scene.levelId} onChange={(event) => onSelectScene(event.target.value)}>
                    {scenes.map((item) => <option key={item.id} value={item.levelId}>{labelFor(item)}</option>)}
                </select> : <span>{labelFor(scene)}</span>)}
            <SegmentedControl aria-label={t('heatmap.timeRange')} value={period} onChange={setPeriod}
                options={heatmapWindows.map((value) => ({ value, label: t(`heatmap.${value}`) }))} />
            {status !== 'ready' && <div className={styles.status} role="status">
                {t(status === 'loading' ? 'common.loading' : `heatmap.${status}`)}
                {status === 'error' && <button type="button" onClick={retry}>{t('common.reload')}</button>}
            </div>}
        </section>}
    </>;
}
