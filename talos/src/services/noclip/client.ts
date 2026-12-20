import { pointPath } from './route';
import { isCatalog, type Catalog } from './types';

const catalogUrl = import.meta.env.VITE_WORLD_CATALOG_URL as string | undefined;
export const viewerUrl =
    (import.meta.env.VITE_WORLD_URL as string | undefined) ||
    'https://world.opendfieldmap.org/';
const regional = import.meta.env.VITE_WORLD_CATALOGS as Record<string, string> | undefined;
const requests = new Map<string, Promise<Catalog>>();

const json = async (url: string): Promise<unknown> => {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`3D data: HTTP ${response.status}`);
    return response.json();
};
export const loadCatalog = (region: string): Promise<Catalog> | undefined => {
    const url = regional ? regional[region] : catalogUrl;
    if (!url) return;
    const cached = requests.get(url);
    if (cached) return cached;
    const request = json(url)
        .then((v) => {
            if (!isCatalog(v)) throw new Error('Invalid 3D release');
            return v;
        })
        .catch((error: unknown) => {
            requests.delete(url);
            throw error;
        });
    requests.set(url, request);
    return request;
};

export const previewLink = (
    point: string,
    options?: { planRoute: 'nearest' },
): string => {
    const url = new URL(viewerUrl, location.href);
    url.pathname = pointPath(point);
    url.search = '';
    url.hash = '';
    if (options) url.searchParams.set('planRoute', options.planRoute);
    return url.href;
};
