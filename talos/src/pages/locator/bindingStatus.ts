import { retryLoad } from '@/lib/async/retryLoad';
import { getEFBindingStatus, isEFAccountMismatch } from '@/services/endfield';

export const isBindingUnauthorized = (error: unknown): boolean =>
    typeof error === 'object' && error !== null && 'status' in error && error.status === 401;

/** A failed lookup is unknown, never evidence that the account is unbound. */
export const loadBindingStatus = (signal: AbortSignal) => retryLoad(getEFBindingStatus, {
    signal,
    onRetry: (error) => {
        // Retrying an expired or replaced cookie cannot verify this binding.
        if (isBindingUnauthorized(error) || isEFAccountMismatch(error)) throw error;
    },
});
