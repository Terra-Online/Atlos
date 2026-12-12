import { record, vector } from '@/services/noclip/types';
import type { Anchor } from './motion';

export type Entry = { id: string; name: string };
export type Track = Entry & {
    scene: string;
    anchors: Anchor[];
    tolerance?: number;
};
export const maxTolerance = 20;

const bounded = (value: unknown, min: number, max: number): value is number =>
    typeof value === 'number' && value >= min && value <= max;
const position = (value: unknown) =>
    vector(value) && value.every((n) => Math.abs(n) <= 1e6);

function validAnchor(value: unknown): value is Anchor {
    if (!record(value) || !record(value.segment)) return false;
    const { duration, easing, path, control, center, turns, lookAt } =
        value.segment;
    return (
        position(value.position) &&
        bounded(value.yaw, -1e6, 1e6) &&
        bounded(value.pitch, -Math.PI / 2, Math.PI / 2) &&
        bounded(value.fovY, 2 * Math.atan(12 / 250), (100 * Math.PI) / 180) &&
        bounded(duration, 0, 3600) &&
        duration > 0 &&
        typeof easing === 'string' &&
        ['linear', 'smooth', 'in', 'out'].includes(easing) &&
        typeof path === 'string' &&
        ['line', 'curve', 'bezier', 'orbit'].includes(path) &&
        (control === undefined || position(control)) &&
        (center === undefined || position(center)) &&
        (turns === undefined ||
            (Number.isInteger(turns) && bounded(turns, -100, 100))) &&
        (lookAt === undefined || typeof lookAt === 'boolean')
    );
}

function validate(value: unknown, scene: string, id: string): Track {
    if (!record(value) || typeof value.scene !== 'string' || !scene || !id)
        throw new Error('轨迹格式无效');
    if (value.scene !== scene) throw new Error('轨迹与当前场景不匹配');
    const { name, anchors, tolerance } = value;
    if (tolerance !== undefined && !bounded(tolerance, 0, maxTolerance))
        throw new Error('锚点容差超出范围');
    if (typeof name !== 'string' || !name.trim() || name.length > 80)
        throw new Error('轨迹名称需为 1 至 80 个字符');
    if (
        !Array.isArray(anchors) ||
        !anchors.length ||
        !anchors.every(validAnchor)
    )
        throw new Error('轨迹缺少锚点或镜头参数无效');
    return { id, name, scene, anchors, tolerance };
}

export function parseTrack(json: string, scene: string): Track {
    let value: unknown;
    try {
        value = JSON.parse(json);
    } catch {
        throw new Error('轨迹文件不是有效的 JSON');
    }
    // An imported file is always a new draft, never an update by external ID.
    return validate(value, scene, crypto.randomUUID());
}

async function transaction(
    mode: 'readonly' | 'readwrite',
    run: (store: IDBObjectStore) => void,
): Promise<void> {
    try {
        const db = await new Promise<IDBDatabase>((resolve, reject) => {
            const open = indexedDB.open('world-trajectories');
            open.onupgradeneeded = () => {
                const store = open.result.createObjectStore('tracks', {
                    keyPath: ['scene', 'id'],
                });
                store.createIndex('names', ['scene', 'name']);
            };
            open.onerror = () =>
                reject(open.error ?? new Error('打开轨迹库失败'));
            open.onsuccess = () => resolve(open.result);
        });
        try {
            await new Promise<void>((resolve, reject) => {
                const tx = db.transaction('tracks', mode);
                // A successful put can still be rolled back at commit (e.g. quota).
                tx.oncomplete = () => resolve();
                tx.onabort = () =>
                    reject(tx.error ?? new Error('轨迹操作中止'));
                run(tx.objectStore('tracks'));
            });
        } finally {
            db.close();
        }
    } catch (error) {
        if (
            error instanceof DOMException &&
            error.name === 'QuotaExceededError'
        )
            throw new Error('本地空间不足，请导出轨迹备份');
        throw new Error('无法访问本地轨迹库');
    }
}

export async function listTracks(scene: string): Promise<Entry[]> {
    const entries: Entry[] = [];
    await transaction('readonly', (store) => {
        // String keys sort before arrays. Read only this scene's names and IDs,
        // without cloning every recorded frame just to populate the picker.
        const range = IDBKeyRange.bound([scene], [scene, []]);
        const request = store.index('names').openKeyCursor(range);
        request.onsuccess = () => {
            const cursor = request.result;
            if (!cursor) return;
            const { key, primaryKey } = cursor;
            if (
                Array.isArray(key) &&
                Array.isArray(primaryKey) &&
                typeof key[1] === 'string' &&
                typeof primaryKey[1] === 'string'
            )
                entries.push({ id: primaryKey[1], name: key[1] });
            cursor.continue();
        };
    });
    return entries;
}

export async function saveTrack(track: Track): Promise<void> {
    const value = validate(track, track.scene, track.id);
    await transaction('readwrite', (store) => store.put(value));
}

export async function loadTrack(scene: string, id: string): Promise<Track> {
    let value: unknown;
    await transaction('readonly', (store) => {
        const request = store.get([scene, id]);
        request.onsuccess = () => {
            value = request.result;
        };
    });
    if (value === undefined) throw new Error('找不到该轨迹');
    return validate(value, scene, id);
}

export async function deleteTrack(scene: string, id: string): Promise<void> {
    await transaction('readwrite', (store) => store.delete([scene, id]));
}
