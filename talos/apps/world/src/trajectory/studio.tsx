import {
    useEffect,
    useImperativeHandle,
    useMemo,
    useRef,
    useState,
    type Ref,
} from 'react';
import {
    PhotoFiltersPanel,
    PhotographyPanel,
    SceneControls,
    SettingsPanel,
    StatsPanel,
    type Viewer,
} from '@endfield/noclip-viewer/host';
import {
    Circle,
    DiamondPlus,
    Frame,
    Pause,
    Play,
    Repeat,
    SkipBack,
    SlidersHorizontal,
    Square,
    X,
} from 'lucide-react';
import IconButton from '@/component/button/IconButton';
import { Panel } from '../panel';
import { AnchorEditor } from './editor';
import { maxTolerance, type Track } from './library';
import { anchor, compile, snapshot, type Anchor } from './motion';
import { TrajectoryOverlay } from './overlay';
import { overview } from './timeline';
import { TrackTools } from './track-tools';
import { useTimeline } from './use-timeline';
import './studio.scss';

const modes = ['预览', '录制', '编辑', '回放'] as const;
type Mode = (typeof modes)[number];

function draft(scene: string): Track {
    return {
        scene,
        id: crypto.randomUUID(),
        name:
            '轨迹 ' + new Date().toLocaleTimeString('zh-CN', { hour12: false }),
        anchors: [],
        tolerance: 2,
    };
}

function timestamp(seconds: number) {
    const ticks = Math.round(seconds * 100);
    return (
        Math.floor(ticks / 6000) +
        ':' +
        ((ticks % 6000) / 100).toFixed(2).padStart(5, '0')
    );
}

export type StudioHandle = { close: () => boolean };

export default function Studio({
    viewer,
    scene,
    onClose,
    ref,
}: {
    viewer: Viewer;
    scene: string;
    onClose: () => void;
    ref: Ref<StudioHandle>;
}) {
    const panelRoot = useRef<HTMLDivElement>(null);
    const [track, setTrack] = useState(() => draft(scene));
    const [saved, setSaved] = useState<Track | null>(null);
    const [mode, setMode] = useState<Mode>('录制');
    const [selected, setSelected] = useState(0);
    const [settings, setSettings] = useState(false);
    const [follow, setFollow] = useState(false);
    const { anchors, tolerance = 0 } = track;
    const dirty = track !== saved && (!!anchors.length || !!saved);
    const motion = useMemo(
        () => compile(anchors, tolerance),
        [anchors, tolerance],
    );
    const preview = mode === '预览' || mode === '编辑';
    const timeline = useTimeline(viewer, motion, mode === '回放', (frames) => {
        setTrack({ ...track, anchors: frames, tolerance: 0 });
        setSelected(0);
    });
    const { taking, playing, time } = timeline;
    const unsaved = dirty || taking;
    const close = () => {
        if (unsaved && !confirm('退出将放弃未保存的轨迹更改，确定退出？'))
            return false;
        viewer.cameraFrame = null;
        onClose();
        return true;
    };
    useImperativeHandle(ref, () => ({ close }));
    useEffect(() => {
        if (!unsaved) return;
        function warn(event: BeforeUnloadEvent) {
            event.preventDefault();
            event.returnValue = true;
        }
        window.addEventListener('beforeunload', warn);
        return () => window.removeEventListener('beforeunload', warn);
    }, [unsaved]);

    function open(next: Track | null, imported = false) {
        timeline.pause();
        timeline.seek(0, false);
        setTrack(next ?? draft(scene));
        setSaved(imported ? null : next);
        setSelected(0);
        setMode(next ? '预览' : '录制');
        if (next)
            overview(
                viewer,
                next.anchors,
                compile(next.anchors, next.tolerance),
                panelRoot.current!,
            );
    }

    function change(values: Anchor[], index: number) {
        timeline.pause();
        setTrack({ ...track, anchors: values });
        setSelected(index);
        timeline.seek(0, false);
    }

    function select(index: number) {
        timeline.pause();
        setSelected(index);
        timeline.seek(motion.times[index], false);
    }

    function switchMode(next: Mode) {
        if (mode === next) return;
        timeline.pause();
        timeline.seek(0, false);
        setMode(next);
        if (
            !preview &&
            (next === '预览' || next === '编辑') &&
            anchors.length
        ) {
            frameAll();
        }
    }

    function append() {
        change([...anchors, anchor(viewer.camera)], anchors.length);
    }

    useEffect(() => {
        if (mode !== '录制') return;
        const shortcut = (event: KeyboardEvent) => {
            if (
                event.repeat ||
                event.metaKey ||
                event.ctrlKey ||
                event.altKey ||
                (event.target instanceof HTMLElement &&
                    event.target.closest(
                        'input,select,textarea,[contenteditable]',
                    ) &&
                    !document.pointerLockElement)
            )
                return;
            if (taking && event.code === 'KeyK') timeline.finish();
            else if (!follow && event.code === 'KeyK') append();
        };
        window.addEventListener('keydown', shortcut, true);
        return () => window.removeEventListener('keydown', shortcut, true);
    });

    const frameAll = () => overview(viewer, anchors, motion, panelRoot.current!);
    const label = playing ? '暂停' : mode === '预览' ? '播放预览' : '播放';
    const controls = (
        <Panel
            label='相机轨迹'
            title='相机轨迹'
            className='trajectory-panel'
            actions={
                <>
                    {taking && (
                        <span className='track-live'>
                            REC {timestamp(time)}
                        </span>
                    )}
                    <IconButton
                        label='滤镜与场景设置'
                        title='滤镜与场景设置'
                        pressed={settings}
                        onClick={() => setSettings(!settings)}
                    >
                        <SlidersHorizontal />
                    </IconButton>
                    <IconButton
                        label='关闭轨迹'
                        title='关闭轨迹'
                        onClick={close}
                    >
                        <X />
                    </IconButton>
                </>
            }
        >
            <TrackTools
                track={track}
                disabled={taking || playing}
                dirty={dirty}
                onOpen={open}
                onSave={setSaved}
                onRename={(name) => setTrack({ ...track, name })}
            />
            <div className='track-modes'>
                {modes.map((m) => (
                    <button
                        key={m}
                        aria-pressed={mode === m}
                        disabled={taking}
                        onClick={(event) => {
                            if (event.detail) event.currentTarget.blur();
                            switchMode(m);
                        }}
                    >
                        {m}
                    </button>
                ))}
            </div>
            <div className='track-summary'>
                <span>{anchors.length} 个锚点</span>
                <span>
                    {(mode === '预览' || mode === '回放') &&
                        timestamp(time) + ' / '}
                    {timestamp(motion.duration)}
                </span>
            </div>
            {mode === '录制' && (
                <>
                    <div className='track-modes'>
                        <button
                            aria-pressed={!follow}
                            disabled={taking}
                            onClick={(event) => {
                                event.currentTarget.blur();
                                setFollow(false);
                            }}
                        >
                            自定义锚点
                        </button>
                        <button
                            aria-pressed={follow}
                            disabled={taking}
                            onClick={() => setFollow(true)}
                        >
                            完全跟随
                        </button>
                    </div>
                    {!follow ? (
                        <button
                            className='track-primary'
                            title='记录当前镜头 (K)'
                            onClick={(event) => {
                                event.currentTarget.blur();
                                append();
                            }}
                        >
                            <DiamondPlus />
                            添加锚点
                        </button>
                    ) : taking ? (
                        <button
                            className='track-primary'
                            title='停止录制 (K)'
                            onClick={timeline.finish}
                        >
                            <Square />
                            停止录制
                        </button>
                    ) : (
                        <button
                            className='track-primary'
                            onClick={(event) => {
                                event.currentTarget.blur();
                                if (
                                    !anchors.length ||
                                    confirm('用新录制替换当前轨迹的所有锚点？')
                                )
                                    timeline.start();
                            }}
                        >
                            <Circle />
                            开始录制
                        </button>
                    )}
                </>
            )}
            {mode !== '录制' && !anchors.length && (
                <button onClick={() => switchMode('录制')}>
                    <Circle />
                    去录制
                </button>
            )}
            {preview && anchors.length > 0 && (
                <div className='track-legend'>
                    <button onClick={frameAll}>
                        <Frame />
                        全览
                    </button>
                    <div>
                        <span>0</span>
                        <span>10</span>
                        <span>50+ m/s</span>
                    </div>
                </div>
            )}
            {(mode === '预览' || mode === '回放') && anchors.length > 0 && (
                <>
                    <input
                        type='range'
                        aria-label='轨迹进度'
                        min='0'
                        max={motion.duration}
                        step='any'
                        value={time}
                        disabled={!motion.duration}
                        onChange={(e) => timeline.seek(e.target.valueAsNumber)}
                    />
                    <div className='track-transport'>
                        <IconButton
                            label='回到起点'
                            title='回到起点'
                            onClick={() => timeline.seek(0)}
                        >
                            <SkipBack />
                        </IconButton>
                        <IconButton
                            label={label}
                            title={label}
                            className='track-primary'
                            disabled={!motion.duration}
                            onClick={playing ? timeline.pause : timeline.play}
                        >
                            {playing ? <Pause /> : <Play />}
                        </IconButton>
                        <IconButton
                            label='循环'
                            title='循环'
                            pressed={timeline.loop}
                            onClick={() => timeline.toggleLoop()}
                        >
                            <Repeat />
                        </IconButton>
                        <select
                            aria-label='回放速度'
                            value={timeline.rate}
                            onChange={(e) =>
                                timeline.changeRate(Number(e.target.value))
                            }
                        >
                            {[0.1, 0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 4].map(
                                (rate) => (
                                    <option key={rate} value={rate}>
                                        {rate}×
                                    </option>
                                ),
                            )}
                        </select>
                    </div>
                </>
            )}
            {mode === '编辑' && anchors.length > 0 && (
                <>
                    <label className='track-tolerance'>
                        锚点容差
                        <input
                            type='range'
                            aria-label='锚点容差'
                            min={0}
                            max={maxTolerance}
                            step={0.1}
                            value={tolerance}
                            onChange={(event) =>
                                setTrack({
                                    ...track,
                                    tolerance:
                                        event.currentTarget.valueAsNumber,
                                })
                            }
                        />
                        <output>
                            {tolerance ? tolerance.toFixed(1) + ' m' : '精确'}
                        </output>
                    </label>
                    <AnchorEditor
                        anchors={anchors}
                        selected={selected}
                        onSelect={select}
                        onChange={change}
                        capture={() => snapshot(viewer.camera)}
                        onView={(index) =>
                            viewer.cutCamera(motion.sample(motion.times[index]))
                        }
                    />
                </>
            )}
        </Panel>
    );
    return (
        <>
            {preview && anchors.length > 0 && (
                <TrajectoryOverlay
                    viewer={viewer}
                    anchors={anchors}
                    motion={motion}
                    time={time}
                    selected={selected}
                    onSelect={select}
                    onMove={(index, position) => {
                        const next = [...anchors];
                        next[index] = { ...anchors[index], position };
                        change(next, index);
                    }}
                />
            )}
            <div className='dock right trajectory-dock'>
                <div ref={panelRoot} className='host-panel'>{controls}</div>
                {settings && (
                    <>
                        <SceneControls viewer={viewer} />
                        <PhotographyPanel viewer={viewer} />
                        <PhotoFiltersPanel
                            viewer={viewer}
                            source={import.meta.env.VITE_WORLD_FILTERS_URL as string | undefined}
                        />
                        <SettingsPanel viewer={viewer} />
                        <StatsPanel viewer={viewer} />
                    </>
                )}
            </div>
        </>
    );
}
