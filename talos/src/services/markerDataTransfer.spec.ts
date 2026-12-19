import { afterEach, expect, it, vi } from 'vitest';
import { exportMarkerData, importMarkerData } from './markerDataTransfer';
import { commitPointProgress, replacePointProgressFromExternal, useHistoryStore } from '@/store/history';
import { useUiPrefsStore } from '@/store/uiPrefs';
import { useUserRecordStore } from '@/store/userRecord';

const original = useUserRecordStore.getState();
const originalProgressPreference = useUiPrefsStore.getState().prefsMarkerProgressEnabled;
afterEach(() => {
    useUserRecordStore.setState(original);
    useUiPrefsStore.setState({ prefsMarkerProgressEnabled: originalProgressPreference });
    useHistoryStore.setState({ past: [], future: [] });
    localStorage.clear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
});

const importBackup = (data: Blob | string, setSelected = vi.fn()) => importMarkerData(data, {
    replacePoints: replacePointProgressFromExternal,
    getActivePoints: () => useUserRecordStore.getState().activePoints,
    setFilter: vi.fn(),
    setSelected,
});

const downloadBackup = async (activePoints: string[], activeArchives: string[], selectedPoints: string[] = []) => {
    const createObjectURL = vi.fn<(backup: Blob) => string>(() => 'blob:backup');
    vi.stubGlobal('URL', { createObjectURL, revokeObjectURL: vi.fn() });
    let filename = '';
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
        filename = this.download;
    });
    await exportMarkerData(activePoints, [], selectedPoints, activeArchives);
    const [[backup]] = createObjectURL.mock.calls;
    return new File([backup], filename);
};

it('exports and restores non-map Intel alongside map progress, merging both with existing records', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 0, 2, 15, 4, 5));
    const content = await downloadBackup(['42'], ['nar_mission', 'nar_shop']);
    expect(content.name).toBe('OEM-RECORD_20260102T150405.oem');
    const bytes = await new Promise<ArrayBuffer>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result as ArrayBuffer);
        reader.onerror = reject;
        reader.readAsArrayBuffer(content);
    });
    expect(Array.from(new Uint8Array(bytes, 0, 2))).toEqual([0xff, 0xfe]);
    const text = new TextDecoder('utf-16le').decode(bytes);
    expect(text).toMatch(/^(?:[\uac00-\ucbff]{1,64}\n)+$/);

    useUserRecordStore.setState({ activePoints: ['existing'], activeArchives: ['nar_existing', 'nar_shop'] });
    expect(await importBackup(content)).toBe(true);
    expect(await importBackup(content)).toBe(true);
    expect(useUserRecordStore.getState()).toMatchObject({
        activePoints: ['existing', '42'],
        activeArchives: ['nar_existing', 'nar_shop', 'nar_mission'],
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const snapshot = useUserRecordStore.getState();
    expect(await importBackup('가' + text.slice(1))).toBe(false);
    expect(await importBackup(text.trimEnd().slice(0, -1))).toBe(false);
    expect(useUserRecordStore.getState()).toBe(snapshot);
});

it('restores a record exported by the original OEM/1 writer', async () => {
    const backup = 'OEM/1 96\r\n꿱렠가가가간쥚숪땥삫덦룵덤뢴뚊뙌뇙낱놆좌쮘뛊뚵뺊뛆듅땅륕꺕뻳굊딭걞똇쉱륉얩씤슠삸뽋깠썣옮되됁몴쎗뜂빾믉옡뒶껀낙볓웬가가가\r\n';
    expect(await importBackup(backup)).toBe(true);
    expect(useUserRecordStore.getState()).toMatchObject({ activePoints: ['42'], activeArchives: ['nar_old'] });
});

it('restores an Intel-only backup from browser storage after the progress store reloads', async () => {
    useUiPrefsStore.setState({ prefsMarkerProgressEnabled: true });
    const activeArchives = ['nar_mission', 'nar_shop'];
    const content = await downloadBackup([], activeArchives, ['selected-only']);

    useUserRecordStore.setState({ activePoints: [], activeArchives: [] });
    expect(await importBackup(content)).toBe(true);

    // Reload the store module with the same browser storage, as on page reload.
    vi.resetModules();
    const { useUserRecordStore: reloaded } = await import('@/store/userRecord');
    expect(reloaded).not.toBe(useUserRecordStore);
    await reloaded.persist.rehydrate();
    expect(reloaded.getState()).toMatchObject({ activePoints: [], activeArchives });
});

it('keeps an imported archive in the current session when progress saving is disabled', async () => {
    useUiPrefsStore.setState({ prefsMarkerProgressEnabled: false });
    useUserRecordStore.setState({ activePoints: [], activeArchives: [] });
    const saved = JSON.stringify({ state: { activePoints: [], activeArchives: [] }, version: 0 });
    localStorage.setItem('points-storage', saved);
    const postMessage = vi.fn();
    vi.stubGlobal('BroadcastChannel', class {
        postMessage = postMessage;
        close() {}
    });

    expect(await importBackup(await downloadBackup([], ['nar_mission']))).toBe(true);
    expect(useUserRecordStore.getState().activeArchives).toEqual(['nar_mission']);
    expect(localStorage.getItem('points-storage')).toBe(saved);
    expect(postMessage).not.toHaveBeenCalled();
});

it('keeps selections separate from completion and preserves existing Intel on legacy imports', async () => {
    useUserRecordStore.setState({ activePoints: [], activeArchives: ['nar_existing'] });
    const legacy = { version: 3, activePoints: [23], filter: [], selectedPoints: [42, 43, 44, 45] };
    const setSelected = vi.fn();
    expect(await importBackup(new File([JSON.stringify(legacy)], 'markers.json'), setSelected)).toBe(true);
    const snapshot = useUserRecordStore.getState();
    expect(snapshot).toMatchObject({ activePoints: ['23'], activeArchives: ['nar_existing'] });
    expect(setSelected).toHaveBeenCalledWith('42', true);
});

it('rejects malformed Intel and damaged records before writing progress', async () => {
    const snapshot = useUserRecordStore.getState();
    const invalid = { version: 4, activePoints: ['new'], filter: [], selectedPoints: [], activeArchives: [null] };
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await importBackup(JSON.stringify(invalid))).toBe(false);
    expect(await importBackup('OEM/1 200\n가')).toBe(false);
    expect(await importBackup('OEM/1 2\n가가')).toBe(false);
    expect(useUserRecordStore.getState()).toBe(snapshot);
});

it('clears undo and redo history and announces one progress change after a successful import', async () => {
    useUiPrefsStore.setState({ prefsMarkerProgressEnabled: true });
    useUserRecordStore.setState({ activePoints: ['existing'], activeArchives: ['nar_existing'], updatedAt: 1 });
    useHistoryStore.getState().clear();
    expect(commitPointProgress('collect 42', { collect: ['42'] })).toBe(true);
    expect(commitPointProgress('collect stale', { collect: ['stale'] })).toBe(true);
    useHistoryStore.getState().undo();
    expect(useHistoryStore.getState().canUndo()).toBe(true);
    expect(useHistoryStore.getState().canRedo()).toBe(true);
    expect(useUserRecordStore.getState().activePoints).toEqual(['existing', '42']);
    const postMessage = vi.fn();
    vi.stubGlobal('BroadcastChannel', class {
        postMessage = postMessage;
        close() {}
    });

    expect(await importBackup(await downloadBackup(['42'], ['nar_mission']))).toBe(true);
    expect(useUserRecordStore.getState()).toMatchObject({
        activePoints: ['existing', '42'],
        activeArchives: ['nar_existing', 'nar_mission'],
    });
    expect(useHistoryStore.getState().past).toEqual([]);
    expect(useHistoryStore.getState().future).toEqual([]);
    expect(postMessage).toHaveBeenCalledOnce();

    vi.spyOn(console, 'error').mockImplementation(() => {});
    const snapshot = useUserRecordStore.getState();
    expect(await importBackup('{not-json')).toBe(false);
    expect(useUserRecordStore.getState()).toBe(snapshot);
    expect(postMessage).toHaveBeenCalledOnce();
});
