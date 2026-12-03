import { memo, useMemo, useCallback } from 'react';
import type { CSSProperties } from 'react';
import { motion } from 'motion/react';
import styles from '@/pages/markBinder/markBinder.module.scss';
import type { BinderItem, SelectorItem } from '@/pages/sideBar/model';
import { getItemIconUrl } from '@/services/assets/resource';
import { useMarkerStore } from '@/store/marker';
import MarkSelector from '@/pages/markSelector/markSelector';
import { SelectorRows } from '@/pages/sideBar/sidebarWindow';
import { useLayoutVersion } from '@/store/uiPrefs';
import useRegion from '@/store/region';

interface MarkBinderProps {
    item: BinderItem;
    mobile?: boolean;
    splitChildren?: boolean;
}

type StyleVars = CSSProperties & {
    '--progress-percentage'?: string;
};

const MarkBinder = ({ item, mobile = false, splitChildren = false }: MarkBinderProps) => {
    const { group, name: displayName, count: { total, collected }, children, collapseChildren, visible } = item;
    const layoutVersion = useLayoutVersion();
    const currentRegion = useRegion(state => state.currentRegionKey);
    const childColumns = useMemo(() => {
        if (!splitChildren) return [children];
        // The leading column uses its first row for the group header.
        const midpoint = Math.floor(children.length / 2);
        return [children.slice(0, midpoint), children.slice(midpoint)];
    }, [children, splitChildren]);
    const typeKeys = useMemo(() => children.map(child => child.typeInfo.key), [children]);
    const allActive = useMarkerStore(state => typeKeys.length > 0 && typeKeys.every(key => state.filter.includes(key)));
    const renderedSignature = typeKeys.join(',');

    // Binder selection has highest priority: can both select and deselect all types
    const handleToggleAll = useCallback(() => {
        const currentFilter = useMarkerStore.getState().filter;
        const currentlyAllActive =
            typeKeys.length > 0 && typeKeys.every((k) => currentFilter.includes(k));
        useMarkerStore.getState().setFilterKeys(typeKeys, !currentlyAllActive);
    }, [typeKeys]);
    const renderChild = useCallback((child: SelectorItem, index: number, style: CSSProperties) => {
        // The virtual grid already owns the row's position through scroll and reflow.
        if (style.gridRow) return <div key={child.typeInfo.key} style={style}
            data-sidebar-row={Number(style.gridRow) - 1} data-sidebar-index={index}>
            <MarkSelector item={child} />
        </div>;
        return <motion.div key={child.typeInfo.key} style={style} data-sidebar-index={index}
            layout="position" layoutDependency={`${currentRegion}:${index}:${layoutVersion}:${displayName}:${renderedSignature}`}
            transition={{ type: 'spring', stiffness: 400, damping: 38 }}>
            <MarkSelector item={child} />
        </motion.div>;
    }, [currentRegion, layoutVersion, displayName, renderedSignature]);

    if (!visible) return null;

    // Drop and archive groups have their own assets. Tier and faction are labels.
    const iconKey = group.sharedKey === 'rsch' ? 'investigate'
        : group.sharedKey === 'drop' || group.sharedKey === 'ctgr' ? group.dropKey : undefined;
    const isComplete = total > 0 && collected >= total;
    const progressPct = total > 0 ? Math.round((collected / total) * 100) : 0;

    return (
        // All visual effects + click handler on the entire wrap
        <div
            className={`${styles.binderWrap} ${splitChildren ? styles.split : ''} ${allActive ? styles.active : ''} ${isComplete ? styles.completed : ''}`}
            style={{ '--progress-percentage': `${progressPct}%` } as StyleVars}
            onClick={handleToggleAll}
            data-binder-wrap="true"
            data-active={allActive ? 'true' : 'false'}
        >
            {/* Header: layout only, click bubbles up to wrap */}
            <div
                className={`${styles.binderItem} ${iconKey ? '' : styles.textHeader}`}
                data-binder-keys={renderedSignature}
            >
                {iconKey && <span className={styles.binderIcon}>
                    <img
                        src={getItemIconUrl(iconKey, 'webp')}
                        alt={displayName}
                        loading='eager'
                        decoding='async'
                        draggable="false"
                        onError={(e) => {
                            (e.target as HTMLImageElement).style.display = 'none';
                        }}
                    />
                </span>}
                <span className={styles.binderName}>{displayName}</span>
                <span className={styles.binderStat}>{collected}/{total}</span>
            </div>
            {/* Children: stop propagation so child selector clicks don't also trigger wrap */}
            {!collapseChildren && childColumns.map((column, index) => (
                <div key={index} className={`${styles.binderChildren} ${mobile ? styles.mobileChildren : ''}`} onClick={(e) => e.stopPropagation()}>
                    <SelectorRows items={column} columns={mobile ? 2 : 1} compact renderItem={renderChild} />
                </div>
            ))}
        </div>
    );
};

export default memo(MarkBinder);
