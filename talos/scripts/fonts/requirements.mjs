import fs from 'node:fs/promises';
import path from 'node:path';
import { root, regions, literalText } from './catalog-data.mjs';

const points = (range) =>
    range.split(',').map((span) => {
        const [start, end = start] = span.slice(2).split('-');
        return [parseInt(start, 16), parseInt(end, 16)];
    });
export const partsForText = (manifest, face, text) => {
    const chars = [...new Set([...text, ...text.normalize('NFC')])].map(
        (char) => char.codePointAt(0),
    );
    return Object.entries(manifest.faces[face] || {})
        .filter(([, part]) => {
            const spans = points(manifest.maps[part.map]);
            return chars.some((code) =>
                spans.some(([start, end]) => code >= start && code <= end),
            );
        })
        .map(([key]) => key);
};

// Conservative shell requirements are built from catalogs, never inferred from
// layout. Additional faces/content are requested by their owning components.
export async function requirements(manifests, app) {
    const result = {};
    for (const [region, locale] of Object.entries(regions)) {
        const manifest = manifests[region];
        if (!manifest) continue;
        const appRoot =
            app === 'intel' || app === 'user-hub' ? `apps/${app}` : '';
        const uiCatalog = JSON.parse(
            await fs.readFile(
                path.join(
                    root,
                    appRoot,
                    'src/locale/data/ui',
                    `${locale}.json`,
                ),
                'utf8',
            ),
        );
        const groups = {};
        if (appRoot) {
            // The standalone apps render the shared language dialog with the
            // main catalog, but use their own catalog for the startup shell.
            const shared = JSON.parse(
                await fs.readFile(
                    path.join(root, 'src/locale/data/ui', `${locale}.json`),
                    'utf8',
                ),
            );
            groups.language = [shared.language, shared.common.close];
            if (app === 'intel') {
                // Intel mounts the main sidebar footer and its feedback dialog.
                const { title, ...form } = shared.feedback;
                uiCatalog.feedback = { title };
                groups.feedback = form;
            }
        } else {
            const { title, ...form } = uiCatalog.feedback;
            groups.feedback = form;
            uiCatalog.feedback = { title };
            const { noclip, ...detail } = uiCatalog.detail;
            for (const key of ['title', 'layers', 'open'])
                groups[`detail.noclip.${key}`] = noclip[key];
            uiCatalog.detail = detail;
        }
        // ICU identifiers do not describe visible glyphs. Extract each leaf so
        // plural/select branches retain all of their literal copy.
        const uiText = (value) =>
            typeof value === 'string'
                ? literalText(value, locale)
                : Object.values(value || {})
                      .map(uiText)
                      .join('');
        const characters =
            uiText(uiCatalog) +
            '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
        const parts = (text) =>
            Object.fromEntries(
                Object.keys(manifest.faces).map((face) => [
                    face,
                    partsForText(manifest, face, text),
                ]),
            );
        const uiParts = parts(characters);
        // The main sidebar ID card uses Regular from its first render;
        // include it here instead of discovering it after auth loads.
        const shellFaces =
            app === 'intel'
                ? ['db', 'r', 'h']
                : app === 'user-hub'
                  ? ['db', 'h']
                  : ['db', 'm', 'r', 'h'];
        // JP has no Harmony; retain its existing UD fallback.
        if (region === 'JP' && !shellFaces.includes('r')) shellFaces.push('r');
        // Intel's acquisition labels fall through Harmony to UD Medium in JP.
        if (region === 'JP' && app === 'intel') shellFaces.push('m');
        const shell = Object.fromEntries(
            shellFaces
                .filter((face) => manifest.faces[face])
                .map((face) => [
                    face,
                    uiParts[face],
                ]),
        );
        result[region] = {
            ui: uiParts,
            shell,
            groups: Object.fromEntries(
                Object.entries(groups).map(([key, value]) => [
                    key,
                    parts(uiText(value)),
                ]),
            ),
        };
    }
    return result;
}
