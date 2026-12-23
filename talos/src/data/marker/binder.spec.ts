import { describe, expect, it } from 'vitest';
import game from '@/locale/data/game/en-US.json';
import { BINDER_INDEXES_BY_SUB, binderTitleKey } from './binder';
import { MARKER_TYPE_TREE } from './index';

describe('binder indexes', () => {
    it.each(['mob', 'archives'])('partitions every %s type once in each index', category => {
        const expected = MARKER_TYPE_TREE[category].map(type => type.key).sort();
        for (const index of BINDER_INDEXES_BY_SUB.get(category)!) {
            const grouped = index.groups.flatMap(group => group.types);
            const entries = [...grouped, ...index.remaining].map(type => type.key).sort();
            expect(entries).toEqual(expected);
            expect(grouped.every(type => type[index.sharedKey]?.trim())).toBe(true);
            expect(index.remaining.every(type => !type[index.sharedKey]?.trim())).toBe(true);
        }
    });

    it('uses the game catalogs for the available group names', () => {
        for (const indexes of BINDER_INDEXES_BY_SUB.values()) {
            for (const { groups } of indexes) {
                for (const group of groups) {
                    const [, prefix, key] = binderTitleKey(group.sharedKey, group.dropKey).split('.');
                    const catalog = game.markerType[prefix as keyof typeof game.markerType];
                    expect(catalog, group.dropName).toHaveProperty(key);
                }
            }
        }
    });
});
