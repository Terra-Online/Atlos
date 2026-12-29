import type { IMarkerType } from '@/data/marker';
import { BINDER_INDEXES_BY_SUB, binderIndexKey, binderTitleKey, type BinderGroup } from '@/data/marker/binder';

export type Count = { total: number; collected: number };
export type Translate = (key: string) => string | number | null | undefined;
export interface SelectorItem {
    typeInfo: IMarkerType;
    name: string;
    count: Count;
    visible: boolean;
}
export interface BinderItem {
    group: BinderGroup;
    name: string;
    count: Count;
    visible: boolean;
    children: SelectorItem[];
    collapseChildren: boolean;
}

export function selectorItem(typeInfo: IMarkerType, count: Count, search: string, translate: Translate): SelectorItem {
    const name = String(translate(`markerType.key.${typeInfo.key}`) ?? '');
    if (!search || count.total <= 0) return { typeInfo, name, count, visible: count.total > 0 };

    const query = search.toLowerCase();
    const matches = (token: string) => token.toLowerCase().includes(query);
    const indexes = BINDER_INDEXES_BY_SUB.get(typeInfo.category.sub) ?? [];
    const visible = matches(typeInfo.key) || matches(name) || indexes.some(({ sharedKey }) => {
        const raw = typeInfo[sharedKey]?.trim();
        if (!raw) return false;
        const key = binderIndexKey(raw);
        return matches(raw) || matches(key) || matches(String(translate(binderTitleKey(sharedKey, key)) ?? ''));
    });
    return { typeInfo, name, count, visible };
}

export function binderItem(group: BinderGroup, items: ReadonlyMap<string, SelectorItem>, search: string, translate: Translate, mobile: boolean): BinderItem {
    const title = translate(binderTitleKey(group.sharedKey, group.dropKey));
    const name = typeof title === 'string' && title.trim() ? title : group.dropName;
    const rendered = group.types.map(type => items.get(type.key)).filter((item): item is SelectorItem => !!item?.visible);
    const count = rendered.reduce((sum, item) => ({ total: sum.total + item.count.total, collected: sum.collected + item.count.collected }), { total: 0, collected: 0 });
    const complete = (item: SelectorItem) => item.count.total > 0 && item.count.collected >= item.count.total;
    const children = [...rendered].sort((a, b) => Number(complete(b)) - Number(complete(a)));
    return { group, name, count, children, visible: children.length > 0,
        collapseChildren: !mobile && search === '' && rendered.length <= 1 };
}
