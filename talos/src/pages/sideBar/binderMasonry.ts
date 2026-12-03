import type { BinderItem } from './model';

type Row = { key: string; columns: BinderItem[][] } | { key: string; split: BinderItem };

// Eight compact rows are already over 25rem tall before the header.
const MIN_SPLIT_ROWS = 8;
const visibleRows = (item: BinderItem) => item.collapseChildren ? 0 : item.children.length;
const sharedKeyRank = ({ group }: BinderItem) => group.sharedKey === 'rsch' ? 0 : group.sharedKey === 'ctgr' ? 1 : 2;

function balanceColumns(items: BinderItem[]): BinderItem[][] {
    const left: BinderItem[] = [];
    const right: BinderItem[] = [];
    let leftHeight = 0;
    let rightHeight = 0;
    items.sort((a, b) => visibleRows(b) - visibleRows(a) || sharedKeyRank(a) - sharedKeyRank(b));

    for (const item of items) {
        const height = 1 + visibleRows(item);
        if (leftHeight <= rightHeight) {
            left.push(item);
            leftHeight += height;
        } else {
            right.push(item);
            rightHeight += height;
        }
    }

    left.sort((a, b) => sharedKeyRank(a) - sharedKeyRank(b));
    right.sort((a, b) => sharedKeyRank(a) - sharedKeyRank(b));
    return leftHeight >= rightHeight ? [left, right] : [right, left];
}

export function computeBinderRows(items: readonly BinderItem[], singleColumn: boolean): Row[] {
    const visible = items.filter(item => item.visible);
    if (singleColumn) return [{ key: 'leading', columns: [visible] }];

    const rows: Row[] = [];
    let shortGroups: BinderItem[] = [];
    let key = 'leading';
    for (const item of visible) {
        if (visibleRows(item) < MIN_SPLIT_ROWS) {
            shortGroups.push(item);
            continue;
        }

        // Keep adjacent short groups balanced, then start both halves of a
        // long group together before filling the next pair of columns.
        if (shortGroups.length) rows.push({ key, columns: balanceColumns(shortGroups) });
        rows.push({ key: item.group.id, split: item });
        shortGroups = [];
        key = `after:${item.group.id}`;
    }
    if (shortGroups.length) rows.push({ key, columns: balanceColumns(shortGroups) });
    return rows;
}
