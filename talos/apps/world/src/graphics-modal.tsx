import { useMemo, type CSSProperties } from 'react';
import { useViewerState, type Viewer } from '@endfield/noclip-viewer/host';
import Modal from '@/component/modal/modal';
import SegmentedControl from '@/component/segmentedControl/SegmentedControl';
import { Trigger } from '@/component/trigger/trigger';
import settings from '@/component/shared/settingsLayout.module.scss';
import { useTranslate } from '@/locale';
import {
    matches,
    preset,
    sections,
    type Labels,
    type Setting,
} from './graphics';
import styles from './graphics.module.scss';

function Level({
    viewer,
    row,
    custom,
}: {
    viewer: Viewer;
    row: Setting;
    custom: string;
}) {
    const { title, steps } = row;
    const index = steps.findIndex(([, patch]) =>
        matches(viewer.options, patch),
    );
    const value = steps[index]?.[0] ?? custom;
    const max = steps.length - 1;
    return (
        <label className={styles.row}>
            <span className={settings.shortcutLabel} dir='auto'>
                {title}
            </span>
            <span className={styles.slider}>
                <input
                    type='range'
                    min={0}
                    max={max}
                    step={1}
                    value={Math.max(index, 0)}
                    aria-label={title}
                    aria-valuetext={value}
                    onChange={(event) =>
                        viewer.setOptions(
                            steps[event.currentTarget.valueAsNumber][1],
                        )
                    }
                />
                <span
                    className={styles.track}
                    aria-hidden='true'
                    style={
                        {
                            '--progress':
                                (Math.max(index, 0) / max) * 100 + '%',
                        } as CSSProperties
                    }
                >
                    {steps.map((_, i) => (
                        <span
                            key={i}
                            className={styles.tick}
                            style={{ left: (i / max) * 100 + '%' }}
                        />
                    ))}
                    {index >= 0 && (
                        <svg className={styles.cursor} viewBox='0 0 10 17'>
                            <polygon points='0.65,0.65 9.35,0.65 9.35,13.45 5,16.15 0.65,13.45' />
                        </svg>
                    )}
                </span>
            </span>
            <span
                className={settings.shortcutLabel + ' ' + styles.value}
                dir='auto'
            >
                {value}
            </span>
        </label>
    );
}

export default function GraphicsModal({
    viewer,
    open,
    onClose,
}: {
    viewer: Viewer;
    open: boolean;
    onClose: () => void;
}) {
    useViewerState(viewer);
    const t = useTranslate()<Labels>('ui.world.graphics');
    const groups = useMemo(() => sections(t), [t]);
    const levels = useMemo(() => {
        const rows = groups.flatMap((group) => group.rows);
        return (['performance', 'balanced', 'quality'] as const).map(
            (value, i) => ({
                label: t[value],
                value,
                patch: preset(rows, i),
            }),
        );
    }, [groups, t]);
    const active = levels.find((level) => matches(viewer.options, level.patch));
    return (
        <Modal
            size='l'
            open={open}
            onClose={onClose}
            title={t.title}
            keepMounted={false}
            contentClassName={styles.content}
            fontRuns={[
                {
                    faces: ['h', 'm'],
                    localized: 'ui',
                    text: Object.values(t).join(''),
                },
            ]}
        >
            <div className={settings.settingsList}>
                <div className={settings.settingsSection}>
                    <div className={settings.sectionHeader}>
                        <span className={settings.sectionTitle}>
                            {active ? t.preset : t.custom}
                        </span>
                    </div>
                    <SegmentedControl
                        aria-label={t.preset}
                        options={levels}
                        value={active?.value ?? ''}
                        onChange={(value) => {
                            const choice = levels.find(
                                (level) => level.value === value,
                            );
                            if (choice) viewer.setOptions(choice.patch);
                        }}
                    />
                </div>
                {groups.map(({ title, rows }) => {
                    const switches = rows.filter(
                        (row) => row.steps.length === 2,
                    );
                    return (
                        <section
                            key={title}
                            className={settings.settingsSection}
                            aria-label={title}
                        >
                            <div className={settings.sectionHeader}>
                                <span className={settings.sectionTitle}>
                                    {title}
                                </span>
                            </div>
                            <div>
                                {rows
                                    .filter((row) => row.steps.length > 2)
                                    .map((row) => (
                                        <Level
                                            key={row.title}
                                            viewer={viewer}
                                            row={row}
                                            custom={t.custom}
                                        />
                                    ))}
                            </div>
                            {switches.length > 0 && (
                                <div className={settings.triggerGrid}>
                                    {switches.map((row) => (
                                        <div
                                            key={row.title}
                                            className={settings.triggerRow}
                                        >
                                            <Trigger
                                                label={row.title}
                                                className={
                                                    settings.settingsTrigger
                                                }
                                                isActive={matches(
                                                    viewer.options,
                                                    row.steps[1][1],
                                                )}
                                                onToggle={(active) =>
                                                    viewer.setOptions(
                                                        row.steps[
                                                            Number(active)
                                                        ][1],
                                                    )
                                                }
                                            />
                                        </div>
                                    ))}
                                </div>
                            )}
                        </section>
                    );
                })}
            </div>
        </Modal>
    );
}
