export type EFTrackerScope = 'balanced' | 'gatherSpot' | 'collection' | 'manual';

export const EF_TRACKER_SCOPES: readonly EFTrackerScope[] = ['balanced', 'gatherSpot', 'collection', 'manual'];

export type EFTrackerConf = {
    enabled: boolean;
    baseUrl: string;
    roleId: string;
    serverId: number;
    bindingVersion?: number;
    locatorSync: boolean;
    scope?: EFTrackerScope[];
    trackPoints?: boolean;
    centerOnPosition?: boolean;
    intervalMs?: number;
};

export const LOCATOR_CONFIG_KEY = 'endfield.tracker.config';
export const LOCATOR_CONFIG_UPDATED_EVENT = 'endfield:tracker-config-updated';

export const isBindingVersion = (value: unknown): value is number =>
    typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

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

export const readEFTrackerConf = (): EFTrackerConf | null => {
    try {
        const raw = localStorage.getItem(LOCATOR_CONFIG_KEY);
        if (!raw) return null;
        const parsed = JSON.parse(raw) as Partial<EFTrackerConf>;
        if (!parsed.baseUrl || !parsed.roleId || parsed.serverId === undefined || parsed.serverId === null) {
            return null;
        }

        return {
            enabled: parsed.enabled ?? false,
            baseUrl: parsed.baseUrl,
            roleId: parsed.roleId,
            serverId: Number(parsed.serverId),
            bindingVersion: isBindingVersion(parsed.bindingVersion) ? parsed.bindingVersion : undefined,
            locatorSync: parsed.locatorSync ?? false,
            scope: Array.isArray(parsed.scope)
                ? parsed.scope
                    .map(normalizeScope)
                    .filter((item): item is EFTrackerScope => item !== null)
                : undefined,
            trackPoints: parsed.trackPoints ?? true,
            centerOnPosition: parsed.centerOnPosition ?? false,
            intervalMs: parsed.intervalMs,
        };
    } catch {
        return null;
    }
};

export const saveEFTrackerConf = (config: EFTrackerConf): void => {
    localStorage.setItem(LOCATOR_CONFIG_KEY, JSON.stringify(config));
    window.dispatchEvent(new CustomEvent(LOCATOR_CONFIG_UPDATED_EVENT));
};

export const removeEFTrackerConf = (): void => {
    localStorage.removeItem(LOCATOR_CONFIG_KEY);
    window.dispatchEvent(new CustomEvent(LOCATOR_CONFIG_UPDATED_EVENT));
};
