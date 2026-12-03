import MarkBinder from '@/pages/markBinder/markBinder';
import styles from '@/component/shared/siteShell/sideBar.module.scss';
import { computeBinderColumns } from './binderMasonry';
import type { BinderItem } from './model';

export default function BinderColumns({ items }: { items: readonly BinderItem[] }) {
    return <div className={styles.binderSection} data-binder-columns>
        {computeBinderColumns(items).map((column, index) =>
            <div key={index} data-binder-column={index} className={styles.binderColumn}>
                {column.map(({ item, rows, continuation }) =>
                    <MarkBinder key={item.group.id} item={item} rows={rows} continuation={continuation} />)}
            </div>)}
    </div>;
}
