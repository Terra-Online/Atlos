import { memo, useState } from 'react';
import styles from './camera-bar.module.scss';

// Keep the outgoing digit in CSS so copying or sampling the readout always
// returns exactly one current value. Align decimal places from the right.
export const RollingNumber = memo(function RollingNumber({
    value,
}: {
    value: string;
}) {
    const [reading, setReading] = useState({ current: value, from: value });
    if (reading.current !== value) {
        setReading({ current: value, from: reading.current });
    }
    const { from } = reading;
    return (
        <span
            className={styles.number}
            dir='ltr'
            data-direction={Number(value) < Number(from) ? 'down' : 'up'}
        >
            {Array.from(value, (char, i) => {
                const place = i - value.length;
                const old = from.at(place);
                const rolling =
                    old && old !== char && /\d/.test(char) && /\d/.test(old);
                return (
                    <span
                        key={place + char}
                        data-from={rolling ? old : undefined}
                    >
                        {char}
                    </span>
                );
            })}
        </span>
    );
});
