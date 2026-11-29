import { createElement } from 'react';
import { cleanup, render } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import GoogleIcon from './images/UI/media/GoogleIcon';
import SklandIcon from './images/UI/media/SklandIcon';
import SklandLogo from './images/UI/media/SklandLogo';

const assets = import.meta.glob<string>('./**/*.svg', { eager: true, query: '?raw', import: 'default' });
afterEach(cleanup);

it('keeps SVG assets free of stylesheets that escape inline icons', () => {
    expect(Object.keys(assets).length).toBeGreaterThan(0);
    for (const [path, svg] of Object.entries(assets)) {
        const asset = new DOMParser().parseFromString(svg, 'image/svg+xml');
        expect(asset.querySelector('parsererror'), path).toBeNull();
        expect(asset.getElementsByTagNameNS('*', 'style'), path).toHaveLength(0);
    }
});

it.each([GoogleIcon, SklandIcon, SklandLogo])('%s resolves paint references within each mounted instance', (Icon) => {
    const { container } = render([createElement(Icon, { key: 'first' }), createElement(Icon, { key: 'second' })]);

    for (const svg of container.querySelectorAll('svg')) {
        const references = svg.querySelectorAll('[mask], [clip-path]');
        expect(references.length).toBeGreaterThan(0);
        for (const element of references) {
            const reference = element.getAttribute('mask') ?? element.getAttribute('clip-path');
            const id = reference?.match(/^url\(#(.+)\)$/)?.[1];
            expect(id).toBeTruthy();
            const definition = document.getElementById(id!);
            expect(definition?.closest('svg')).toBe(svg);
        }
    }
});
