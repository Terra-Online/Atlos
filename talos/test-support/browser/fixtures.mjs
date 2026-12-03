import { test as base, expect } from 'playwright/test';
import { readProductionArtifact } from '../../scripts/lib/production-server.mjs';
import { createServices, installBrowserServices } from './services.mjs';
export { browserUser, deferred } from './services.mjs';

export const test = base.extend({
    services: async ({ browserName }, provide) => { await provide({ ...createServices(), browserName }); },
    _behaviorIsolation: [async ({ context, services, baseURL }, use, testInfo) => {
        // Only URL resolution is needed here; the runner owns the listening server.
        const production = process.env.BEHAVIOR_DIST ? await readProductionArtifact(process.env.BEHAVIOR_DIST) : null;
        try {
            await installBrowserServices(context, services, { origin: baseURL, production });
            await use();
        } finally {
            await testInfo.attach('fixture-services', { body: JSON.stringify({ requests: services.requests, unexpected: services.unexpected,
                pageErrors: services.pageErrors, boundary: production ? 'Frozen production HTML/JS/CSS/fonts/images from local artifact; explicit HTTP/session fixtures. No live backend.' : 'Real dev modules/layout/motion and bundled fonts; fixture HTTP/session/cloud data and remote imagery.' }, null, 2), contentType: 'application/json' });
        }
        expect(services.unexpected, 'Every service or resource request needs an explicit contract').toEqual([]);
        expect(services.pageErrors, 'No unhandled frontend exceptions').toEqual([]);
    }, { auto: true }],
});
export { expect };

export async function expectRankBinderColumns(category) {
    const columns = category.locator('[data-binder-column]');
    await expect(columns).toHaveCount(2);
    await expect.poll(() => columns.evaluateAll(([left, right]) => {
        const group = left.firstElementChild;
        const continuation = right.lastElementChild;
        if (!group?.matches('[data-binder-wrap][data-binder-id]') ||
            !continuation?.matches('[data-binder-wrap][data-binder-continuation][data-binder-id]')) return null;

        const fragments = [...left.parentElement.querySelectorAll('[data-binder-wrap]')]
            .filter(fragment => fragment.dataset.binderId === group.dataset.binderId);
        const above = [...right.children].slice(0, -1);
        const start = group.getBoundingClientRect();
        const end = continuation.getBoundingClientRect();
        return {
            splitAcrossColumns: fragments.length === 2 && fragments.includes(continuation) &&
                start.width > 0 && start.height > 0 && end.height > 0 && end.left >= start.right - 1,
            singleHeader: group.querySelectorAll('[data-binder-keys]').length === 1 && !continuation.querySelector('[data-binder-keys]'),
            shortGroupsAbove: above.length >= 2 && above.every(fragment =>
                fragment.matches('[data-binder-wrap]') && fragment.dataset.binderId !== group.dataset.binderId &&
                fragment.getBoundingClientRect().bottom <= end.top + 1),
            balanced: Math.abs(left.lastElementChild.getBoundingClientRect().bottom - end.bottom) <= 64,
        };
    })).toEqual({ splitAcrossColumns: true, singleHeader: true, shortGroupsAbove: true, balanced: true });
}
