import { useId, type CSSProperties, type HTMLAttributes, type Ref } from 'react';
import classNames from 'classnames';
import styles from './segmentedControl.module.scss';

type DataAttributes = { [attribute: `data-${string}`]: string | number | boolean | undefined };

interface Option<T> {
    value: T;
    label: string;
    onIntent?: () => void;
    inputData?: DataAttributes;
}

interface Props<T> extends Pick<HTMLAttributes<HTMLDivElement>, 'aria-busy' | 'className'>, DataAttributes {
    options: readonly Option<T>[];
    value: T;
    onChange: (value: T) => void;
    onReselect?: (value: T) => void;
    'aria-label': string;
    ref?: Ref<HTMLDivElement>;
}

export default function SegmentedControl<T extends string>({ options, value, onChange, onReselect,
    className, ...groupProps }: Props<T>) {
    const name = useId();
    if (!options.length) return null;
    const style = {
        '--segment-count': options.length,
        '--segment-index': options.findIndex((option) => option.value === value),
    } as CSSProperties;

    return <div {...groupProps} className={classNames(styles.control, className)} role="radiogroup" style={style}>
        {options.map((option) => {
            const selected = option.value === value;
            return <label key={option.value} className={styles.segment} onPointerEnter={option.onIntent}>
                <input {...option.inputData} type="radio" name={name} value={option.value} checked={selected}
                    onChange={() => onChange(option.value)}
                    onClick={selected && onReselect ? () => onReselect(option.value) : undefined}
                    onFocus={option.onIntent} />
                <span>{option.label}</span>
            </label>;
        })}
    </div>;
}
