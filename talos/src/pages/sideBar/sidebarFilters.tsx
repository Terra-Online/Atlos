import { memo, useMemo, useState, type FC, type SVGProps } from 'react';
import { DEFAULT_SUBCATEGORY_ORDER, MARKER_TYPE_TREE } from '@/data/marker';
import { BINDER_INDEXES_BY_SUB, type BinderIndex } from '@/data/marker/binder';
import { VERSION_NEW_FILTER_GROUPS } from '@/data/marker/versionNew';
import { useFontRegion } from '@/locale/useFontRegion';
import { useLocale, useTranslateGame, useTranslateUI } from '@/locale';
import MarkFilter from '@/pages/markFilter/markFilter';
import { MarkFilterDragProvider } from '@/pages/markFilter/reorderContext';
import MarkSelector from '@/pages/markSelector/markSelector';
import SegmentedControl from '@/component/segmentedControl/SegmentedControl';
import styles from '@/component/shared/siteShell/sideBar.module.scss';
import filterStyles from '@/pages/markFilter/markFilter.module.scss';
import BinderColumns from './BinderColumns';
import { useSidebarModel } from './useSidebarModel';
import { SelectorRows } from './sidebarWindow';
import type { SelectorItem } from './model';
import BossIcon from '@/assets/images/category/boss.svg?react';
import MobIcon from '@/assets/images/category/mob.svg?react';
import NaturalIcon from '@/assets/images/category/natural.svg?react';
import ExplorationIcon from '@/assets/images/category/exploration.svg?react';
import ValuableIcon from '@/assets/images/category/valuable.svg?react';
import CollectionIcon from '@/assets/images/category/collection.svg?react';
import CombatIcon from '@/assets/images/category/combat.svg?react';
import NpcIcon from '@/assets/images/category/npc.svg?react';
import FacilityIcon from '@/assets/images/category/facility.svg?react';
import ArchivesIcon from '@/assets/images/category/archives.svg?react';

const icons: Record<string, FC<SVGProps<SVGSVGElement>>> = {
    boss: BossIcon, mob: MobIcon, natural: NaturalIcon, exploration: ExplorationIcon,
    valuable: ValuableIcon, collection: CollectionIcon, combat: CombatIcon,
    npc: NpcIcon, facility: FacilityIcon, archives: ArchivesIcon,
};
const order = [...DEFAULT_SUBCATEGORY_ORDER.filter(key => key in MARKER_TYPE_TREE), ...Object.keys(MARKER_TYPE_TREE).filter(key => !(DEFAULT_SUBCATEGORY_ORDER as readonly string[]).includes(key))];
export const categoryCount = VERSION_NEW_FILTER_GROUPS.length + order.length;

export const SidebarFilters = memo(function SidebarFilters({ preparedCount, columns = 2, mobile = false }: { preparedCount: number; columns?: 2 | 3 | 4; mobile?: boolean }) {
    const model = useSidebarModel(mobile);
    const [selectedIndexes, setSelectedIndexes] = useState<Partial<Record<string, BinderIndex>>>({});
    const t = useTranslateUI(), game = useTranslateGame(), locale = useLocale();
    const indexLabel = String(t('markFilter.index.label'));
    const indexOptions = useMemo(() => new Map([...BINDER_INDEXES_BY_SUB].map(([category, indexes]) => [
        category, indexes.map(({ sharedKey }) => ({ value: sharedKey, label: String(game(`glossary.binder_${sharedKey}`)) })),
    ])), [game]);
    // Prepare every index's names for the current region, even when a search
    // hides some of them or their rows have yet to be admitted.
    const fontRuns = useMemo(() => [
        { faces: ['db' as const, 'm' as const], text: [
            ...[...model.selectors.values()].filter(item => item.count.total > 0).map(item => item.name),
            ...[...model.binders.values()].filter(({ group }) => group.types.some(type => (model.selectors.get(type.key)?.count.total ?? 0) > 0)).map(item => item.name),
        ].join(''), localized: 'game' as const },
        { faces: ['m' as const], text: order.map(category => String(game(`markerType.category.${category}`))).join(''), localized: 'game' as const },
        { faces: [locale === 'ja-JP' ? 'm' as const : 'h' as const], text: [...indexOptions.values()]
            .flatMap(options => options.map(option => option.label)).join(''), localized: 'game' as const },
        { faces: ['m' as const], text: [
            ...VERSION_NEW_FILTER_GROUPS.map(group => String(t(group.titleKey))),
            String(t('markFilter.archiveHub')), '0123456789/',
        ].join(''), localized: 'ui' as const },
    ], [model, game, t, locale, indexOptions]);
    const fontRef = useFontRegion(fontRuns);
    const isCJK = /^(zh|ja|ko)(-|$)/i.test(locale);
    const renderRows = (items: SelectorItem[]) => <SelectorRows items={items} columns={columns} renderItem={(item, index, style) => <MarkSelector key={item.typeInfo.key} item={item} style={style} index={index} />} />;
    return <MarkFilterDragProvider><div data-sidebar-fonts="true" ref={fontRef} style={{ display: 'contents' }}>
        {VERSION_NEW_FILTER_GROUPS.slice(0, preparedCount).map(group => {
            const items = model.version.get(group.key) ?? [];
            return <MarkFilter key={group.key} idKey={group.key} title={t(group.titleKey)} dataCategory="versionNew"
                columns={columns} itemCount={items.length} initialEmpty={items.length === 0} variant="versionNew" reorderable={false} typeKeys={items.map(item => item.typeInfo.key)}>
                {renderRows(items)}
            </MarkFilter>;
        })}
        {order.slice(0, Math.max(0, preparedCount - VERSION_NEW_FILTER_GROUPS.length)).map(category => {
            const types = MARKER_TYPE_TREE[category];
            const indexes = BINDER_INDEXES_BY_SUB.get(category);
            const binderData = indexes?.find(index => index.sharedKey === selectedIndexes[category]) ?? indexes?.[0];
            const options = indexOptions.get(category);
            const title = String(game(`markerType.category.${category}`));
            const typeKeys = types.filter(type => model.selectors.get(type.key)?.visible).map(type => type.key);
            const items = (binderData?.remaining ?? types).map(type => model.selectors.get(type.key)!).filter(item => item.visible);
            const binders = binderData?.groups.map(group => model.binders.get(group.id)!).filter(item => item.visible) ?? [];
            return <MarkFilter key={category} idKey={category} title={title}
                titleSuffix={category === 'archives' ? <a className={filterStyles.filterTitleLink} href="https://oem.re/intel" target="_blank" rel="noopener noreferrer" onClick={event => event.stopPropagation()}>
                    {isCJK ? '「' : '('}{String(t('markFilter.archiveHub'))}{isCJK ? '」' : ')'}
                </a> : undefined}
                icon={icons[category]} dataCategory={category} columns={columns} binderIndex={binderData?.sharedKey}
                itemCount={items.length + binders.reduce((count, item) => count + 1 + (item.collapseChildren ? 0 : item.children.length), 0)} initialEmpty={typeKeys.length === 0}
                typeKeys={typeKeys}>
                {binderData && options ? <>
                    <SegmentedControl className={filterStyles.binderIndex} options={options} value={binderData.sharedKey}
                        aria-label={`${indexLabel} (${title})`}
                        onChange={value => setSelectedIndexes(previous => ({ ...previous, [category]: value }))} />
                    {binders.length > 0 && <BinderColumns items={binders} />}
                    {items.length > 0 && <div className={styles.remainingSection} style={{ gridTemplateColumns: `var(--mark-filter-columns, repeat(${columns}, minmax(0, 1fr)))` }}>
                        {renderRows(items)}
                    </div>}
                </> : renderRows(items)}
            </MarkFilter>;
        })}
    </div></MarkFilterDragProvider>;
});
