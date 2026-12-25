import { useEffect, useState } from 'react';
import { fetchCollectionRates, type CollectionRates } from '@/services/progress';

type Counts = { marked: number; eligible: number };
type Rates = Map<string, Counts>;

let cache: { expires: number; rates: Rates } | undefined;
let pending: Promise<Rates> | undefined;

const roundPercent = (marked: number, eligible: number, scale: number): number =>
    Math.floor((200 * scale * marked + eligible) / (2 * eligible));

export const formatCollectionRate = ({ marked, eligible }: Counts): string => {
    const tenths = roundPercent(marked, eligible, 10);
    if (tenths === 0 && marked > 0) return '<0.1%';
    if (tenths === 1000 && marked < eligible) return '>99.9%';
    return `${(tenths / 10).toFixed(1)}%`;
};

export const collectionTolerance = ({ marked, eligible }: Counts) => {
    // Use a numeric base even when the compact label says "<0.1%".
    const edge = Math.min(marked, eligible - marked) / eligible;
    const digits = edge < 0.001 ? 3 : edge < 0.01 ? 2 : 1;
    const scale = 10 ** digits;
    const main = roundPercent(marked, eligible, scale);
    const z = 1.959963984540054;
    const denominator = eligible + z * z;
    const center = (marked + z * z / 2) / denominator;
    const halfWidth = z * Math.sqrt(marked * (1 - marked / eligible) + z * z / 4) / denominator;
    // Subtract from the displayed proportion, not from the Wilson midpoint.
    // Work in integer display units so both limits round outwards.
    const low = Math.max(0, Math.floor((center - halfWidth) * 100 * scale));
    const high = Math.min(100 * scale, Math.ceil((center + halfWidth) * 100 * scale));
    const fixed = (value: number) => (value / scale).toFixed(digits);
    return { main: `${fixed(main)}%`, upper: `+${fixed(high - main)}`, lower: `−${fixed(main - low)}` };
};

const parseRates = ({ schemaVersion, minimumEligible, points }: CollectionRates): Rates => {
    if (schemaVersion !== 1 || !Number.isSafeInteger(minimumEligible) || minimumEligible < 1 || !Array.isArray(points)) {
        throw new Error('Invalid collection snapshot');
    }
    const rates: Rates = new Map();
    for (const [id, marked, eligible] of points) {
        if (typeof id !== 'string' || !id || rates.has(id)
            || !Number.isSafeInteger(marked) || !Number.isSafeInteger(eligible)
            || marked < 0 || marked > eligible || eligible < minimumEligible) {
            throw new Error('Invalid collection counts');
        }
        rates.set(id, { marked, eligible });
    }
    return rates;
};

const loadRates = (): Promise<Rates> => {
    if (cache && cache.expires > Date.now()) return Promise.resolve(cache.rates);
    pending ??= fetchCollectionRates().then(parseRates).then(rates => {
        cache = { rates, expires: Date.now() + 60_000 };
        return rates;
    }).finally(() => { pending = undefined; });
    return pending;
};

export const useCollectionRate = (pointId?: string) => {
    const [result, setResult] = useState<{ id: string; counts?: Counts }>();
    useEffect(() => {
        if (!pointId) return;
        let disposed = false;
        const refresh = () => {
            void loadRates().then(rates => {
                if (!disposed) setResult({ id: pointId, counts: rates.get(pointId) });
            }).catch(() => {
                if (!disposed) setResult({ id: pointId });
            });
        };
        refresh();
        const timer = window.setInterval(refresh, 30 * 60_000);
        return () => {
            disposed = true;
            window.clearInterval(timer);
        };
    }, [pointId]);

    return {
        counts: result && result.id === pointId ? result.counts : undefined,
        loading: Boolean(pointId && result?.id !== pointId),
    };
};
