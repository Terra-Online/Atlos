import type { Viewer } from '@endfield/noclip-viewer/host';
import type { Lang } from '@/lib/i18n/lang';

export type Labels =
    typeof import('@/locale/data/ui/en-US.json').world.graphics;
type Options = Viewer['options'];
type Patch = Partial<Options>;
type Step = [string, Patch];

export interface Setting {
    title: string;
    steps: Step[];
    /** Index of the step used by each preset, from performance to high. */
    presets: [number, number, number];
}

type Toggle =
    | 'cloudShadows'
    | 'localLights'
    | 'irradiance'
    | 'ao'
    | 'bloom'
    | 'autoExposure'
    | 'vignette';

export function sections(
    t: Labels,
    locale: Lang,
): { title: string; rows: Setting[] }[] {
    const scale = new Intl.NumberFormat(locale, { style: 'percent' });
    const distance = new Intl.NumberFormat(locale, {
        style: 'unit',
        unit: 'meter',
    });
    const compensation = new Intl.NumberFormat(locale, {
        signDisplay: 'exceptZero',
    });
    const toggle = (key: Toggle, presets: Setting['presets']): Setting => ({
        title: t[key],
        steps: [
            [t.off, { [key]: false }],
            [t.on, { [key]: true }],
        ],
        presets,
    });
    return [
        {
            title: t.image,
            rows: [
                {
                    title: t.resolution,
                    steps: [67, 75, 85, 100].map((percent) => [
                        scale.format(percent / 100),
                        { renderScale: percent / 100 },
                    ]),
                    presets: [0, 2, 3],
                },
                {
                    title: t.antialiasing,
                    steps: [
                        [
                            t.off,
                            { antialiasing: false, fastAntialiasing: false },
                        ],
                        [
                            t.standard,
                            { antialiasing: true, fastAntialiasing: true },
                        ],
                        [
                            t.high,
                            { antialiasing: true, fastAntialiasing: false },
                        ],
                    ],
                    presets: [1, 1, 2],
                },
                {
                    title: t.textures,
                    steps: [
                        [t.low, { maxTexels: 1024 }],
                        [t.standard, { maxTexels: 2048 }],
                        [t.high, { maxTexels: 0 }],
                    ],
                    presets: [0, 1, 2],
                },
                {
                    title: t.detail,
                    steps: [80, 120, 160].map((detailDistance) => [
                        distance.format(detailDistance),
                        { detailDistance },
                    ]),
                    presets: [0, 1, 2],
                },
            ],
        },
        {
            title: t.lighting,
            rows: [
                {
                    title: t.shadows,
                    steps: [
                        [t.off, { shadows: false, localShadows: false }],
                        [t.standard, { shadows: true, localShadows: false }],
                        [t.high, { shadows: true, localShadows: true }],
                    ],
                    presets: [0, 1, 2],
                },
                toggle('cloudShadows', [0, 1, 1]),
                toggle('localLights', [1, 1, 1]),
                toggle('irradiance', [0, 1, 1]),
                toggle('ao', [0, 1, 1]),
            ],
        },
        {
            title: t.effects,
            rows: [
                {
                    title: t.reflections,
                    steps: [
                        [t.off, { reflections: false, fastReflections: false }],
                        [
                            t.standard,
                            { reflections: true, fastReflections: true },
                        ],
                        [t.high, { reflections: true, fastReflections: false }],
                    ],
                    presets: [0, 1, 2],
                },
                {
                    title: t.fog,
                    steps: [
                        [
                            t.off,
                            {
                                heightFog: false,
                                atmosphereFog: false,
                                flowNoise: false,
                            },
                        ],
                        [
                            t.standard,
                            {
                                heightFog: true,
                                atmosphereFog: true,
                                flowNoise: false,
                            },
                        ],
                        [
                            t.high,
                            {
                                heightFog: true,
                                atmosphereFog: true,
                                flowNoise: true,
                            },
                        ],
                    ],
                    presets: [1, 2, 2],
                },
                toggle('bloom', [0, 1, 1]),
                toggle('vignette', [1, 1, 1]),
                toggle('autoExposure', [1, 1, 1]),
                {
                    title: t.exposure,
                    steps: Array.from({ length: 17 }, (_, i) => {
                        const exposure = (i - 8) / 2;
                        return [
                            compensation.format(exposure) + ' EV',
                            { exposure },
                        ];
                    }),
                    presets: [8, 8, 8],
                },
            ],
        },
    ];
}

export function matches(options: Patch, patch: Patch) {
    return (Object.keys(patch) as (keyof Options)[]).every(
        (key) => options[key] === patch[key],
    );
}

export function preset(rows: Setting[], index: number): Patch {
    const patch: Patch = {};
    for (const row of rows)
        Object.assign(patch, row.steps[row.presets[index]][1]);
    return patch;
}
