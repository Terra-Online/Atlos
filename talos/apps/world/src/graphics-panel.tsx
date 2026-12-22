import { useId, useMemo } from 'react';
import { useViewerState, type Viewer } from '@endfield/noclip-viewer/host';
import { useLocale } from '@/locale';
import { useDevice } from '@/platform/device';
import { useWorld } from './locale';
import {
    exposureFormat,
    matches,
    preset,
    sections,
    type Labels,
    type Setting,
} from './graphics';
import { Panel } from './panel';

function Slider({
    title,
    min = 0,
    max,
    step = 1,
    value,
    text,
    onChange,
}: {
    title: string;
    min?: number;
    max: number;
    step?: number;
    value: number;
    text: string;
    onChange: (value: number) => void;
}) {
    const id = useId();
    return (
        <div className='slider'>
            <label htmlFor={id} dir='auto'>
                {title}
            </label>
            <input
                id={id}
                type='range'
                min={min}
                max={max}
                step={step}
                value={value}
                aria-valuetext={text}
                onChange={(event) =>
                    onChange(event.currentTarget.valueAsNumber)
                }
            />
            <output htmlFor={id} dir='auto'>
                {text}
            </output>
        </div>
    );
}

function Control({
    row,
    viewer,
    custom,
}: {
    row: Setting;
    viewer: Viewer;
    custom: string;
}) {
    const { title, steps, requires } = row;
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
                    disabled={requires && !viewer.options[requires]}
                    onChange={(event) =>
                        apply(Number(event.currentTarget.checked))
                    }
                />
                <span dir='auto'>{title}</span>
            </label>
        );
    }
    return (
        <Slider
            title={title}
            max={steps.length - 1}
            value={Math.max(index, 0)}
            text={steps[index]?.[0] ?? custom}
            onChange={apply}
        />
    );
}

function Lens({ viewer, t }: { viewer: Viewer; t: Labels }) {
    const locale = useLocale();
    const { camera } = useWorld();
    const ev = useMemo(() => exposureFormat(locale), [locale]);
    const distance = useMemo(
        () =>
            new Intl.NumberFormat(locale, {
                style: 'unit',
                unit: 'meter',
                maximumFractionDigits: 2,
            }),
        [locale],
    );
    const { exposure, depthOfField, aperture, focusDistance } = viewer.options;
    return (
        <fieldset>
            <legend dir='auto'>{t.photography}</legend>
            <Slider
                title={t.exposure}
                min={-4}
                max={4}
                step={0.01}
                value={exposure}
                text={ev.format(exposure) + ' EV'}
                onChange={(value) => viewer.setOptions({ exposure: value })}
            />
            <label className='toggle'>
                <input
                    type='checkbox'
                    checked={depthOfField}
                    onChange={(event) =>
                        viewer.setOptions({
                            depthOfField: event.currentTarget.checked,
                        })
                    }
                />
                <span dir='auto'>{t.depthOfField}</span>
            </label>
            {depthOfField && (
                <>
                    <Slider
                        title={camera.aperture}
                        min={1.4}
                        max={32}
                        step={0.1}
                        value={aperture}
                        text={'f/' + aperture.toFixed(1)}
                        onChange={(value) =>
                            viewer.setOptions({ aperture: value })
                        }
                    />
                    <Slider
                        title={t.focusDistance}
                        min={-1}
                        max={4}
                        step={0.01}
                        value={Math.log10(focusDistance)}
                        text={distance.format(focusDistance)}
                        onChange={(value) =>
                            viewer.setOptions({ focusDistance: 10 ** value })
                        }
                    />
                </>
            )}
        </fieldset>
    );
}

export default function GraphicsPanel({
    viewer,
    open,
    minimap,
    onMinimapChange,
}: {
    viewer: Viewer;
    open: boolean;
    minimap: boolean;
    onMinimapChange: (visible: boolean) => void;
}) {
    useViewerState(viewer);
    const { isMobile } = useDevice();
    const presetName = useId();
    const { graphics: t } = useWorld();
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
            data-mobile={isMobile || undefined}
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
                <label className='toggle'>
                    <input
                        type='checkbox'
                        checked={minimap}
                        onChange={(event) => onMinimapChange(event.currentTarget.checked)}
                    />
                    <span dir='auto'>{t.minimap}</span>
                </label>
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
                <Lens viewer={viewer} t={t} />
            </Panel>
        </div>
    );
}
