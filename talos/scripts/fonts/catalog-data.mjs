import { readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import IntlMessageFormat from 'intl-messageformat';

export const root = fileURLToPath(new URL('../../', import.meta.url));
export const regions = { CN: 'zh-CN', HK: 'zh-HK', JP: 'ja-JP' };

// Only literals contribute glyphs; argument names and ICU selectors do not.
export const literalText = (message, locale) => {
    if (!/[{}']/.test(message)) return message.normalize('NFC');
    const walk = (nodes) =>
        nodes
            .flatMap((node) => [
                node.type === 0
                    ? node.value
                    : node.type === 7
                      ? '0123456789'
                      : '',
                ...(node.children ? [walk(node.children)] : []),
                ...Object.values(node.options || {}).map((option) =>
                    walk(option.value),
                ),
            ])
            .join('');
    return walk(
        new IntlMessageFormat(message, locale, undefined, {
            ignoreTag: true,
        }).getAst(),
    ).normalize('NFC');
};

const strings = (value) =>
    typeof value === 'string'
        ? [value]
        : value && typeof value === 'object'
          ? Object.values(value).flatMap(strings)
          : [];

export const uiCharacters = async (projectRoot = root) => {
    const result = {};
    for (const [region, locale] of Object.entries(regions)) {
        const characters = new Set(
            Array.from({ length: 95 }, (_, i) => String.fromCodePoint(32 + i)),
        );
        for (const app of ['', 'apps/intel', 'apps/user-hub']) {
            const data = JSON.parse(
                await fs.readFile(
                    path.join(
                        projectRoot,
                        app,
                        'src/locale/data/ui',
                        `${locale}.json`,
                    ),
                    'utf8',
                ),
            );
            for (const text of strings(data))
                for (const char of literalText(text, locale))
                    characters.add(char);
        }
        result[region] = [...characters]
            .sort((a, b) => a.codePointAt(0) - b.codePointAt(0))
            .join('');
    }
    return result;
};

const contentLocales = { CN: 'zh-CN', HK: 'zh-TW', JP: 'ja-JP' };
const readJson = async (projectRoot, file) =>
    JSON.parse(await fs.readFile(path.join(projectRoot, file), 'utf8'));
const codepointOrder = (a, b) => a.codePointAt(0) - b.codePointAt(0);

// The standalone viewer has no editor, point prose or inventory. Keep the
// language picker, shared controls and every region in its first font file.
export async function worldCharacters(projectRoot = root) {
    const base = {};
    for (const [region, locale] of Object.entries(regions)) {
        const [ui, world, navigation] = await Promise.all([
            readJson(projectRoot, `src/locale/data/ui/${locale}.json`),
            readJson(projectRoot, `apps/world/src/locale/data/ui/${locale}.json`),
            readJson(projectRoot, `src/locale/data/region/${contentLocales[region]}.json`),
        ]);
        // Match regionFontRuns. Site descriptions never enter the 3D menu.
        const names = Object.values(navigation).flatMap(({ main, sub }) => [
            main, sub?.name, ...Object.values(sub || {}).flatMap(({ name, short }) => [name, short]),
        ]);
        const text = strings([
            world, ui.language, ui.common, ui.headbar,
            ui.feedback?.title, ui.feedback?.sending, ui.feedback?.rateLimited,
        ])
            .map((value) => literalText(value, locale))
            .join('') + strings(names).join('');
        const characters = new Set(text + text.normalize('NFC') + '°×−…');
        for (let i = 32; i <= 126; i++) characters.add(String.fromCodePoint(i));
        base[region] = [...characters].sort(codepointOrder).join('');
    }
    return base;
}

function contentCharacters(data, excluded) {
    const characters = new Set();
    for (const text of strings(data))
        for (const char of text.normalize('NFC'))
            if (!excluded.has(char)) characters.add(char);
    return characters;
}

async function readingCharacters(projectRoot, locale, excluded, fallback) {
    const directory = `public/files/text/${locale}`;
    const files = await fs.readdir(path.join(projectRoot, directory)).catch((error) => {
        if (error.code === 'ENOENT') return null;
        throw error;
    });
    if (!files) return [...fallback].filter((char) => !excluded.has(char)).join('');

    const documents = files.filter((file) => file.endsWith('.json')).sort().map((file) => {
        const data = JSON.parse(readFileSync(path.join(projectRoot, directory, file), 'utf8'));
        return contentCharacters(data, excluded);
    });
    const containing = new Map();
    for (const document of documents)
        for (const char of document) {
            if (!containing.has(char)) containing.set(char, []);
            containing.get(char).push(document);
        }

    // Start with the most widely used glyphs and keep their document neighbors
    // close together so a prose owner can reuse a small number of packs.
    const frequency = (a, b) =>
        containing.get(b).length - containing.get(a).length || codepointOrder(a, b);
    const ordered = new Set();
    for (const anchor of [...containing.keys()].sort(frequency)) {
        if (ordered.has(anchor)) continue;
        ordered.add(anchor);
        const neighbors = new Map();
        for (const document of containing.get(anchor))
            for (const char of document)
                if (!ordered.has(char))
                    neighbors.set(char, (neighbors.get(char) || 0) + 1);
        for (const char of [...neighbors.keys()].sort((a, b) =>
            neighbors.get(b) - neighbors.get(a) || frequency(a, b),
        )) ordered.add(char);
    }
    return [...ordered].join('');
}

export async function tierCharacters(projectRoot = root) {
    const [base, layout] = await Promise.all([
        uiCharacters(projectRoot),
        readJson(projectRoot, 'scripts/fonts/layout-v1.json'),
    ]);
    const labels = {};
    const reading = {};
    await Promise.all(Object.entries(contentLocales).map(async ([region, locale]) => {
        const catalogs = await Promise.all([
            'src/locale/data/game',
            'src/locale/data/region',
            'apps/intel/src/locale/data/game',
        ].map((directory) => readJson(projectRoot, `${directory}/${locale}.json`)));
        const excluded = new Set(base[region]);
        labels[region] = [...contentCharacters(catalogs, excluded)]
            .sort(codepointOrder)
            .join('');
        for (const char of labels[region]) excluded.add(char);
        reading[region] = await readingCharacters(projectRoot, locale, excluded, layout.reading[region]);
    }));
    // Parallel reads must not affect the serialized cache identity.
    const ordered = (values) =>
        Object.fromEntries(Object.keys(regions).map((region) => [region, values[region]]));
    return { base, labels: ordered(labels), reading: ordered(reading) };
}
