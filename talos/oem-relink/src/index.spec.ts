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

describe('oem-relink worker routes', () => {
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
        const response = await worker.fetch(new Request('https://beta.oem.re/', { headers }));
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
        for (const path of ['/', '/satellite', '/satellite/0oGIf3b?r=DJ&imageId=image%2F1']) {
            const response = await worker.fetch(new Request(`https://satellite.oem.re${path}`, {
                headers: { 'cf-ipcountry': country },
            }));
            expect(response.status).toBe(302);
            expect(response.headers.get('location')).toBe(`${origin}${path}`);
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
