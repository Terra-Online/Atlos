import { useEffect, useState, type ReactNode } from 'react';
import ImageIcon from '@/assets/logos/images.svg?react';
import styles from './attachments.module.scss';

export function AttachmentList({ children }: { children: ReactNode }) {
    return <div className={styles.attachments}>{children}</div>;
}

export function AttachmentRow({ file, name, clearLabel, disabled, onRemove, children }: {
    file: File | string;
    name: string;
    clearLabel: string;
    disabled: boolean;
    onRemove: () => void;
    children?: ReactNode;
}) {
    const [preview, setPreview] = useState<string>();
    const [loaded, setLoaded] = useState(false);
    useEffect(() => {
        if (typeof file === 'string') return;
        const url = URL.createObjectURL(file);
        setPreview(url);
        return () => URL.revokeObjectURL(url);
    }, [file]);

    return (
        <div className={styles.row}>
            <button
                type="button"
                className={styles.attachment}
                aria-label={`${clearLabel} ${name}`}
                title={clearLabel}
                disabled={disabled}
                onClick={onRemove}
            >
                <span className={styles.thumbnail} aria-hidden="true">
                    {!loaded && <ImageIcon />}
                    <img src={typeof file === 'string' ? file : preview} alt="" hidden={!loaded}
                        onLoad={() => setLoaded(true)} onError={() => setLoaded(false)} />
                </span>
                <span className={styles.filename}>{name}</span>
            </button>
            {children}
        </div>
    );
}
