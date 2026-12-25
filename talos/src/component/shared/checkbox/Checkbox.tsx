import type { ComponentProps } from 'react';
import classNames from 'classnames';
import styles from './checkbox.module.scss';

export default function Checkbox({ className, ...props }: Omit<ComponentProps<'input'>, 'type'>) {
    return <input {...props} type="checkbox" className={classNames(styles.checkbox, className)} />;
}
