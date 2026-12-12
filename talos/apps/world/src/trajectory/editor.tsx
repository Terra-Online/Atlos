import { useState } from 'react';
import {
    ArrowDown,
    ArrowUp,
    Camera,
    ChevronLeft,
    ChevronRight,
    CopyPlus,
    Eye,
    Orbit,
    Trash2,
    TrendingUp,
} from 'lucide-react';
import IconButton from '@/component/button/IconButton';
import {
    anchor,
    defaultCenter,
    defaultControl,
    type Anchor,
    type Pose,
    type Segment,
    type Vec3,
} from './motion';
import './editor.scss';

const rad = Math.PI / 180;
// World uses a 24 mm sensor height, a 250 mm telephoto limit and a 100 degree wide end.
const minFov = 2 * Math.atan(12 / 250);
const maxFov = 100 * rad;
const maxPosition = 1e6;

function Field({
    label,
    value,
    min = -maxPosition,
    max = maxPosition,
    step = 0.1,
    onCommit,
}: {
    label: string;
    value?: number;
    min?: number;
    max?: number;
    step?: number;
    onCommit: (value: number) => void;
}) {
    // Keep partial input local: a sign, decimal point or cleared field is not an edit.
    const [draft, setDraft] = useState<string | null>(null);
    const shown = value === undefined ? '' : Number(value.toPrecision(8));
    return (
        <label>
            {label}
            <input
                type='number'
                min={min}
                max={max}
                step={step}
                value={draft ?? shown}
                onChange={(event) => setDraft(event.currentTarget.value)}
                onKeyDown={(event) => {
                    if (event.key === 'Escape') {
                        event.currentTarget.value = String(shown);
                        event.currentTarget.blur();
                    }
                    if (event.key === 'Enter') event.currentTarget.blur();
                }}
                onBlur={(event) => {
                    const n = event.currentTarget.valueAsNumber;
                    setDraft(null);
                    if (draft === null || !Number.isFinite(n) || n === shown)
                        return;
                    onCommit(
                        Math.min(
                            max,
                            Math.max(min, step === 1 ? Math.round(n) : n),
                        ),
                    );
                }}
            />
        </label>
    );
}

function Coordinates({
    label,
    value,
    onChange,
}: {
    label: string;
    value: Vec3;
    onChange: (position: Vec3) => void;
}) {
    return (
        <div className='anchor-coordinates'>
            {['X', 'Y', 'Z'].map((axis, index) => (
                <Field
                    key={axis}
                    label={label + ' ' + axis}
                    value={value[index]}
                    onCommit={(n) => {
                        const point: Vec3 = [...value];
                        point[index] = n;
                        onChange(point);
                    }}
                />
            ))}
        </div>
    );
}

export function AnchorEditor({
    anchors,
    selected,
    onSelect,
    onChange,
    capture,
    onView,
}: {
    anchors: readonly Anchor[];
    selected: number;
    onSelect: (index: number) => void;
    onChange: (next: Anchor[], index: number) => void;
    capture: () => Pose;
    onView: (index: number) => void;
}) {
    const current = anchors[selected];
    const next = anchors[selected + 1];
    const previous = anchors[selected - 1]?.segment;
    const { segment, position } = current;
    const lockedBy =
        next && segment.path === 'orbit' && segment.lookAt
            ? selected + 1
            : previous?.path === 'orbit' && previous.lookAt
              ? selected
              : null;
    const update = (patch: Partial<Anchor>, index = selected) => {
        const result = anchors.slice();
        result[index] = { ...result[index], ...patch };
        onChange(result, selected);
    };
    const setSegment = (patch: Partial<Segment>) =>
        update({ segment: { ...segment, ...patch } });
    const move = (to: number) => {
        const result = anchors.slice();
        result[selected] = result[to];
        result[to] = current;
        onChange(result, to);
    };
    const insert = (rise?: number) => {
        // Carry the outgoing segment onto the duplicate so its original destination survives.
        const result = anchors.slice();
        const start = anchor(current);
        const end: Anchor = { ...current, position: [...position] };
        if (rise !== undefined) {
            end.position[1] = Math.min(maxPosition, position[1] + rise);
            start.segment = {
                path: 'orbit',
                duration: 6,
                easing: 'linear',
                turns: 1,
                center: defaultCenter(start, end),
                lookAt: true,
            };
        }
        result.splice(selected, 1, start, end);
        onChange(result, rise === undefined ? selected + 1 : selected);
    };
    const remove = () => {
        const result = anchors.slice();
        result.splice(selected, 1);
        onChange(result, Math.max(0, Math.min(selected, result.length - 1)));
    };

    return (
        <div className='anchor-editor' key={selected}>
            <div className='anchor-navigation'>
                <IconButton
                    label='上一个锚点'
                    title='上一个锚点'
                    disabled={!selected}
                    onClick={() => onSelect(selected - 1)}
                >
                    <ChevronLeft />
                </IconButton>
                <Field
                    label='锚点'
                    value={selected + 1}
                    min={1}
                    max={anchors.length}
                    step={1}
                    onCommit={(n) => onSelect(n - 1)}
                />
                <span>/ {anchors.length}</span>
                <IconButton
                    label='下一个锚点'
                    title='下一个锚点'
                    disabled={!next}
                    onClick={() => onSelect(selected + 1)}
                >
                    <ChevronRight />
                </IconButton>
            </div>
            <div className='anchor-actions'>
                <IconButton
                    label='移至锚点视角'
                    title='移至锚点视角'
                    onClick={() => onView(selected)}
                >
                    <Eye />
                </IconButton>
                <IconButton
                    label='用当前镜头替换锚点'
                    title='用当前镜头替换锚点'
                    onClick={() => update(capture())}
                >
                    <Camera />
                </IconButton>
                <IconButton
                    label='前移锚点'
                    title='前移锚点'
                    disabled={!selected}
                    onClick={() => move(selected - 1)}
                >
                    <ArrowUp />
                </IconButton>
                <IconButton
                    label='后移锚点'
                    title='后移锚点'
                    disabled={!next}
                    onClick={() => move(selected + 1)}
                >
                    <ArrowDown />
                </IconButton>
                <IconButton
                    label='插入锚点副本'
                    title='插入锚点副本'
                    onClick={() => insert()}
                >
                    <CopyPlus />
                </IconButton>
                <IconButton label='删除锚点' title='删除锚点' onClick={remove}>
                    <Trash2 />
                </IconButton>
            </div>
            <Coordinates
                label='位置'
                value={position}
                onChange={(position) => update({ position })}
            />
            <div className='anchor-pair'>
                {lockedBy !== null ? (
                    <small className='anchor-lock'>
                        朝向锁定至分段 {lockedBy} 的圆心
                    </small>
                ) : (
                    <>
                        <Field
                            label='偏航 (°)'
                            value={current.yaw / rad}
                            onCommit={(yaw) => update({ yaw: yaw * rad })}
                        />
                        <Field
                            label='俯仰 (°)'
                            value={current.pitch / rad}
                            min={-90}
                            max={90}
                            onCommit={(pitch) => update({ pitch: pitch * rad })}
                        />
                    </>
                )}
                <Field
                    label='垂直视场角 (°)'
                    value={current.fovY / rad}
                    min={minFov / rad}
                    max={100}
                    onCommit={(angle) =>
                        update({ fovY: Math.max(minFov, angle * rad) })
                    }
                />
                <Field
                    label='焦距 (mm)'
                    value={12 / Math.tan(current.fovY / 2)}
                    min={12 / Math.tan(maxFov / 2)}
                    max={250}
                    onCommit={(focal) =>
                        update({
                            fovY: Math.min(maxFov, 2 * Math.atan(12 / focal)),
                        })
                    }
                />
            </div>
            <div className='anchor-pair'>
                <button type='button' onClick={() => insert(0)}>
                    <Orbit /> 插入环绕
                </button>
                <button type='button' onClick={() => insert(10)}>
                    <TrendingUp /> 插入螺旋
                </button>
            </div>

            {next && (
                <fieldset>
                    <legend>
                        分段 {selected + 1} → {selected + 2}
                    </legend>
                    <div className='anchor-pair'>
                        <Field
                            label='时长 (秒)'
                            value={segment.duration}
                            min={0.001}
                            max={3600}
                            onCommit={(duration) => setSegment({ duration })}
                        />
                        <label>
                            运动
                            <select
                                value={segment.easing}
                                onChange={(event) =>
                                    setSegment({
                                        easing: event.currentTarget
                                            .value as Segment['easing'],
                                    })
                                }
                            >
                                <option value='linear'>匀速</option>
                                <option value='smooth'>缓入缓出</option>
                                <option value='in'>缓入</option>
                                <option value='out'>缓出</option>
                            </select>
                        </label>
                    </div>
                    <label>
                        轨迹形状
                        <select
                            value={segment.path}
                            onChange={(event) => {
                                const path = event.currentTarget
                                    .value as Segment['path'];
                                if (path === 'bezier') {
                                    setSegment({
                                        path,
                                        control:
                                            segment.control ??
                                            defaultControl(current, next),
                                    });
                                } else if (path === 'orbit') {
                                    setSegment({
                                        path,
                                        center:
                                            segment.center ??
                                            defaultCenter(current, next),
                                    });
                                } else setSegment({ path });
                            }}
                        >
                            <option value='line'>直线</option>
                            <option value='curve'>平滑曲线</option>
                            <option value='bezier'>二次贝塞尔曲线</option>
                            <option value='orbit'>环绕 / 螺旋</option>
                        </select>
                    </label>
                    {segment.path === 'bezier' && (
                        <Coordinates
                            label='控制点'
                            value={
                                segment.control ?? defaultControl(current, next)
                            }
                            onChange={(control) => setSegment({ control })}
                        />
                    )}
                    {segment.path === 'orbit' && (
                        <>
                            <Coordinates
                                label='圆心'
                                value={
                                    segment.center ??
                                    defaultCenter(current, next)
                                }
                                onChange={(center) => setSegment({ center })}
                            />
                            <div className='anchor-pair'>
                                <Field
                                    label='取锚点为圆心 (#)'
                                    min={1}
                                    max={anchors.length}
                                    step={1}
                                    onCommit={(n) =>
                                        setSegment({
                                            center: [
                                                ...anchors[n - 1].position,
                                            ],
                                        })
                                    }
                                />
                                <Field
                                    label='圈数 (±)'
                                    value={segment.turns ?? 1}
                                    min={-100}
                                    max={100}
                                    step={1}
                                    onCommit={(turns) => setSegment({ turns })}
                                />
                                <Field
                                    label='终点高差 (m)'
                                    value={next.position[1] - position[1]}
                                    min={-maxPosition - position[1]}
                                    max={maxPosition - position[1]}
                                    onCommit={(rise) =>
                                        update(
                                            {
                                                position: [
                                                    next.position[0],
                                                    position[1] + rise,
                                                    next.position[2],
                                                ],
                                            },
                                            selected + 1,
                                        )
                                    }
                                />
                                <label className='toggle'>
                                    <input
                                        type='checkbox'
                                        checked={segment.lookAt ?? false}
                                        onChange={(event) =>
                                            setSegment({
                                                lookAt: event.currentTarget
                                                    .checked,
                                            })
                                        }
                                    />
                                    锁定圆心
                                </label>
                            </div>
                        </>
                    )}
                </fieldset>
            )}
        </div>
    );
}
