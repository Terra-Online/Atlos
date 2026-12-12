import { isHeatmapPreference, setHeatmapPreference, type HeatmapPreference } from '@/services/endfield';
import { useAuthStore } from '@/store/auth';

export type HeatmapSave = { enabled: boolean; pending?: Promise<HeatmapPreference> };

// A keepalive PUT can outlive settings. Retain the choice even after a failed
// request so neither binding nor direct activation can bypass an opt-out.
const saves = new Map<string, HeatmapSave>();
export const getHeatmapSave = (uid: string) => saves.get(uid);

export function confirmHeatmapSave(uid: string, save: HeatmapSave, value: HeatmapPreference) {
    if (save.enabled !== value.enabled) {
        // A panel reopened during the PUT can observe a conflicting server
        // value after the PUT itself has already been acknowledged.
        if (!saves.has(uid)) saves.set(uid, save);
        return false;
    }
    if (saves.get(uid) === save) saves.delete(uid);
    return true;
}

export function startHeatmapSave(uid: string, enabled: boolean, revision: number) {
    const { sessionOwnerVersion } = useAuthStore.getState();
    const save: HeatmapSave = { enabled };
    saves.set(uid, save);
    const pending = setHeatmapPreference(enabled, revision, uid).then((value) => {
        if (!isHeatmapPreference(value) || value.enabled !== enabled || value.revision <= revision) {
            throw new Error('Unconfirmed heatmap preference');
        }
        // A new login must verify the choice with its own account-checked read.
        const state = useAuthStore.getState();
        if (state.sessionUser?.uid === uid && state.sessionOwnerVersion === sessionOwnerVersion) {
            confirmHeatmapSave(uid, save, value);
        }
        return value;
    }).finally(() => { save.pending = undefined; });
    save.pending = pending;
    return { save, pending };
}
