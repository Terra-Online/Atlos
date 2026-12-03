import { useMemo } from 'react';
import MarkBinder from '@/pages/markBinder/markBinder';
import styles from '@/component/shared/siteShell/sideBar.module.scss';
import { computeBinderRows } from './binderMasonry';
import type { BinderItem } from './model';

interface Props {
    items: readonly BinderItem[];
    mobile: boolean;
    singleColumn?: boolean;
}

export default function BinderColumns({ items, mobile, singleColumn = false }: Props) {
    const rows = useMemo(() => computeBinderRows(items, mobile || singleColumn), [items, mobile, singleColumn]);
    return <div className={styles.binderSection}>
        {rows.map(row => 'split' in row
            ? <MarkBinder key={row.key} item={row.split} splitChildren />
            : <div className={styles.binderRow} key={row.key}>
                {row.columns.map((column, index) => <div className={styles.binderColumn} key={index}>
                    {column.map(item => <MarkBinder key={item.group.id} item={item} mobile={mobile} />)}
                </div>)}
            </div>)}
    </div>;
}
