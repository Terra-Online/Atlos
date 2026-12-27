import { afterEach, describe, expect, it, vi } from 'vitest';
import worker from './index';
import { onRequest } from '../../functions/_middleware';

describe('iOS domain association', () => {
    const path = '/.well-known/apple-app-site-association';
    const short = 'https://oem.re' + path;
    const pages = (host: string, next: () => Promise<Response>) => onRequest({
        request: new Request('https://' + host + path), next,
    } as Parameters<typeof onRequest>[0]);

    it.each(['GET', 'HEAD'])('serves %s before geo forwarding without passing request data to storage', async method => {
        const fetch = vi.fn<(req: Request) => Promise<Response>>().mockResolvedValue(new Response('{}'));
        const response = await worker.fetch(new Request(short + '?r=WL', {
            method, headers: { cookie: 'session=private', 'cf-ipcountry': 'CN' },
        }), { ASSETS: { fetch } });
        const [request] = fetch.mock.calls[0];
        expect(request.url).toBe('https://oem.re/app-links/oem.re' + path);
        expect(request.method).toBe(method);
        expect(request.headers.has('cookie')).toBe(false);
        expect(response.status).toBe(200);
        expect(response.headers.get('content-type')).toBe('application/json');
        expect(await response.text()).toBe(method === 'GET' ? '{}' : '');
    });

    it('preserves forwarding without an export and ignores unrelated hosts and paths', async () => {
        const fetch = vi.fn<() => Promise<Response>>().mockResolvedValue(new Response(null, { status: 404 }));
        for (const url of [short, 'https://beta.oem.re' + path, short + '/']) {
            const response = await worker.fetch(new Request(url), { ASSETS: { fetch } });
            expect(response.status).toBe(302);
        }
        expect(fetch).toHaveBeenCalledTimes(1);
    });

    it('limits Pages to the main host and never returns the SPA as JSON', async () => {
        const next = vi.fn<() => Promise<Response>>().mockResolvedValue(new Response('{}'));
        expect((await pages('satellite.opendfieldmap.org', next)).status).toBe(404);
        expect(next).not.toHaveBeenCalled();
        const response = await pages('opendfieldmap.org', next);
        expect(response.status).toBe(200);
        expect(response.headers.get('content-type')).toBe('application/json');
        expect(await response.text()).toBe('{}');
        const html = () => Promise.resolve(new Response('<html>', { headers: { 'content-type': 'text/html' } }));
        expect((await pages('opendfieldmap.org', html)).status).toBe(404);
    });
});

describe('shared public content', () => {
    const id = 'sQ9bAkd356_Ts4vLX-';
    const markerId = '42200071036';
    const point = 'https://oem.re/000bpfF';
    const headers = { 'user-agent': 'Twitterbot/1.0', 'cf-ipcountry': 'CN' };
    const comment = { type: 'comment', id, markerId, content: '**沿河走** <桥> ||隐藏||' };
    const url = `${point}?commentId=${id}`;
    afterEach(() => vi.unstubAllGlobals());

    it('excerpts only the selected public reply for bots and keeps the point cover', async () => {
        const detail = vi.fn<(url: URL, options: RequestInit) => Promise<Response>>().mockResolvedValue(Response.json({
            item: { targetId: id, path: [{ content: '上级评论' }, comment] },
        }));
        vi.stubGlobal('fetch', detail);
        expect((await worker.fetch(new Request(url))).status).toBe(302);
        await worker.fetch(new Request(point, { headers }));
        expect(detail).not.toHaveBeenCalled();
        const response = await worker.fetch(new Request(url, { headers: { ...headers, cookie: 'viewer=1' } }));
        const html = await response.text();
        expect(detail).toHaveBeenCalledTimes(1);
        expect(detail.mock.calls[0][0].href).toBe(`https://api.opendfieldmap.cn/uploads/v1/comments/${id}?markerId=${markerId}`);
        expect(detail.mock.calls[0][1]).toMatchObject({ credentials: 'omit', redirect: 'error' });
        expect(detail.mock.calls[0][1].headers).toBeUndefined();
        expect(response.headers.get('cache-control')).toBe('no-store');
        expect(html).toContain('property="og:description" content="评论「沿河走 &lt;桥&gt;」"');
        expect(html).toContain(`property="og:url" content="https://opendfieldmap.cn/000bpfF/?commentId=${id}"`);
        expect(html).toContain('/seo/og/oss/000bpfF.jpg');
        expect(html).not.toMatch(/上级评论|隐藏/);
    });

    it('prefers the image caption and bounds the excerpt by code points', async () => {
        const detail = vi.fn<(url: URL) => Promise<Response>>().mockResolvedValue(Response.json({
            item: { id, markerId, content: '🍀'.repeat(85), status: 'active' },
        }));
        vi.stubGlobal('fetch', detail);
        const response = await worker.fetch(new Request(`${url}&imageId=${id}`, {
            headers: { ...headers, 'cf-ipcountry': 'US' },
        }));
        expect(detail.mock.calls[0][0].href).toBe(`https://api.opendfieldmap.org/uploads/v1/images/${id}?markerId=${markerId}&scope=prod`);
        expect(await response.text()).toContain(`Image caption “${'🍀'.repeat(80)}…”`);
        detail.mockResolvedValueOnce(Response.json({ item: {
            id, markerId, content: null, url: 'https://example.com/user-photo',
        } }));
        const image = await worker.fetch(new Request(`${point}?imageId=${id}`, { headers }));
        const html = await image.text();
        expect(html).toContain('查看玩家分享的点位图片。');
        expect(html).not.toContain('user-photo');
    });

    it('keeps the original point description for hidden, unrelated or unavailable content', async () => {
        const detail = vi.fn();
        vi.stubGlobal('fetch', detail);
        const description = async (link: string) => {
            const response = await worker.fetch(new Request(link, { headers }));
            return (await response.text()).match(/property="og:description" content="([^"]+)"/)?.[1];
        };
        const fallback = await description(point);
        expect(fallback).toContain('芽针');
        for (const change of [{ type: 'placeholder' }, { id: 'other' }, { markerId: '1' },
            { status: 'pending_audit' }, { content: '||隐藏' }]) {
            detail.mockResolvedValueOnce(Response.json({ item: { targetId: id, path: [{ ...comment, ...change }] } }));
            expect(await description(url)).toBe(fallback);
        }
        detail.mockRejectedValueOnce(new Error('timeout'));
        expect(await description(url)).toBe(fallback);
    });
});

const stableManifest = {
    schemaVersion: 1,
    channel: 'stable',
    version: '1.2.3',
    tag: 'v1.2.3',
    filename: 'OEA-windows-x86_64-v1.2.3.zip',
    key: 'releases/oea/v1.2.3/OEA-windows-x86_64-v1.2.3.zip',
    url: 'https://package.oem.re/releases/oea/v1.2.3/OEA-windows-x86_64-v1.2.3.zip',
    size: 1234,
    sha256: 'a'.repeat(64),
    publishedAt: '2026-08-30T10:00:00.000Z',
};

const qqBrowser = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 ' +
    '(KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36 QQ/9.0';

describe('oem-relink worker routes', () => {
    it.each([
        ['satellite', 'CN', 'https://satellite.opendfieldmap.cn'],
        ['satellite', 'US', 'https://satellite.opendfieldmap.org'],
        ['layer', 'CN', 'https://opendfieldmap.cn'],
        ['layer', 'US', 'https://opendfieldmap.org'],
    ])('opens region paths and renders matching %s cards in %s', async (view, country, origin) => {
        for (const [path, file] of [['/r/WL', 'region-WL'], ['/r/WL/OD', 'sub-OD'], ['/r/WL/OD/', 'sub-OD']]) {
            const url = `https://${view}.oem.re${path}?theme=night`;
            const headers = { 'cf-ipcountry': country };
            const response = await worker.fetch(new Request(url, { headers }));
            expect(response.status).toBe(302);
            const target = new URL(response.headers.get('location')!);
            expect(target.origin + target.pathname).toBe(`${origin}/${view}/`);
            expect(target.searchParams.get('r')).toBe('WL');
            expect(target.searchParams.get('s')).toBe(file === 'sub-OD' ? 'OD' : null);
            expect(target.searchParams.get('theme')).toBe('night');
            const card = await worker.fetch(new Request(url, { headers: { ...headers, 'user-agent': 'Twitterbot' } }));
            expect(await card.text()).toContain(`/${view}-${file}.jpg`);
        }
    });

    it.each([
        ['oem.re', 'Open Endfield Map', 'https://opendfieldmap.org/og_preview.jpg', 'https://opendfieldmap.org/'],
        ['beta.oem.re', 'Open Endfield Map', 'https://opendfieldmap.org/og_preview.jpg', 'https://beta.opendfieldmap.org/'],
        ['layer.oem.re', 'Layers · Open Endfield Map', 'layer-en', 'https://opendfieldmap.org/layer/'],
        ['satellite.oem.re', 'Satellite · Open Endfield Map', 'satellite-en', 'https://satellite.opendfieldmap.org/satellite/'],
        ['intel.oem.re', 'Intel Archive · Open Endfield Map', 'intel-en', 'https://opendfieldmap.org/intel/'],
    ])('serves %s a domain card while browsers get the destination redirect', async (host, title, image, destination) => {
        const url = `https://${host}/`;
        const preview = await worker.fetch(new Request(url, {
            headers: { 'user-agent': 'Twitterbot/1.0' },
        }));
        expect(preview.status).toBe(200);
        expect(preview.headers.get('x-oem-relink-social-preview')).toBe('1');
        const html = await preview.text();
        expect(html).toContain(`property="og:title" content="${title}"`);
        expect(html).toContain(`property="og:url" content="${url}"`);
        const cover = image.startsWith('https:') ? image : `https://oem.re/og/domain-v1/${image}.jpg`;
        expect(html).toContain(`property="og:image" content="${cover}"`);
        expect(html).toContain(`http-equiv="refresh" content="0;url=${destination}"`);

        const redirect = await worker.fetch(new Request(url));
        expect(redirect.status).toBe(302);
        expect(redirect.headers.get('location')).toBe(destination);
    });

    it('keeps entry cards across geography and query parameters while preserving point cards', async () => {
        const headers = { 'user-agent': 'Discordbot/2.0', 'cf-ipcountry': 'CN' };
        const root = await worker.fetch(new Request('https://layer.oem.re/', { headers }));
        const rootHtml = await root.text();
        expect(rootHtml).toContain('property="og:url" content="https://layer.oem.re/"');
        expect(rootHtml).toContain('http-equiv="refresh" content="0;url=https://opendfieldmap.cn/layer/"');

        const query = await worker.fetch(new Request('https://layer.oem.re/?r=WL', { headers }));
        const queryHtml = await query.text();
        expect(queryHtml).toContain('property="og:url" content="https://layer.oem.re/?r=WL"');
        expect(queryHtml).toContain('/seo/og/oss/layer-region-WL.jpg');
        expect(queryHtml).toContain('武陵分层地图');
        for (const [path, image] of [
            ['satellite.oem.re/?r=WL&s=OD&theme=dark', 'satellite-sub-OD'],
            ['oem.re/layer/?s=HB', 'layer-sub-HB'],
            ['oem.re/r/WL/OD/', 'sub-OD'],
            ['oem.re/r/VL/', 'region-VL'],
            ['satellite.oem.re/?r=ES', 'satellite-region-ES'],
            ['layer.oem.re/?x=0000Vuq&r=WL', '0000Vuq'],
        ]) {
            const preview = await worker.fetch(new Request(`https://${path}`, { headers }));
            expect(await preview.text()).toContain(`/seo/og/oss/${image}.jpg`);
        }
        for (const url of ['https://oem.re/satellite/?theme=dark', 'https://satellite.oem.re/?theme=dark']) {
            const card = await worker.fetch(new Request(url, { headers }));
            expect(await card.text()).toContain('/og/domain-v1/satellite-en.jpg');
        }

        const point = await worker.fetch(new Request('https://oem.re/0000Vuq', { headers }));
        expect(point.headers.get('x-oem-relink-point-preview')).toBe('1');
        expect(await point.text()).toContain('/seo/og/oss/0000Vuq.jpg');
    });

    it('serves an OEA domain card while keeping the validated download target', async () => {
        const get = vi.fn().mockResolvedValue({
            text: () => Promise.resolve(JSON.stringify(stableManifest)),
        });
        const env = { OEA_PACKAGES: { get } };
        const url = 'https://oea.oem.re/';
        const headers = { 'user-agent': 'Discordbot/2.0' };
        const preview = await worker.fetch(new Request(url, { headers }), env);
        expect(preview.status).toBe(200);
        const html = await preview.text();
        expect(html).toContain('property="og:title" content="Open Endfield Assistant"');
        expect(html).toContain('property="og:image" content="https://oem.re/og/domain-v1/oea.jpg"');
        expect(html).toContain(`http-equiv="refresh" content="0;url=${stableManifest.url}"`);

        for (const request of [
            new Request(url),
            new Request(url, { headers: { 'user-agent': qqBrowser } }),
            new Request(`${url}latest`, { headers }),
        ]) {
            const response = await worker.fetch(request, env);
            expect(response.status).toBe(302);
            expect(response.headers.get('location')).toBe(stableManifest.url);
        }
    });

    it('redirects the QQ browser while keeping Qzone previews on the map domain', async () => {
        const url = 'https://oem.re/';
        const browser = await worker.fetch(new Request(url, { headers: { 'user-agent': qqBrowser } }));
        expect(browser.status).toBe(302);
        expect(browser.headers.get('location')).toBe('https://opendfieldmap.org/');

        const crawler = await worker.fetch(new Request(url, { headers: { 'user-agent': 'Qzone/1.0', 'cf-ipcountry': 'CN' } }));
        expect(crawler.headers.get('x-oem-relink-social-preview')).toBe('1');
        expect(await crawler.text()).toContain('property="og:image" content="https://opendfieldmap.cn/og_preview.jpg"');
    });

    it('leaves blog links to the blog even for crawlers', async () => {
        for (const path of ['/', '/posts/?r=WL']) {
            const response = await worker.fetch(new Request(`https://blog.oem.re${path}`, {
                headers: { 'user-agent': 'Twitterbot/1.0' },
            }));
            expect(response.status).toBe(302);
            expect(response.headers.get('location')).toBe(`https://blog.opendfieldmap.org${path}`);
            expect(await response.text()).toBe('');
        }
    });

    it('serves card images only at the root host and preserves other host routes', async () => {
        const path = '/og/domain-v1/oea.jpg';
        const fetchAsset = vi.fn().mockResolvedValue(new Response(null, {
            headers: { 'content-type': 'image/jpeg' },
        }));
        const env = { ASSETS: { fetch: fetchAsset } };
        for (const method of ['GET', 'HEAD']) {
            const request = new Request(`https://oem.re${path}`, { method });
            const response = await worker.fetch(request, env);
            expect(response.headers.get('content-type')).toBe('image/jpeg');
            expect(fetchAsset).toHaveBeenLastCalledWith(request);
        }

        const oea = `https://oea.oem.re${path}`;
        expect((await worker.fetch(new Request(oea), env)).status).toBe(404);
        expect((await worker.fetch(new Request(oea, { method: 'POST' }), env)).status).toBe(405);
        const beta = await worker.fetch(new Request(`https://beta.oem.re${path}`), env);
        expect(beta.headers.get('location')).toBe(`https://beta.opendfieldmap.org${path}`);
        expect(fetchAsset).toHaveBeenCalledTimes(2);
    });

    it('keeps missing card images out of the redirect and preview handlers', async () => {
        const url = 'https://oem.re/og/domain-v1/oea.jpg';
        for (const method of ['GET', 'HEAD']) {
            const request = new Request(url, { method, headers: { 'user-agent': 'Discordbot/2.0' } });
            const unavailable = await worker.fetch(request);
            expect(unavailable.status).toBe(503);
            expect(unavailable.headers.has('location')).toBe(false);
            const missing = await worker.fetch(request, {
                ASSETS: { fetch: () => Promise.resolve(new Response(null, { status: 404 })) },
            });
            expect(missing.status).toBe(404);
        }
    });

    it('redirects the translation subdomain to Crowdin', async () => {
        const response = await worker.fetch(
            new Request('https://translate.oem.re/'),
        );

        expect(response.status).toBe(302);
        expect(response.headers.get('location')).toBe(
            'https://crowdin.com/project/oem',
        );
    });

    it('redirects the latest OEA package to the validated manifest URL', async () => {
        const get = vi.fn().mockResolvedValue({
            text: () => Promise.resolve(JSON.stringify(stableManifest)),
        });

        const response = await worker.fetch(
            new Request('https://oea.oem.re/latest'),
            { OEA_PACKAGES: { get } },
        );

        expect(response.status).toBe(302);
        expect(response.headers.get('location')).toBe(stableManifest.url);
        expect(get).toHaveBeenCalledWith('channels/oea/stable.json');
    });

    it('forwards an allowed short-domain request to the geo target', async () => {
        const response = await worker.fetch(
            new Request('https://oem.re/map?x=1'),
        );

        expect(response.status).toBe(302);
        expect(response.headers.get('location')).toBe(
            'https://opendfieldmap.org/map?x=1',
        );
    });

    it('serves Twitterbot a social preview instead of a redirect', async () => {
        const response = await worker.fetch(new Request('https://oem.re/?r=WL', {
            headers: { 'user-agent': 'Twitterbot/1.0' },
        }));
        expect(response.status).toBe(200);
        expect(response.headers.get('x-oem-relink-social-preview')).toBe('1');
        expect(response.headers.get('x-oem-relink-region-preview')).toBe('1');
        const html = await response.text();
        expect(html).toContain('property="og:title" content="Wuling Map - Open Endfield Map"');
        expect(html).toContain('name="twitter:card" content="summary_large_image"');
        expect(html).toContain('https://cdn.opendfieldmap.org/_dev/endfield/atlos/seo/og/r2/region-WL.jpg');
    });

    it('serves Discord the subregion card and still redirects browsers', async () => {
        const headers = { 'user-agent': 'Discordbot/2.0' };
        const preview = await worker.fetch(new Request('https://oem.re/?r=WL&s=OD', { headers }));
        expect(preview.status).toBe(200);
        expect(preview.headers.get('x-oem-relink-region-preview')).toBe('1');
        const html = await preview.text();
        expect(html).toContain('Old Dam - Wuling - Open Endfield Map');
        expect(html).toContain('/seo/og/r2/sub-OD.jpg');

        const browser = await worker.fetch(new Request('https://oem.re/?r=WL&s=OD'));
        expect(browser.status).toBe(302);
        expect(browser.headers.get('location')).toBe('https://opendfieldmap.org/?r=WL&s=OD');
    });

    it('uses the Chinese region catalog for CN preview bots', async () => {
        const response = await worker.fetch(new Request('https://oem.re/?r=WL', {
            headers: { 'user-agent': 'TelegramBot (like TwitterBot)', 'cf-ipcountry': 'CN' },
        }));
        expect(response.headers.get('x-oem-relink-region-preview')).toBe('1');
        const html = await response.text();
        expect(html).toContain('武陵地图｜终末地地图集');
        expect(html).toContain('https://cdn.opendfieldmap.cn/_dev/endfield/atlos/seo/og/oss/region-WL.jpg');
    });

    it('serves the generic beta preview without a cover image', async () => {
        const headers = { 'user-agent': 'Twitterbot/1.0' };
        const response = await worker.fetch(new Request('https://beta.oem.re/?r=WL', { headers }));
        expect(response.status).toBe(200);
        const html = await response.text();
        expect(html).toContain('name="twitter:card" content="summary"');
        expect(html).not.toMatch(/og:image|twitter:image/);

        const point = await worker.fetch(new Request('https://beta.oem.re/0000Vuq', { headers }));
        expect(point.headers.get('x-oem-relink-point-preview')).toBe('1');
        expect(await point.text()).toContain('/seo/og/r2/0000Vuq.jpg');
    });

    it('preserves image and comment deep-link parameters', async () => {
        const response = await worker.fetch(
            new Request('https://oem.re/0oGIf3b?imageId=image%2F1&commentId=comment%2B2'),
        );

        expect(response.status).toBe(302);
        expect(response.headers.get('location')).toBe(
            'https://opendfieldmap.org/0oGIf3b?imageId=image%2F1&commentId=comment%2B2',
        );
    });

    it.each([
        ['CN', 'https://satellite.opendfieldmap.cn'],
        ['US', 'https://satellite.opendfieldmap.org'],
    ])('preserves satellite subdomains and SPA paths for %s visitors', async (country, origin) => {
        for (const path of ['/', '/satellite', '/?theme=dark', '/satellite/0oGIf3b?r=DJ&imageId=image%2F1']) {
            const response = await worker.fetch(new Request(`https://satellite.oem.re${path}`, {
                headers: { 'cf-ipcountry': country },
            }));
            expect(response.status).toBe(302);
            const destination = path.startsWith('/satellite/') ? path : '/satellite/' + new URL(path, origin).search;
            expect(response.headers.get('location')).toBe(`${origin}${destination}`);
        }
        const rootResponse = await worker.fetch(new Request(`https://oem.re/satellite?r=VL`, {
            headers: { 'cf-ipcountry': country },
        }));
        expect(rootResponse.headers.get('location')).toBe(`${origin.replace('satellite.', '')}/satellite?r=VL`);
    });

    it.each([
        ['CN', 'https://opendfieldmap.cn'],
        ['US', 'https://opendfieldmap.org'],
    ])('routes Layers visitors from %s to the regional app', async (country, origin) => {
        for (const path of ['/', '/layer', '/layer/']) {
            const response = await worker.fetch(
                new Request(`https://layer.oem.re${path}?r=WL&imageId=image%2F1`, {
                    headers: { 'cf-ipcountry': country },
                }),
            );
            expect(response.status).toBe(302);
            expect(response.headers.get('location')).toBe(`${origin}/layer/?r=WL&imageId=image%2F1`);
            expect(response.headers.get('cache-control')).toBe('no-store');
        }
    });

    it.each([
        ['CN', 'https://opendfieldmap.cn'],
        ['US', 'https://opendfieldmap.org'],
    ])('preserves user-center routes for %s visitors', async (country, origin) => {
        for (const path of [
            '/me',
            '/me/',
            '/me/content',
            '/me/profile?lang=zh-HK&returnTo=%2Fme%2Fcontent',
        ]) {
            const response = await worker.fetch(
                new Request(`https://oem.re${path}`, {
                    headers: { 'cf-ipcountry': country },
                }),
            );

            expect(response.status).toBe(302);
            expect(response.headers.get('location')).toBe(`${origin}${path}`);
            expect(response.headers.get('cache-control')).toBe('no-store');
        }
    });

    it('rejects hosts outside the short-domain whitelist', async () => {
        const response = await worker.fetch(
            new Request('https://example.com/map'),
        );

        expect(response.status).toBe(404);
    });
});
