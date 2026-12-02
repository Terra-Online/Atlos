import { rubyParts } from '@/lib/i18n/ruby.js';
import type { AnyLabel } from '@/data/map/label/types';
import styles from '@/services/map/label.module.scss';

export function labelElement(type: AnyLabel['type'], value: string): HTMLDivElement {
    const label = document.createElement('div');
    label.className = type === 'site' ? styles.innerSite : styles.innerSub;
    for (const { text, reading } of rubyParts(value)) {
        if (!reading) {
            label.append(text);
            continue;
        }
        const ruby = document.createElement('ruby');
        const rt = document.createElement('rt');
        rt.textContent = reading;
        ruby.append(text, rt);
        label.append(ruby);
    }
    return label;
}
