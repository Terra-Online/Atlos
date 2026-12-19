import { requestSessionRevalidation } from '@/services/auth/sessionEvents';
import { getAuthBase } from '@/services/http/authRuntime';
import { requireWritableBackend } from '@/services/http/backendEnvironment';
import { requestJson as requestHttpJson } from '@/services/http/request';
import type { PositionResponse } from './types';
import { useAuthStore } from '@/store/auth';
import { isBindingVersion } from './config';
import { advanceBindingMutationRevision, captureBindingProjection, getBindingMutationRevision } from './bindingState';

export type EFProvider = 'skland' | 'skport';

export type EFRoleOption = {
    serverId: number;
    roleId: string;
    nickname: string;
    level: number;
    serverType: string;
    serverName: string;
    isDefault: boolean;
};

export type EFBindingSummary = {
    bound: boolean;
    enabled: boolean;
    provider?: EFProvider;
    serverId?: number;
    roleId?: string;
    nickname?: string;
    serverName?: string;
    updatedAt?: string;
    bindingVersion?: number;
};

export type EFBindingRoleSummary = EFRoleOption & {
    accountId: string;
    provider: EFProvider;
    needsReauth: boolean;
    updatedAt: string;
};

export type EFRolesResponse = {
    binding: EFBindingSummary;
    roles: EFBindingRoleSummary[];
    catalogSynced: boolean;
    needsReauth: boolean;
};

export type EFRefreshRolesResponse = EFRolesResponse & {
    results: Array<{ accountId: string; status: 'synced' | 'needsReauth' | 'unavailable' }>;
};

export type EFSwitchRoleInput = {
    provider: EFProvider;
    serverId: number;
    roleId: string;
    expectedVersion?: number;
};

export type EFSwitchRoleResponse = { ok: true; binding: EFBindingSummary; roles: EFBindingRoleSummary[] };

export type EFBindingSelection = Required<Pick<EFBindingSummary, 'provider' | 'roleId' | 'serverId' | 'bindingVersion'>>;

export const isVersionedEFBinding = (binding: EFBindingSummary | null | undefined): binding is EFBindingSummary & EFBindingSelection =>
    Boolean(binding?.bound && binding.enabled && (binding.provider === 'skland' || binding.provider === 'skport')
        && typeof binding.roleId === 'string' && binding.roleId
        && typeof binding.serverId === 'number' && binding.serverId > 0 && Number.isSafeInteger(binding.serverId)
        && isBindingVersion(binding.bindingVersion));

export const matchesEFBindingSelection = (candidate: Partial<EFBindingSelection>, binding: EFBindingSelection): boolean =>
    candidate.provider === binding.provider && candidate.serverId === binding.serverId &&
    candidate.roleId === binding.roleId && candidate.bindingVersion === binding.bindingVersion;

export type AgreeRes = { ok: true; binding: EFBindingSummary };

export type HeatmapPreference = {
    enabled: boolean;
    revision: number;
    noticeVersion: string;
    changedAt?: string;
};

export const isHeatmapPreference = (value: unknown): value is HeatmapPreference => {
    if (!value || typeof value !== 'object') return false;
    const preference = value as Partial<HeatmapPreference>;
    return typeof preference.enabled === 'boolean' && typeof preference.revision === 'number' &&
        Number.isSafeInteger(preference.revision) && preference.revision >= 0 && typeof preference.noticeVersion === 'string';
};

export type EFPositionEnvelope = {
    data: PositionResponse['data'];
    binding?: EFBindingSummary;
    socketTicket?: string;
};

export type EFOfficialMarksResponse = {
    binding: EFBindingSummary;
    timestamp?: string;
    markedIds: string[];
    pointIds: string[];
    markers: Array<{
        id: string;
        isUserMarked: boolean;
    }>;
    raw?: unknown;
};

export type EFPositionSocketMessage =
    | ({ type: 'position' } & EFPositionEnvelope)
    | {
        type: 'status';
        status: 'connecting' | 'connected' | 'reconnecting';
        reason?: string;
    }
    | {
        type: 'error';
        error: {
            status?: number;
            code?: string;
            message?: string;
            details?: unknown;
        };
    };

type ApiErrorPayload = {
    code?: string;
    message?: string;
    details?: unknown;
    upstreamCode?: unknown;
    upstreamMessage?: unknown;
    error?: {
        code?: string;
        message?: string;
        details?: unknown;
        upstreamCode?: unknown;
        upstreamMessage?: unknown;
    };
};

const BINDING_API_BASE = `${getAuthBase()}/binding/v1/endfield`;
const LOCATOR_API_BASE = `${getAuthBase()}/locator`;
const SYNC_API_BASE = `${getAuthBase()}/sync/v1`;
const BINDING_STATUS_MEMORY_TTL_MS = 3_000;

type EFBindingStatusResponse = { binding: EFBindingSummary };
type Scope = { uid: string | null; version: number; revision: number };
type Pending = { scope: Scope; promise: Promise<EFBindingStatusResponse> };

let bindingStatusInFlight: Pending | null = null;
let bindingStatusMemoryCache: {
    scope: Scope;
    expiresAt: number;
    value: EFBindingStatusResponse;
} | null = null;
let bindingMutationSequence = 0;

// Cookie-authenticated reads are reusable only within this identity, session
// and binding revision. UID alone misses logout/login and A → B → A changes.
const currentScope = (): Scope => {
    const state = useAuthStore.getState();
    return { uid: state.sessionUser?.uid ?? null, version: state.sessionVersion, revision: getBindingMutationRevision() };
};
const sameSession = (left: Scope, right: Scope): boolean => left.uid === right.uid && left.version === right.version;
const sameScope = (left: Scope, right: Scope): boolean =>
    sameSession(left, right) && left.revision === right.revision;
const isCurrent = (scope: Scope): boolean => sameScope(scope, currentScope());

// The browser can send a cookie replaced by another tab. Keep the tab's
// expected owner out of request URLs, including the socket upgrade URL.
const bindingOwnerHeaders = (uid = currentScope().uid): HeadersInit | undefined =>
    uid === null ? undefined : { 'x-oem-expected-uid': uid };

export class EFBackendError extends Error {
    readonly status: number;
    readonly code: string;
    readonly details?: unknown;

    constructor(message: string, options: { status: number; code: string; details?: unknown }) {
        super(message);
        this.name = 'EFBackendError';
        this.status = options.status;
        this.code = options.code;
        this.details = options.details;
    }
}

export const isEFSessionError = (error: unknown): boolean =>
    error instanceof EFBackendError && error.status === 401 && (error.code === 'SESSION_REQUIRED' || error.code === 'TOKEN_EXPIRED');

export const isEFAccountMismatch = (error: unknown): boolean =>
    error instanceof EFBackendError && error.status === 409 && error.code === 'ENDFIELD_BINDING_ACCOUNT_MISMATCH';

const readApiError = async (response: Response): Promise<EFBackendError> => {
    try {
        const payload = await response.json() as ApiErrorPayload & { error?: { details?: unknown } };
        const code = payload.code || payload.error?.code || `HTTP_${response.status}`;
        const message = payload.message || payload.error?.message || code;
        const details = payload.error?.details
            ?? payload.details
            ?? (payload.error?.upstreamCode !== undefined || payload.error?.upstreamMessage !== undefined ? payload.error : undefined)
            ?? (payload.upstreamCode !== undefined || payload.upstreamMessage !== undefined ? payload : undefined)
            ?? payload.error;
        const error = new EFBackendError(message, {
            status: response.status,
            code,
            details,
        });
        if (isEFAccountMismatch(error)) requestSessionRevalidation();
        return error;
    } catch {
        return new EFBackendError(`HTTP ${response.status}`, {
            status: response.status,
            code: `HTTP_${response.status}`,
        });
    }
};

async function requestJson<T>(baseUrl: string, path: string, init?: RequestInit): Promise<T> {
    return requestHttpJson(baseUrl, path, init, readApiError);
}

export const getEFBindingStatus = (): Promise<{ binding: EFBindingSummary }> =>
    getEFBindingStatusCached();

export const getEFBindingStatusFresh = (signal?: AbortSignal): Promise<EFBindingStatusResponse> =>
    requestJson(BINDING_API_BASE, '/status', { signal, cache: 'no-store', headers: bindingOwnerHeaders() });

const clearBindingStatusMemoryCache = (): Scope => {
    bindingStatusMemoryCache = null;
    bindingStatusInFlight = null;
    advanceBindingMutationRevision();
    return currentScope();
};

export const invalidateBindingStatusMemoryCache = (): void => { clearBindingStatusMemoryCache(); };

export const seedBindingStatusMemoryCache = (binding: EFBindingSummary): void => {
    bindingStatusInFlight = null;
    bindingStatusMemoryCache = {
        scope: currentScope(),
        expiresAt: Date.now() + BINDING_STATUS_MEMORY_TTL_MS,
        value: { binding },
    };
};

function getEFBindingStatusCached(): Promise<EFBindingStatusResponse> {
    const now = Date.now();
    const scope = currentScope();
    if (bindingStatusMemoryCache && sameScope(bindingStatusMemoryCache.scope, scope) && bindingStatusMemoryCache.expiresAt > now) {
        return Promise.resolve(bindingStatusMemoryCache.value);
    }

    if (bindingStatusInFlight && sameScope(bindingStatusInFlight.scope, scope)) {
        return bindingStatusInFlight.promise;
    }

    const pending: Pending = { scope, promise: requestJson<EFBindingStatusResponse>(BINDING_API_BASE, '/status', {
        headers: bindingOwnerHeaders(scope.uid),
    })
        .then((value) => {
            if (isCurrent(scope) && bindingStatusInFlight === pending) {
                bindingStatusMemoryCache = { scope, expiresAt: Date.now() + BINDING_STATUS_MEMORY_TTL_MS, value };
            } else if (bindingStatusMemoryCache && sameSession(bindingStatusMemoryCache.scope, scope) && isCurrent(bindingStatusMemoryCache.scope)) {
                // A verified position or mutation superseded this status read while it was in flight.
                return bindingStatusMemoryCache.value;
            }
            return value;
        })
        .finally(() => {
            if (bindingStatusInFlight === pending) bindingStatusInFlight = null;
        }) };
    bindingStatusInFlight = pending;

    return pending.promise;
}

export const getEFRoles = (signal?: AbortSignal): Promise<EFRolesResponse> =>
    requestJson(BINDING_API_BASE, '/roles', { signal, cache: 'no-store' });

const mutateBinding = async <T extends EFBindingStatusResponse>(path: string, body: object, signal?: AbortSignal, seedStatus = true): Promise<T> => {
    const mutation = ++bindingMutationSequence;
    const scope = clearBindingStatusMemoryCache();
    const isProjectionCurrent = captureBindingProjection(scope.uid);
    try {
        const result = await requestJson<T>(BINDING_API_BASE, path, { method: 'POST', body: JSON.stringify(body), signal });
        const current = currentScope();
        if (mutation === bindingMutationSequence && sameSession(scope, current)) {
            const canSeed = seedStatus && isProjectionCurrent();
            clearBindingStatusMemoryCache();
            if (canSeed) seedBindingStatusMemoryCache(result.binding);
        }
        return result;
    } catch (error) {
        if (isCurrent(scope)) clearBindingStatusMemoryCache();
        throw error;
    }
};

export const refreshEFRoles = (input: { accountId?: string } = {}, signal?: AbortSignal): Promise<EFRefreshRolesResponse> =>
    mutateBinding('/roles/refresh', input, signal);

export const switchEFRole = (input: EFSwitchRoleInput, signal?: AbortSignal): Promise<EFSwitchRoleResponse> =>
    mutateBinding('/switch-role', input, signal);

export const exchangeEFToken = async (
    provider: EFProvider, token: string, expectedUid: string,
): Promise<{ flowId: string; roles: EFRoleOption[] }> => {
    if (!expectedUid) throw new Error('Missing binding owner');
    return requestJson(BINDING_API_BASE, '/exchange-token', {
        method: 'POST',
        body: JSON.stringify({ provider, token, expectedUid }),
    });
};

type BindingMutationResponse = { ok: true; binding: EFBindingSummary };

export const bindEFRole = async (
    flowId: string, role: { serverId: number; roleId: string }, expectedUid: string,
): Promise<BindingMutationResponse> => {
    if (!expectedUid) throw new Error('Missing binding owner');
    return mutateBinding('/bind-role', { flowId, serverId: role.serverId, roleId: role.roleId, expectedUid }, undefined, false);
};

export const disableEFBinding = (): Promise<BindingMutationResponse> => mutateBinding('/disable', {}, undefined, false);

export const unlinkEFBinding = (): Promise<BindingMutationResponse> => mutateBinding('/unlink', {}, undefined, false);

export const agreePolicy = (role?: { roleId?: string; serverId?: number | string; provider?: EFProvider; bindingVersion?: number }): Promise<AgreeRes> =>
    requestJson(LOCATOR_API_BASE, '/agree-policy', {
        method: 'POST',
        body: JSON.stringify({
            ...role,
            serverId: role?.serverId === undefined ? undefined : String(role.serverId),
        }),
    });

export const getHeatmapPreference = async (expectedUid: string, signal?: AbortSignal): Promise<HeatmapPreference> => {
    const value = await requestJson<HeatmapPreference & { uid?: string }>(
        LOCATOR_API_BASE, '/heatmap-preference?includeUid=1', { signal, cache: 'no-store' },
    );
    // Another tab can replace the session cookie without updating this tab's store.
    if (!value?.uid || value.uid !== expectedUid) {
        requestSessionRevalidation();
        throw new Error('Unverified heatmap preference owner');
    }
    return value;
};

export const setHeatmapPreference = async (enabled: boolean, revision: number, expectedUid: string): Promise<HeatmapPreference> => {
    if (!expectedUid) throw new Error('Missing heatmap preference owner');
    try {
        return await requestJson<HeatmapPreference>(LOCATOR_API_BASE, '/heatmap-preference', {
            method: 'PUT', body: JSON.stringify({ enabled, revision, expectedUid }), keepalive: true,
        });
    } catch (error) {
        if (error instanceof EFBackendError && error.code === 'HEATMAP_ACCOUNT_MISMATCH') requestSessionRevalidation();
        throw error;
    }
};

export const getEFPosition = (options: {
    includeBinding?: boolean;
    includeSocketTicket?: boolean;
    expectedBindingVersion?: number;
    signal?: AbortSignal;
} = {}): Promise<EFPositionEnvelope> => {
    const search = new URLSearchParams();
    if (options.includeBinding) search.set('binding', '1');
    if (options.includeSocketTicket) search.set('socket_ticket', '1');
    if (isBindingVersion(options.expectedBindingVersion)) search.set('expectedBindingVersion', String(options.expectedBindingVersion));
    const query = search.toString();
    const path = query ? `/position?${query}` : '/position';
    return requestJson(LOCATOR_API_BASE, path, { signal: options.signal, headers: bindingOwnerHeaders() });
};

export const getEFOfficialMarks = (options: { expectedVersion?: number; signal?: AbortSignal } = {}): Promise<EFOfficialMarksResponse> => {
    const query = isBindingVersion(options.expectedVersion) ? `?expectedVersion=${options.expectedVersion}` : '';
    return requestJson(SYNC_API_BASE, `/official${query}`, { signal: options.signal });
};

export const openEFPositionSocket = (options: {
    includeBinding?: boolean;
    socketTicket?: string | null;
} = {}): WebSocket => {
    requireWritableBackend();
    const url = new URL(`${LOCATOR_API_BASE}/position-stream`);
    if (options.includeBinding) url.searchParams.set('binding', '1');
    if (options.socketTicket) url.searchParams.set('ticket', options.socketTicket);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    return new WebSocket(url.toString());
};
