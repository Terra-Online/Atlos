import { getAuthBase } from '@main/services/http/authRuntime';
import { requestJson } from '@main/services/http/request';

const base = `${getAuthBase()}/progress/v1`;
export type Snapshot = {
    version: number;
    source:
        | 'auto'
        | 'exit'
        | 'manual'
        | 'overwrite'
        | 'import'
        | 'restore'
        | 'unknown'
        | 'legacy';
    restoredFrom: number | null;
    createdAt: number | null;
    total: number;
    added: number | null;
    removed: number | null;
};
export type HistoryPage = {
    items: Snapshot[];
    revision: string;
    markerIndexHash: string;
};

export const getHistory = (signal: AbortSignal) =>
    requestJson<HistoryPage>(base, '/history', { signal, cache: 'no-store' });

export const snapshotIds = async (version: number, signal: AbortSignal) => {
    return requestJson<{ pointIds: string[]; visible: number }>(
        base,
        '/history?version=' + version,
        { signal, cache: 'no-store' },
    );
};

export const restoreSnapshot = (
    page: HistoryPage,
    targetVersion: number,
    signal: AbortSignal,
) =>
    requestJson<{ ok: true }>(base, '/restore', {
        method: 'POST',
        signal,
        body: JSON.stringify({
            baseVersion: page.items[0].version,
            baseRevision: page.revision,
            markerIndexHash: page.markerIndexHash,
            targetVersion,
            clientMutationId: crypto.randomUUID(),
            updatedAt: Date.now(),
        }),
    });
