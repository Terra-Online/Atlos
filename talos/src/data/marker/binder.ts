import { MARKER_TYPE_TREE, type IMarkerType } from './index';

export type BinderIndex = 'drop' | 'tier' | 'faction' | 'ctgr' | 'rsch';

const titleKeyPrefixes: Record<BinderIndex, string> = {
    drop: 'markerType.drop',
    tier: 'markerType.tier',
    faction: 'markerType.faction',
    ctgr: 'markerType.FileCtgr',
    rsch: 'markerType.researchId',
};

const indexesByCategory: Record<string, readonly BinderIndex[]> = {
    mob: ['drop', 'tier', 'faction'],
    archives: ['ctgr', 'rsch'],
};

export interface BinderGroup {
    id: string;
    dropKey: string;
    dropName: string;
    types: IMarkerType[];
    sharedKey: BinderIndex;
}

interface BinderData {
    sharedKey: BinderIndex;
    groups: BinderGroup[];
    remaining: IMarkerType[];
}

export function binderIndexKey(value: string): string {
    const key = value.toLowerCase().replace(/['’]/g, '').replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
    // Preserve the spelling used in the game catalogs.
    return key === 'fungal_kings_dust' ? 'fungal_king_s_dust' : key;
}

export function binderTitleKey(index: BinderIndex, key: string): string {
    return `${titleKeyPrefixes[index]}.${key}`;
}

function computeBinderData(types: IMarkerType[], sharedKey: BinderIndex): BinderData {
    const grouped = new Map<string, BinderGroup>();
    const remaining: IMarkerType[] = [];

    for (const type of types) {
        const dropName = type[sharedKey]?.trim() ?? '';
        const dropKey = binderIndexKey(dropName);
        if (!dropKey) {
            remaining.push(type);
            continue;
        }
        const group = grouped.get(dropKey);
        if (group) {
            group.types.push(type);
        } else {
            grouped.set(dropKey, { id: `${sharedKey}:${dropKey}`, dropKey, dropName, types: [type], sharedKey });
        }
    }

    // Keep groups with multiple types before singleton groups.
    const groups = [...grouped.values()].sort((a, b) => Number(b.types.length > 1) - Number(a.types.length > 1));
    return { sharedKey, groups, remaining };
}

export const BINDER_INDEXES_BY_SUB = new Map<string, readonly BinderData[]>(
    Object.entries(indexesByCategory).map(([category, indexes]) => [
        category, indexes.map(index => computeBinderData(MARKER_TYPE_TREE[category] ?? [], index)),
    ]),
);

export const BINDER_GROUPS = [...BINDER_INDEXES_BY_SUB.values()].flatMap(indexes => indexes.flatMap(index => index.groups));
