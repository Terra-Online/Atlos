import { useEffect, useRef, useState } from 'react';
import { Download, FilePlus2, Save, Trash2, Upload } from 'lucide-react';
import {
    deleteTrack,
    listTracks,
    loadTrack,
    parseTrack,
    saveTrack,
    type Entry,
    type Track,
} from './library';

function download(track: Track) {
    const blob = new Blob([JSON.stringify(track)], {
        type: 'application/json',
    });
    const link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.download = track.name.trim() + '.json';
    link.click();
    URL.revokeObjectURL(link.href);
}

type Props = {
    track: Track;
    dirty: boolean;
    disabled: boolean;
    onOpen: (track: Track | null, imported?: boolean) => void;
    onRename: (value: string) => void;
    onSave: (track: Track) => void;
};

export function TrackTools({
    track,
    dirty,
    disabled,
    onOpen,
    onRename,
    onSave,
}: Props) {
    const [entries, setEntries] = useState<Entry[]>([]);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');
    const file = useRef<HTMLInputElement>(null);
    const { scene, id, name } = track;
    const existing = entries.find((e) => e.id === id);
    const incomplete = !track.anchors.length || !name.trim();
    const discard = () => !dirty || confirm('放弃当前轨迹的未保存更改？');

    useEffect(() => {
        let active = true;
        listTracks(scene).then(
            (data) => {
                if (active) setEntries(data);
            },
            () => {
                if (active) setError('无法访问本地轨迹库，可导出 JSON 备份');
            },
        );
        return () => {
            active = false;
        };
    }, [scene]);

    async function run(action: () => Promise<void>) {
        setBusy(true);
        setError('');
        try {
            await action();
        } catch (cause) {
            setError(cause instanceof Error ? cause.message : '轨迹操作失败');
        } finally {
            setBusy(false);
        }
    }

    return (
        <>
            <fieldset className='track-tools' disabled={disabled || busy}>
                <select
                    aria-label='本地轨迹'
                    value={existing?.id ?? ''}
                    onChange={(e) => {
                        const key = e.target.value;
                        if (discard())
                            void run(async () =>
                                onOpen(await loadTrack(scene, key)),
                            );
                    }}
                >
                    <option value='' disabled>
                        本地轨迹 ({entries.length})
                    </option>
                    {entries.map((entry) => (
                        <option key={entry.id} value={entry.id}>
                            {entry.name}
                        </option>
                    ))}
                </select>
                <button
                    title='新建轨迹'
                    aria-label='新建轨迹'
                    onClick={() => {
                        if (discard()) {
                            setError('');
                            onOpen(null);
                        }
                    }}
                >
                    <FilePlus2 />
                </button>
                <button
                    title='导入 JSON'
                    aria-label='导入 JSON'
                    onClick={() => file.current?.click()}
                >
                    <Upload />
                </button>
                <input
                    ref={file}
                    type='file'
                    accept='.json,application/json'
                    hidden
                    onChange={(e) => {
                        const source = e.target.files?.[0];
                        e.target.value = '';
                        if (source && discard())
                            void run(async () => {
                                if (source.size > 64 * 1024 * 1024)
                                    throw new Error('轨迹文件超过 64 MB');
                                onOpen(
                                    parseTrack(await source.text(), scene),
                                    true,
                                );
                            });
                    }}
                />
                <button
                    title='导出 JSON'
                    aria-label='导出 JSON'
                    disabled={incomplete}
                    onClick={() => download(track)}
                >
                    <Download />
                </button>
                <input
                    type='text'
                    maxLength={80}
                    aria-label='轨迹名称'
                    value={name}
                    placeholder='轨迹名称'
                    onChange={(e) => onRename(e.target.value)}
                />
                <button
                    className='track-save'
                    disabled={incomplete || !dirty}
                    title='保存轨迹'
                    aria-label='保存轨迹'
                    onClick={() =>
                        void run(async () => {
                            await saveTrack(track);
                            onSave(track);
                            setEntries(await listTracks(scene));
                        })
                    }
                >
                    <Save />
                    {existing && !dirty ? '已保存' : '保存'}
                </button>
                <button
                    title='删除轨迹'
                    aria-label='删除轨迹'
                    disabled={!existing}
                    onClick={() => {
                        if (
                            confirm(
                                '删除本地轨迹「' +
                                    existing?.name +
                                    '」和当前编辑？',
                            )
                        )
                            void run(async () => {
                                await deleteTrack(scene, id);
                                setEntries(entries.filter((e) => e.id !== id));
                                onOpen(null);
                            });
                    }}
                >
                    <Trash2 />
                </button>
            </fieldset>
            {error && <div role='alert'>{error}</div>}
        </>
    );
}
