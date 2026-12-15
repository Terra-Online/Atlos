import { describe, expect, it, vi } from 'vitest';
import worker from './index';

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
        ['oem.re', 'Open Endfield Map', 'map', 'https://opendfieldmap.org/'],
        ['beta.oem.re', 'Open Endfield Map Beta', 'beta', 'https://beta.opendfieldmap.org/'],
        ['blog.oem.re', 'Open Endfield Map Blog', 'blog', 'https://blog.opendfieldmap.org/'],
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
        expect(html).toContain(`property="og:image" content="https://oem.re/og/domain-v1/${image}.jpg"`);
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
            ['satellite.oem.re/?r=WL&s=WL_11&theme=dark', 'satellite-sub-WL_11'],
            ['oem.re/layer/?s=VL_1', 'layer-sub-VL_1'],
            ['oem.re/r/WL_11/', 'sub-WL_11'],
            ['oem.re/r/VL/', 'region-VL'],
            ['satellite.oem.re/?r=ES', 'region-ES'],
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
        expect(html).toContain('property="og:image" content="https://oem.re/og/domain-v1/assistant.jpg"');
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

        const crawler = await worker.fetch(new Request(url, { headers: { 'user-agent': 'Qzone/1.0' } }));
        expect(crawler.headers.get('x-oem-relink-social-preview')).toBe('1');
    });

    it('serves card images only at the root host and preserves other host routes', async () => {
        const path = '/og/domain-v1/assistant.jpg';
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
        const url = 'https://oem.re/og/domain-v1/map.jpg';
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
        const preview = await worker.fetch(new Request('https://oem.re/?r=WL&s=WL_11', { headers }));
        expect(preview.status).toBe(200);
        expect(preview.headers.get('x-oem-relink-region-preview')).toBe('1');
        const html = await preview.text();
        expect(html).toContain('Old Dam - Wuling - Open Endfield Map');
        expect(html).toContain('/seo/og/r2/sub-WL_11.jpg');

        const browser = await worker.fetch(new Request('https://oem.re/?r=WL&s=WL_11'));
        expect(browser.status).toBe(302);
        expect(browser.headers.get('location')).toBe('https://opendfieldmap.org/?r=WL&s=WL_11');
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
