import { backendKey } from '@/services/http/backendEnvironment';

export type EFTrackerScope = 'balanced' | 'gatherSpot' | 'collection' | 'manual';

export const EF_TRACKER_SCOPES: readonly EFTrackerScope[] = ['balanced', 'gatherSpot', 'collection', 'manual'];

type TrackerPreferences = {
    scope?: EFTrackerScope[];
    trackPoints?: boolean;
    centerOnPosition?: boolean;
    intervalMs?: number;
};

export type EFTrackerConf = TrackerPreferences & {
    enabled: boolean;
    baseUrl: string;
    roleId: string;
    serverId: number;
    bindingUid?: string;
    bindingVersion?: number;
    locatorSync: boolean;
};

export const LOCATOR_CONFIG_KEY = backendKey('endfield.tracker.config');
export const LOCATOR_CONFIG_UPDATED_EVENT = 'endfield:tracker-config-updated';

export const isBindingVersion = (value: unknown): value is number =>
    typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

export const isOlderBindingVersion = (version: unknown, current: unknown): boolean =>
    isBindingVersion(current) && (!isBindingVersion(version) || version < current);

export const getEFTrackerBindingKey = (
    config: Pick<EFTrackerConf, 'baseUrl' | 'roleId' | 'serverId' | 'bindingVersion'> | null,
    owner: number,
): string => JSON.stringify([owner, config?.baseUrl, config?.roleId, config?.serverId, config?.bindingVersion ?? null]);

export const subscribeEFTrackerConf = (listener: () => void): (() => void) => {
    const onStorage = (event: StorageEvent) => {
        if (event.key === LOCATOR_CONFIG_KEY || event.key === null) listener();
    };
    window.addEventListener(LOCATOR_CONFIG_UPDATED_EVENT, listener);
    window.addEventListener('storage', onStorage);
    return () => {
        window.removeEventListener(LOCATOR_CONFIG_UPDATED_EVENT, listener);
        window.removeEventListener('storage', onStorage);
    };
};

const normalizeScope = (scope: unknown): EFTrackerScope | null => {
    if (scope === 'auto') return 'balanced';
    if (scope === 'enemy') return 'manual';
    return EF_TRACKER_SCOPES.includes(scope as EFTrackerScope)
        ? scope as EFTrackerScope
        : null;
};

const readStoredConfig = (stored?: string | null): Partial<EFTrackerConf> => {
    try {
        const raw = stored === undefined ? localStorage.getItem(LOCATOR_CONFIG_KEY) : stored;
        return raw ? (JSON.parse(raw) as Partial<EFTrackerConf> | null) ?? {} : {};
    } catch {
        return {};
    }
};

const preferencesFrom = (config: Partial<EFTrackerConf>): TrackerPreferences => ({
    scope: Array.isArray(config.scope)
        ? config.scope.map(normalizeScope).filter((item): item is EFTrackerScope => item !== null)
        : undefined,
    trackPoints: config.trackPoints ?? true,
    centerOnPosition: config.centerOnPosition ?? false,
    intervalMs: config.intervalMs,
});

export const readEFTrackerPreferences = (): TrackerPreferences => preferencesFrom(readStoredConfig());

export const readEFTrackerConf = (stored?: string | null): EFTrackerConf | null => {
    const config = readStoredConfig(stored);
    if (!config.baseUrl || !config.roleId || config.serverId == null) return null;
    return {
        ...preferencesFrom(config),
        enabled: config.enabled ?? false,
        baseUrl: config.baseUrl,
        roleId: config.roleId,
        serverId: Number(config.serverId),
        bindingUid: typeof config.bindingUid === 'string' ? config.bindingUid : undefined,
        bindingVersion: isBindingVersion(config.bindingVersion) ? config.bindingVersion : undefined,
        locatorSync: config.locatorSync ?? false,
    };
};

const writeConfig = (config: Partial<EFTrackerConf>): void => {
    localStorage.setItem(LOCATOR_CONFIG_KEY, JSON.stringify(config));
    window.dispatchEvent(new CustomEvent(LOCATOR_CONFIG_UPDATED_EVENT));
};

export const saveEFTrackerConf = (config: EFTrackerConf): void => writeConfig(config);

export const saveEFTrackerPreferences = (patch: TrackerPreferences): void =>
    writeConfig({ ...(readEFTrackerConf() ?? readEFTrackerPreferences()), ...patch });

export const clearEFTrackerBinding = (): void => {
    const config = readStoredConfig();
    if (config.roleId !== undefined || config.serverId !== undefined || config.baseUrl !== undefined ||
        config.bindingVersion !== undefined || config.bindingUid !== undefined) writeConfig(preferencesFrom(config));
};

export const removeEFTrackerConf = (): void => {
    localStorage.removeItem(LOCATOR_CONFIG_KEY);
    window.dispatchEvent(new CustomEvent(LOCATOR_CONFIG_UPDATED_EVENT));
};
