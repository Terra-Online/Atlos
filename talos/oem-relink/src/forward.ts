import { buildSeoOgImageUrl, resolveTargetChannel, resolveTargetKind } from './og-url';
import { publicContentDescription } from './content-preview';
import { readRegionRouteCode, regionPagePath } from '../../src/services/routing/regionRoutes.js';
import { resolveShareCard } from './region-card';
import { SEO_REGION_CATALOGS } from './region-catalog.generated';
import {
    getSeoPointPreview,
    type SeoPointPreview,
    type SeoPointPreviewLocale,
} from './seo-preview';
import {
    resolveHostDecision,
    resolveTargetOrigin,
    type CountrySource,
} from './host';
import {
    buildPreviewImageUrl, isSocialPreviewBot, MAP_DESCRIPTION, MAP_TITLE, resolveDomainPreview, socialPreviewResponse,
} from './social-preview';
import { WORKER_VERSION } from './version';

type ResolvedSeoPointPreview = SeoPointPreview & {
    image: string;
    url: string;
};

type UnknownRecord = Record<string, unknown>;

const isRecord = (value: unknown): value is UnknownRecord =>
    typeof value === 'object' && value !== null;

const getRequestCf = (request: Request): UnknownRecord => {
    const cf = (request as Request & { cf?: unknown }).cf;
    return isRecord(cf) ? cf : {};
};

const getStringValue = (
    obj: UnknownRecord,
    key: string,
): string | undefined => {
    const value = obj[key];
    return typeof value === 'string' ? value : undefined;
};

const getNumberValue = (
    obj: UnknownRecord,
    key: string,
): number | undefined => {
    const value = obj[key];
    return typeof value === 'number' ? value : undefined;
};

const getBooleanValue = (
    obj: UnknownRecord,
    key: string,
): boolean | undefined => {
    const value = obj[key];
    return typeof value === 'boolean' ? value : undefined;
};

const hasValue = (value: unknown): boolean => {
    if (value === null || value === undefined) return false;
    if (typeof value === 'string') return value.trim().length > 0;
    if (Array.isArray(value)) return value.length > 0;
    if (isRecord(value)) return Object.keys(value).length > 0;
    return true;
};

const setIfHasValue = (
    target: UnknownRecord,
    key: string,
    value: unknown,
): void => {
    if (hasValue(value)) {
        target[key] = value;
    }
};

const parseJsonHeader = (request: Request, key: string): unknown => {
    const raw = request.headers.get(key);
    if (!raw) return undefined;
    if (raw[0] !== '{' && raw[0] !== '[') {
        return raw;
    }
    try {
        return JSON.parse(raw);
    } catch {
        return raw;
    }
};

const collectDebugProfile = (request: Request): UnknownRecord => {
    const cf = getRequestCf(request);
    const botManagement = isRecord(cf.botManagement)
        ? cf.botManagement
        : undefined;

    const profile: UnknownRecord = {};
    setIfHasValue(
        profile,
        'availableCfKeys',
        Object.keys(cf)
            .filter((key) => !key.toLowerCase().startsWith('tls'))
            .sort(),
    );

    const geo: UnknownRecord = {};
    setIfHasValue(geo, 'country', getStringValue(cf, 'country'));
    setIfHasValue(geo, 'continent', getStringValue(cf, 'continent'));
    setIfHasValue(geo, 'city', getStringValue(cf, 'city'));
    setIfHasValue(geo, 'region', getStringValue(cf, 'region'));
    setIfHasValue(geo, 'regionCode', getStringValue(cf, 'regionCode'));
    setIfHasValue(geo, 'postalCode', getStringValue(cf, 'postalCode'));
    setIfHasValue(geo, 'metroCode', getStringValue(cf, 'metroCode'));
    setIfHasValue(geo, 'latitude', getStringValue(cf, 'latitude'));
    setIfHasValue(geo, 'longitude', getStringValue(cf, 'longitude'));
    setIfHasValue(geo, 'timezone', getStringValue(cf, 'timezone'));
    setIfHasValue(
        geo,
        'isEUCountry',
        getBooleanValue(cf, 'isEUCountry') ?? getStringValue(cf, 'isEUCountry'),
    );
    setIfHasValue(profile, 'geo', geo);

    const network: UnknownRecord = {};
    setIfHasValue(
        network,
        'asn',
        getNumberValue(cf, 'asn') ?? getStringValue(cf, 'asn'),
    );
    setIfHasValue(
        network,
        'asOrganization',
        getStringValue(cf, 'asOrganization'),
    );
    setIfHasValue(network, 'colo', getStringValue(cf, 'colo'));
    setIfHasValue(network, 'httpProtocol', getStringValue(cf, 'httpProtocol'));
    setIfHasValue(network, 'clientTcpRtt', getNumberValue(cf, 'clientTcpRtt'));
    setIfHasValue(
        network,
        'clientQuicRtt',
        getNumberValue(cf, 'clientQuicRtt'),
    );
    setIfHasValue(
        network,
        'requestPriority',
        getStringValue(cf, 'requestPriority'),
    );
    setIfHasValue(
        network,
        'edgeRequestKeepAliveStatus',
        getNumberValue(cf, 'edgeRequestKeepAliveStatus'),
    );
    setIfHasValue(profile, 'network', network);

    const bot: UnknownRecord = {};
    setIfHasValue(
        bot,
        'verifiedBotCategory',
        getStringValue(cf, 'verifiedBotCategory'),
    );
    setIfHasValue(bot, 'botManagement', botManagement);
    setIfHasValue(profile, 'bot', bot);

    const clientHints: UnknownRecord = {};
    setIfHasValue(clientHints, 'secChUa', request.headers.get('sec-ch-ua'));
    setIfHasValue(
        clientHints,
        'secChUaMobile',
        request.headers.get('sec-ch-ua-mobile'),
    );
    setIfHasValue(
        clientHints,
        'secChUaPlatform',
        request.headers.get('sec-ch-ua-platform'),
    );
    setIfHasValue(
        clientHints,
        'secChUaPlatformVersion',
        request.headers.get('sec-ch-ua-platform-version'),
    );
    setIfHasValue(
        clientHints,
        'secChUaArch',
        request.headers.get('sec-ch-ua-arch'),
    );
    setIfHasValue(
        clientHints,
        'secChUaModel',
        request.headers.get('sec-ch-ua-model'),
    );
    setIfHasValue(
        clientHints,
        'secChUaFullVersion',
        request.headers.get('sec-ch-ua-full-version'),
    );
    setIfHasValue(
        clientHints,
        'secChUaFullVersionList',
        request.headers.get('sec-ch-ua-full-version-list'),
    );

    const networkHints: UnknownRecord = {};
    setIfHasValue(networkHints, 'downlink', request.headers.get('downlink'));
    setIfHasValue(networkHints, 'ect', request.headers.get('ect'));
    setIfHasValue(networkHints, 'rtt', request.headers.get('rtt'));
    setIfHasValue(networkHints, 'saveData', request.headers.get('save-data'));

    const headers: UnknownRecord = {};
    setIfHasValue(headers, 'cfIpCountry', request.headers.get('cf-ipcountry'));
    setIfHasValue(
        headers,
        'cfConnectingIp',
        request.headers.get('cf-connecting-ip'),
    );
    setIfHasValue(headers, 'cfRay', request.headers.get('cf-ray'));
    setIfHasValue(headers, 'cfVisitor', parseJsonHeader(request, 'cf-visitor'));
    setIfHasValue(headers, 'userAgent', request.headers.get('user-agent'));
    setIfHasValue(
        headers,
        'acceptLanguage',
        request.headers.get('accept-language'),
    );
    setIfHasValue(headers, 'referer', request.headers.get('referer'));
    setIfHasValue(headers, 'host', request.headers.get('host'));
    setIfHasValue(headers, 'clientHints', clientHints);
    setIfHasValue(headers, 'networkHints', networkHints);
    setIfHasValue(profile, 'headers', headers);

    return profile;
};

const POINT_TOKEN_PATTERN = /^[0-9a-zA-Z]{7}$/;
const INTEL_IMPORT_PREFIXES = ['OEA-0-', 'MAE-0-'] as const;
const escapeRegex = (value: string) =>
    value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const INTEL_IMPORT_PREFIX_PATTERN =
    INTEL_IMPORT_PREFIXES.map(escapeRegex).join('|');
const INTEL_IMPORT_PATH_PATTERN = new RegExp(
    `^/i/((?:${INTEL_IMPORT_PREFIX_PATTERN})[A-Za-z0-9_-]+)(?:/_debug)?/?$`,
);
const INTEL_IMPORT_DEBUG_PATH_PATTERN = new RegExp(
    `^/i/(?:${INTEL_IMPORT_PREFIX_PATTERN})[A-Za-z0-9_-]+/_debug/?$`,
);

const getIntelImportPrefix = (
    token: string,
): (typeof INTEL_IMPORT_PREFIXES)[number] | null =>
    INTEL_IMPORT_PREFIXES.find((prefix) => token.startsWith(prefix)) ?? null;

const getPointPreviewToken = (requestUrl: URL): string | null => {
    const queryToken = requestUrl.searchParams.get('x')?.trim();
    if (queryToken && POINT_TOKEN_PATTERN.test(queryToken)) return queryToken;
    const pathToken = requestUrl.pathname.replace(/^\/+|\/+$/g, '');
    if (pathToken && POINT_TOKEN_PATTERN.test(pathToken)) return pathToken;
    return null;
};

const getIntelImportToken = (requestUrl: URL): string | null => {
    const pathMatch = requestUrl.pathname.match(INTEL_IMPORT_PATH_PATTERN);
    if (pathMatch) return pathMatch[1];

    if (requestUrl.pathname !== '/i' && requestUrl.pathname !== '/i/') {
        return null;
    }

    const queryToken = requestUrl.searchParams.get('import')?.trim();
    return queryToken && getIntelImportPrefix(queryToken) ? queryToken : null;
};

const isIntelImportDebugRequest = (requestUrl: URL): boolean =>
    INTEL_IMPORT_DEBUG_PATH_PATTERN.test(requestUrl.pathname);

const decodeIntelImportDebugPayload = async (
    token: string,
): Promise<unknown> => {
    const prefix = getIntelImportPrefix(token);
    if (!prefix) {
        throw new Error('The import token has an invalid prefix.');
    }

    const encoded = token.slice(prefix.length);
    if (
        !encoded ||
        encoded.includes('=') ||
        !/^[A-Za-z0-9_-]+$/.test(encoded)
    ) {
        throw new Error('The import token is not valid base64url.');
    }

    const base64 = encoded.replace(/-/g, '+').replace(/_/g, '/');
    const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
    const compressed = Uint8Array.from(atob(padded), (character) =>
        character.charCodeAt(0),
    );
    const compressedStream = new ReadableStream<Uint8Array>({
        start(controller) {
            controller.enqueue(compressed);
            controller.close();
        },
    });
    const stream = compressedStream.pipeThrough(
        new DecompressionStream('gzip'),
    );
    const json = await new Response(stream).text();
    return JSON.parse(json) as unknown;
};

const jsonResponse = (body: unknown, status = 200): Response =>
    new Response(JSON.stringify(body, null, 2), {
        status,
        headers: {
            'content-type': 'application/json; charset=utf-8',
            'cache-control': 'no-store',
        },
    });

const resolvePreviewLocale = (
    targetKind: 'cn' | 'org',
): SeoPointPreviewLocale => (targetKind === 'cn' ? 'zh' : 'en');

const resolveRegionPreviewForTarget = (
    redirectUrl: string,
    targetOrigin: string,
): ResolvedSeoPointPreview | null => {
    const card = resolveShareCard(new URL(redirectUrl), SEO_REGION_CATALOGS);
    if (!card) return null;
    return {
        title: card.title,
        description: card.description,
        url: redirectUrl,
        image: resolveTargetChannel(targetOrigin) === 'prod' ? buildSeoOgImageUrl(targetOrigin, card.imageFile) : '',
    };
};

const resolvePointPreviewForTarget = async (
    requestUrl: URL,
    targetOrigin: string,
    queryDomain: 'ugc' | 'uploads',
): Promise<ResolvedSeoPointPreview | null> => {
    const token = getPointPreviewToken(requestUrl);
    if (!token) return null;
    const targetKind = resolveTargetKind(targetOrigin);
    const locale = resolvePreviewLocale(targetKind);
    const preview = await getSeoPointPreview(locale, token);
    if (!preview) return null;
    const canonical = new URL(`/${token}/`, targetOrigin);
    const description = resolveTargetChannel(targetOrigin) === 'prod'
        ? await publicContentDescription(requestUrl.searchParams, canonical, token, targetKind, queryDomain)
        : undefined;
    return {
        ...preview,
        description: description ?? preview.description,
        url: canonical.href,
        image: buildSeoOgImageUrl(targetOrigin, `${encodeURIComponent(token)}.jpg`),
    };
};

const detectCountrySource = (request: Request): CountrySource => {
    const byHeader = request.headers.get('cf-ipcountry')?.toUpperCase();
    const cfCountry = (request as Request & { cf?: { country?: string } }).cf
        ?.country;
    const byCfCountry =
        typeof cfCountry === 'string' ? cfCountry.toUpperCase() : undefined;

    return { byHeader, byCfCountry };
};

const regionPages = new Set(SEO_REGION_CATALOGS.en.flatMap(({ code, subregions }) =>
    [code, ...subregions.map(sub => `${code}/${sub.id}`)]));

const buildRedirectUrl = (requestUrl: URL, targetOrigin: string, key: string): string => {
    // /r/ pages are planar. The other views take the same codes on their entry URLs.
    if (key === 'satellite' || key === 'layer') {
        const code = readRegionRouteCode(requestUrl.pathname);
        if (code && /^[A-Z]{2}(?:\/[A-Z]{2})?$/.test(code)) {
            const [region, area] = code.split('/');
            const target = new URL(`/${key}/`, targetOrigin);
            target.search = requestUrl.search;
            if (!target.searchParams.get('r')?.trim()) {
                target.searchParams.set('r', region);
                if (area && !target.searchParams.get('s')?.trim()) target.searchParams.set('s', area);
            }
            return target.href;
        }
    }
    if (key === 'satellite' && ['/', '/satellite'].includes(requestUrl.pathname)) {
        return `${targetOrigin}/satellite/${requestUrl.search}`;
    }
    if (key === 'layer' || key === 'intel') {
        const targetUrl = new URL(targetOrigin);
        const path = requestUrl.pathname;
        const base = `/${key}`;
        targetUrl.pathname = path === base ? `${base}/` :
            path.startsWith(`${base}/`) ? path : `${base}${path}`;
        targetUrl.search = requestUrl.search;
        return targetUrl.toString();
    }
    const intelImportToken = getIntelImportToken(requestUrl);
    if (intelImportToken) {
        const targetUrl = new URL('/intel/', targetOrigin);
        targetUrl.searchParams.set('import', intelImportToken);
        return targetUrl.toString();
    }

    // Preserve the complete query string, including deep-link content
    // parameters such as imageId and commentId, without decoding/re-encoding
    // values through an intermediate object.
    const targetUrl = new URL(targetOrigin);
    targetUrl.pathname = requestUrl.pathname;
    targetUrl.search = requestUrl.search;
    if (key !== '@' && key !== 'beta') return targetUrl.href;

    // Skip the destination's directory redirect without changing arbitrary deep links.
    const path = targetUrl.pathname;
    if (/^\/(intel|layer|satellite|me)$/.test(path)) {
        targetUrl.pathname += '/';
    } else if (path === '/' || path === '/index.html') {
        targetUrl.pathname = '/';
        const region = /^\?r=([A-Z]{2})$/.exec(targetUrl.search)?.[1];
        if (key === '@' && region && regionPages.has(region)) {
            return new URL(regionPagePath(region), targetOrigin).href;
        }
    } else if (path.startsWith('/r/')) {
        const code = readRegionRouteCode(path);
        if (code && regionPages.has(code)) targetUrl.pathname = regionPagePath(code);
    } else if (resolveTargetKind(targetOrigin) === 'org') {
        const token = path.slice(1).replace(/\/index\.html$/, '');
        if (POINT_TOKEN_PATTERN.test(token)) targetUrl.pathname = `/${token}/`;
    }
    return targetUrl.toString();
};

export const handleForwardRequest = async (
    request: Request,
    queryDomain: 'ugc' | 'uploads',
): Promise<Response> => {
    const requestUrl = new URL(request.url);
    const userAgent = request.headers.get('user-agent') ?? '';
    const isDebugRequest =
        requestUrl.pathname === '/_debug' ||
        requestUrl.searchParams.get('__debug') === '1';
    const forcePreview = requestUrl.searchParams.get('__preview') === '1';
    const hostDecision = resolveHostDecision(requestUrl.hostname);
    const country = detectCountrySource(request);
    const mode = hostDecision.rule?.mode ?? 'geo';
    const target = resolveTargetOrigin(country, mode, hostDecision);
    const redirectUrl = buildRedirectUrl(requestUrl, target.origin, hostDecision.key);
    const domainPreview = resolveDomainPreview(requestUrl, hostDecision.key, target.origin);
    const isSocialPreview = hostDecision.key !== 'blog' &&
        (forcePreview || isSocialPreviewBot(userAgent, domainPreview !== null));

    if (isDebugRequest) {
        const debugProfile = collectDebugProfile(request);
        return new Response(
            JSON.stringify(
                {
                    ok: true,
                    worker: 'oem-relink',
                    version: WORKER_VERSION,
                    host: requestUrl.host,
                    path: requestUrl.pathname,
                    search: requestUrl.search,
                    hostDecision,
                    decision: target,
                    isSocialPreview,
                    isIntelImport: Boolean(getIntelImportToken(requestUrl)),
                    isIntelImportDebug: isIntelImportDebugRequest(requestUrl),
                    redirectUrl,
                    country,
                    profile: debugProfile,
                },
                null,
                2,
            ),
            {
                status: 200,
                headers: {
                    'content-type': 'application/json; charset=utf-8',
                    'cache-control': 'no-store',
                },
            },
        );
    }

    if (!hostDecision.allowed) {
        return new Response('Not Found', {
            status: 404,
            headers: {
                'cache-control': 'no-store',
                'x-oem-relink-version': WORKER_VERSION,
                'x-oem-relink-host': hostDecision.hostname,
                'x-oem-relink-host-reason': hostDecision.reason,
            },
        });
    }

    const hostReason = `host=${hostDecision.key}; ${target.reason}`;

    if (isIntelImportDebugRequest(requestUrl)) {
        const intelImportToken = getIntelImportToken(requestUrl);
        try {
            const payload = await decodeIntelImportDebugPayload(
                intelImportToken ?? '',
            );
            return jsonResponse({
                ok: true,
                worker: 'oem-relink',
                version: WORKER_VERSION,
                payload,
            });
        } catch (error) {
            return jsonResponse(
                {
                    ok: false,
                    worker: 'oem-relink',
                    version: WORKER_VERSION,
                    error:
                        error instanceof Error
                            ? error.message
                            : 'The import payload could not be decoded.',
                },
                400,
            );
        }
    }

    if (isSocialPreview) {
        const pointPreview = await resolvePointPreviewForTarget(
            requestUrl,
            target.origin,
            queryDomain,
        );
        const regionPreview = pointPreview
            ? null
            : resolveRegionPreviewForTarget(redirectUrl, target.origin);
        if (regionPreview && domainPreview) regionPreview.url = domainPreview.url;
        const preview = pointPreview ?? regionPreview ?? domainPreview ?? {
            title: MAP_TITLE,
            description: MAP_DESCRIPTION,
            url: redirectUrl,
            image: resolveTargetChannel(target.origin) === 'prod' ? buildPreviewImageUrl(target.origin) : '',
        };
        return socialPreviewResponse(request, redirectUrl, preview, {
            'x-oem-relink-version': WORKER_VERSION,
            'x-oem-relink-reason': hostReason,
            'x-oem-relink-target': target.origin,
            'x-oem-relink-host-key': hostDecision.key,
            'x-oem-relink-mode': mode,
            'x-oem-relink-point-preview': pointPreview ? '1' : '0',
            'x-oem-relink-region-preview': regionPreview ? '1' : '0',
        }, domainPreview !== null && !pointPreview && !regionPreview);
    }

    return new Response(null, {
        status: 302,
        headers: {
            location: redirectUrl,
            'cache-control': 'no-store',
            'x-oem-relink-version': WORKER_VERSION,
            'x-oem-relink-reason': hostReason,
            'x-oem-relink-target': target.origin,
            'x-oem-relink-host-key': hostDecision.key,
            'x-oem-relink-mode': mode,
            'x-oem-relink-country-header': country.byHeader ?? '',
            'x-oem-relink-country-cf': country.byCfCountry ?? '',
        },
    });
};
