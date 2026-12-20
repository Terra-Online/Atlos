import { useId, useMemo } from 'react';
import { useViewerState, type Viewer } from '@endfield/noclip-viewer/host';
import { useLocale, useTranslate } from '@/locale';
import {
    matches,
    preset,
    sections,
    type Labels,
    type Setting,
} from './graphics';
import { Panel } from './panel';

function Control({
    row,
    viewer,
    custom,
}: {
    row: Setting;
    viewer: Viewer;
    custom: string;
}) {
    const id = useId();
    const { title, steps } = row;
    const index = steps.findIndex(([, patch]) =>
        matches(viewer.options, patch),
    );
    const apply = (step: number) => viewer.setOptions(steps[step][1]);
    if (steps.length === 2) {
        return (
            <label className='toggle'>
                <input
                    type='checkbox'
                    checked={index === 1}
                    onChange={(event) =>
                        apply(Number(event.currentTarget.checked))
                    }
                />
                <span dir='auto'>{title}</span>
            </label>
        );
    }
    const value = steps[index]?.[0] ?? custom;
    return (
        <div className='slider'>
            <label htmlFor={id} dir='auto'>
                {title}
            </label>
            <input
                id={id}
                type='range'
                min={0}
                max={steps.length - 1}
                step={1}
                value={Math.max(index, 0)}
                aria-valuetext={value}
                onChange={(event) => apply(event.currentTarget.valueAsNumber)}
            />
            <output htmlFor={id} dir='auto'>
                {value}
            </output>
        </div>
    );
}

export default function GraphicsPanel({
    viewer,
    open,
}: {
    viewer: Viewer;
    open: boolean;
}) {
    useViewerState(viewer);
    const presetName = useId();
    const t = useTranslate()<Labels>('ui.world.graphics');
    const locale = useLocale();
    const groups = useMemo(() => sections(t, locale), [t, locale]);
    const levels = useMemo(() => {
        const rows = groups.flatMap((group) => group.rows);
        return (['performance', 'balanced', 'quality'] as const).map(
            (value, i) => ({
                value,
                label: t[value],
                patch: preset(rows, i),
            }),
        );
    }, [groups, t]);
    return (
        <div
            className='dock right world-graphics'
            inert={!open}
            aria-hidden={!open}
        >
            <Panel
                title={t.title}
                label={t.title}
                className='settings'
                collapsible={false}
                actions={
                    <div
                        className='world-panel-segments'
                        role='radiogroup'
                        aria-label={t.preset}
                    >
                        {levels.map(({ value, label, patch }) => (
                            <label key={value}>
                                <input
                                    type='radio'
                                    name={presetName}
                                    value={value}
                                    autoComplete='off'
                                    checked={matches(viewer.options, patch)}
                                    onChange={() => viewer.setOptions(patch)}
                                />
                                <span dir='auto'>{label}</span>
                            </label>
                        ))}
                    </div>
                }
            >
                {groups.map(({ title, rows }) => (
                    <fieldset key={title}>
                        <legend dir='auto'>{title}</legend>
                        {rows.map((row) => (
                            <Control
                                key={row.title}
                                viewer={viewer}
                                row={row}
                                custom={t.custom}
                            />
                        ))}
                    </fieldset>
                ))}
            </Panel>
        </div>
    );
}
