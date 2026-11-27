import { Color } from 'three';


const low = new Color('#9b72ac');
const middle = new Color('#567fba');
const high = new Color('#dfad65');
const middlePosition = 0.52;

export function elevationColor(value: number, target: Color): Color {
    const t = Math.max(0, Math.min(1, value));
    const lower = t <= middlePosition;
    const u = lower ? t / middlePosition : (t - middlePosition) / (1 - middlePosition);
    const eased = u * u * (3 - 2 * u);
    return target.copy(lower ? low : middle).lerp(lower ? middle : high, eased);
}

export const elevationGradient = 'linear-gradient(90deg, ' + Array.from({ length: 25 }, (_, i) => {
    return '#' + elevationColor(i / 24, new Color()).getHexString();
}).join(', ') + ')';

export const connectionColors = { rope: '#207d83', lift: '#a15a30', launch: '#855485', jumpMachine: '#c65370' };
