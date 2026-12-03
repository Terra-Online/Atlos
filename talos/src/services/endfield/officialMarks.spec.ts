import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useAuthStore } from '@/store/auth';
import { useUserRecordStore } from '@/store/userRecord';
import { useMarkerStore } from '@/store/marker';
import { importOfficial, loadOfficialMarksSnapshot, verifyOfficialMarksSnapshotCurrent } from './officialMarks';

const auth = useAuthStore.getState();
const network = vi.fn<typeof fetch>();
const binding = { bound: true, enabled: true, provider: 'skland', serverId: 2, roleId: 'r', bindingVersion: 7 } as const;
const official = { binding, markedIds: ['hash'], pointIds: ['official', 'official'], markers: [] };

beforeEach(() => {
    network.mockReset();
    vi.stubGlobal('fetch', network);
    useAuthStore.getState().setSessionUser({ uid: 'a', nickname: 'A' });
});
afterEach(() => {
    useAuthStore.setState(auth, true);
    vi.unstubAllGlobals();
});

it('attaches the binding tuple and auth owner to the preview and rejects an account roundtrip', async () => {
    network.mockResolvedValueOnce(Response.json(official));
    const preview = await loadOfficialMarksSnapshot({ expectedVersion: binding.bindingVersion });
    const { provider, serverId, roleId, bindingVersion } = binding;
    expect(preview.binding).toEqual({ provider, serverId, roleId, bindingVersion });
    expect(preview.owner).toEqual({ uid: 'a', sessionVersion: useAuthStore.getState().sessionVersion });
    expect(preview.officialPointIds).toEqual(['official']);
    useAuthStore.getState().setSessionUser({ uid: 'b', nickname: 'B' });
    useAuthStore.getState().setSessionUser({ uid: 'a', nickname: 'A' });
    expect(await verifyOfficialMarksSnapshotCurrent(preview)).toBe(false);
    expect(network).toHaveBeenCalledOnce();
});

it('rejects an unversioned official marks response', async () => {
    network.mockResolvedValueOnce(Response.json({ ...official, binding: { ...binding, bindingVersion: undefined } }));
    await expect(loadOfficialMarksSnapshot()).rejects.toMatchObject({ code: 'ENDFIELD_BINDING_VERSION_CONFLICT' });
});

it('pins a direct import and leaves both stores untouched if the same role has a newer selection version', async () => {
    const userRecord = useUserRecordStore.getState(), markers = useMarkerStore.getState();
    network.mockResolvedValueOnce(Response.json({ binding })).mockResolvedValueOnce(Response.json(official))
        .mockResolvedValueOnce(Response.json({ binding: { ...binding, bindingVersion: 8 } }));
    await expect(importOfficial()).rejects.toMatchObject({ code: 'ENDFIELD_BINDING_VERSION_CONFLICT' });
    expect(useUserRecordStore.getState()).toBe(userRecord);
    expect(useMarkerStore.getState()).toBe(markers);
    const paths = network.mock.calls.flatMap(([url]) => typeof url === 'string' ? [url] : []);
    expect(paths[1]).toContain('/sync/v1/official?expectedVersion=7');
    expect(paths.filter((path) => path.endsWith('/status'))).toHaveLength(2);
});
