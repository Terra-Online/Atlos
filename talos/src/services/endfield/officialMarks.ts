import { useMarkerStore } from '@/store/marker';
import { useUserRecordStore } from '@/store/userRecord';
import { replacePointProgressFromExternal } from '@/store/history';
import { useAuthStore } from '@/store/auth';
import { EFBackendError, getEFBindingStatusFresh, getEFOfficialMarks, isVersionedEFBinding, type EFBindingSelection } from './backendClient';

export type OfficialMarksImportResult = {
    imported: number;
    alreadyImported: number;
    unresolved: number;
};

export type OfficialMarksSnapshot = {
    binding: EFBindingSelection;
    owner: { uid: string | null; sessionVersion: number };
    localPointIds: string[];
    officialPointIds: string[];
    localUpdatedAt: number;
    officialUpdatedAt: string | null;
    unresolved: number;
};

const BINDING_CHANGED = 'ENDFIELD_BINDING_VERSION_CONFLICT';
const bindingChanged = () => new EFBackendError('The active binding changed.', { status: 409, code: BINDING_CHANGED });

export const isOfficialMarksBindingChanged = (error: unknown): boolean =>
    error instanceof EFBackendError && error.code === BINDING_CHANGED;

export const getOfficialMarksOwner = (): OfficialMarksSnapshot['owner'] => {
    const { sessionUser, sessionVersion } = useAuthStore.getState();
    return { uid: sessionUser?.uid ?? null, sessionVersion };
};

export const isOfficialMarksOwnerCurrent = (owner: OfficialMarksSnapshot['owner']): boolean => {
    const current = getOfficialMarksOwner();
    return current.uid === owner.uid && current.sessionVersion === owner.sessionVersion;
};

export const loadOfficialMarksSnapshot = async (options: { expectedVersion?: number; signal?: AbortSignal } = {}): Promise<OfficialMarksSnapshot> => {
    const owner = getOfficialMarksOwner();
    const { signal, expectedVersion } = options;
    const response = await getEFOfficialMarks(options);
    signal?.throwIfAborted();
    if (!isOfficialMarksOwnerCurrent(owner) || !isVersionedEFBinding(response.binding) ||
        (expectedVersion !== undefined && expectedVersion !== response.binding.bindingVersion)) throw bindingChanged();
    const { provider, serverId, roleId, bindingVersion } = response.binding;
    return {
        binding: { provider, serverId, roleId, bindingVersion },
        owner,
        localPointIds: [...useUserRecordStore.getState().activePoints],
        officialPointIds: [...new Set(response.pointIds.map((id) => String(id)).filter(Boolean))],
        localUpdatedAt: useUserRecordStore.getState().updatedAt,
        officialUpdatedAt: response.timestamp ?? null,
        unresolved: Math.max(0, response.markedIds.length - response.pointIds.length),
    };
};

export const verifyOfficialMarksSnapshotCurrent = async (snapshot: OfficialMarksSnapshot, signal?: AbortSignal): Promise<boolean> => {
    if (signal?.aborted || !isOfficialMarksOwnerCurrent(snapshot.owner)) return false;
    try {
        const { binding } = await getEFBindingStatusFresh(signal);
        return !signal?.aborted && isOfficialMarksOwnerCurrent(snapshot.owner) && isVersionedEFBinding(binding) &&
            binding.provider === snapshot.binding.provider && binding.serverId === snapshot.binding.serverId &&
            binding.roleId === snapshot.binding.roleId && binding.bindingVersion === snapshot.binding.bindingVersion;
    } catch (error) {
        if (signal?.aborted || !isOfficialMarksOwnerCurrent(snapshot.owner) || isOfficialMarksBindingChanged(error) ||
            (error instanceof EFBackendError && error.code === 'ENDFIELD_BINDING_NOT_FOUND')) return false;
        throw error;
    }
};

export const hasOfficialMarksConflict = (snapshot: OfficialMarksSnapshot): boolean => {
    const local = new Set(snapshot.localPointIds);
    const official = new Set(snapshot.officialPointIds);
    if (local.size !== official.size) return true;
    return [...official].some((id) => !local.has(id));
};

export const applyOfficialMarks = (
    pointIds: string[],
    unresolved = 0,
): OfficialMarksImportResult => {
    const normalized = [...new Set(pointIds.map((id) => String(id)).filter(Boolean))];
    const existing = new Set(useUserRecordStore.getState().activePoints);
    const importedPointIds = normalized.filter((id) => !existing.has(id));
    const markerStore = useMarkerStore.getState();

    replacePointProgressFromExternal(normalized);
    normalized.forEach((id) => {
        markerStore.setSelected(id, true);
    });

    return {
        imported: importedPointIds.length,
        alreadyImported: normalized.length - importedPointIds.length,
        unresolved,
    };
};

export const importOfficial = async (signal?: AbortSignal): Promise<OfficialMarksImportResult> => {
    const owner = getOfficialMarksOwner();
    const { binding } = await getEFBindingStatusFresh(signal);
    if (!isOfficialMarksOwnerCurrent(owner) || !isVersionedEFBinding(binding)) throw bindingChanged();
    const snapshot = await loadOfficialMarksSnapshot({ expectedVersion: binding.bindingVersion, signal });
    if (!await verifyOfficialMarksSnapshotCurrent(snapshot, signal) || signal?.aborted ||
        !isOfficialMarksOwnerCurrent(owner)) throw bindingChanged();
    return applyOfficialMarks(snapshot.officialPointIds, snapshot.unresolved);
};
