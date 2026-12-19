// A callback or reset link belongs to the backend that issued it.
export function stripAuthCallback(url: URL): void {
    for (const key of ['auth_code', 'error', 'error_description', 'state', 'code', 'token', 'email']) {
        url.searchParams.delete(key);
    }
}
