import { useMarkerStore } from '@/store/marker';
import { useUserRecordStore } from '@/store/userRecord';
import { replacePointProgressFromExternal } from '@/store/history';
import { useAuthStore } from '@/store/auth';
import { getBindingSummaryKey, getCachedBinding } from '@/services/cache/backend';
import { EFBackendError, getEFBindingStatusFresh, getEFOfficialMarks, isVersionedEFBinding, matchesEFBindingSelection,
    type EFBindingSelection } from './backendClient';
import { getBindingMutationRevision } from './bindingState';
import { readEFTrackerConf } from './config';

export type OfficialMarksImportResult = {
    imported: number;
    alreadyImported: number;
    unresolved: number;
};

export type OfficialMarksSnapshot = {
    binding: EFBindingSelection;
    owner: { uid: string | null; sessionVersion: number };
    localBindingRevision: number;
    cachedBindingKey: string | null;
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

export const isOfficialMarksSnapshotLocalCurrent = (snapshot: OfficialMarksSnapshot): boolean => {
    if (!isOfficialMarksOwnerCurrent(snapshot.owner) || getBindingMutationRevision() !== snapshot.localBindingRevision) return false;
    const { uid } = snapshot.owner;
    if (!uid) return true;
    const cached = getCachedBinding(uid).value;
    if (snapshot.cachedBindingKey !== getBindingSummaryKey(cached)) return false;
    if (cached && (!isVersionedEFBinding(cached) || !matchesEFBindingSelection(cached, snapshot.binding))) return false;

    const config = readEFTrackerConf();
    if (!config || (config.bindingUid && config.bindingUid !== uid)) return true;
    // Legacy tracker configs have the role tuple but may predate bindingVersion.
    return config.baseUrl === snapshot.binding.provider && config.serverId === snapshot.binding.serverId &&
        config.roleId === snapshot.binding.roleId &&
        (config.bindingVersion === undefined || config.bindingVersion === snapshot.binding.bindingVersion);
};

export const loadOfficialMarksSnapshot = async (options: { expectedVersion?: number; signal?: AbortSignal } = {}): Promise<OfficialMarksSnapshot> => {
    const owner = getOfficialMarksOwner();
    const localBindingRevision = getBindingMutationRevision();
    const cachedBindingKey = getBindingSummaryKey(getCachedBinding(owner.uid).value);
    const { signal, expectedVersion } = options;
    const response = await getEFOfficialMarks(options);
    signal?.throwIfAborted();
    if (!isOfficialMarksOwnerCurrent(owner) || !isVersionedEFBinding(response.binding) ||
        (expectedVersion !== undefined && expectedVersion !== response.binding.bindingVersion)) throw bindingChanged();
    const { provider, serverId, roleId, bindingVersion } = response.binding;
    return {
        binding: { provider, serverId, roleId, bindingVersion },
        owner,
        localBindingRevision,
        cachedBindingKey,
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
        return !signal?.aborted && isVersionedEFBinding(binding) && matchesEFBindingSelection(binding, snapshot.binding) &&
            isOfficialMarksSnapshotLocalCurrent(snapshot);
    } catch (error) {
        if (signal?.aborted || !isOfficialMarksSnapshotLocalCurrent(snapshot) || isOfficialMarksBindingChanged(error) ||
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
        !isOfficialMarksSnapshotLocalCurrent(snapshot)) throw bindingChanged();
    return applyOfficialMarks(snapshot.officialPointIds, snapshot.unresolved);
};
