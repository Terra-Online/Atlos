import type { BinderItem, SelectorItem } from './model';

interface Section {
    item: BinderItem;
    rows: SelectorItem[];
    continuation?: boolean;
}

// Estimate in rem using the compact selector row, group header, padding and margin.
// The continuation has its own padding and margin but no header.
const rowHeight = 3.2;
const headerHeight = 2.5;
const groupSpacing = 1.25;
const childrenPadding = 0.3;

function height(item: BinderItem): number {
    return headerHeight + groupSpacing + (item.collapseChildren ? 0 : childrenPadding + item.children.length * rowHeight);
}

export function computeBinderColumns(items: readonly BinderItem[]): Section[][] {
    const largestFirst = items.filter(item => item.visible).sort((a, b) => height(b) - height(a));
    const columns: Section[][] = [[], []];
    const heights = [0, 0];
    for (const item of largestFirst) {
        const column = heights[0] <= heights[1] ? 0 : 1;
        columns[column].push({ item, rows: item.children });
        heights[column] += height(item);
    }

    // Pack whole groups first. Only their residual height difference needs
    // balancing, so the tail goes below the complete groups in the other column.
    const taller = heights[0] >= heights[1] ? 0 : 1;
    const shorter = 1 - taller;
    const longest = columns[taller][0];
    if (!longest || longest.item.collapseChildren) return columns;
    const difference = heights[taller] - heights[shorter];
    const tailSize = Math.min(longest.rows.length - 1,
        Math.round((difference - groupSpacing - childrenPadding) / (2 * rowHeight)));
    // A single orphaned row is harder to associate with the group than a small
    // difference between the column heights.
    if (tailSize < 2) return columns;

    const tail = longest.rows.slice(-tailSize);
    longest.rows = longest.rows.slice(0, -tailSize);
    columns[shorter].push({ item: longest.item, rows: tail, continuation: true });
    return [columns[taller], columns[shorter]];
}
