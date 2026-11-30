import { DOC_FIELDS } from './docFields.mjs';

export type SearchDoc = Record<(typeof DOC_FIELDS)[number], string>;

const isObjectRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null;

const buildSearchDoc = (value: {
    docId: unknown;
    pointId: unknown;
    typeKey: unknown;
    typeMain: unknown;
    title: unknown;
    aliases: unknown;
    binderTokens?: unknown;
    binderDisplay?: unknown;
    regionKey: unknown;
    subregionId: unknown;
    body: unknown;
    cjk: unknown;
}): SearchDoc | null => {
    if (
        typeof value.docId !== 'string' ||
        typeof value.pointId !== 'string' ||
        typeof value.typeKey !== 'string' ||
        typeof value.typeMain !== 'string' ||
        typeof value.title !== 'string' ||
        typeof value.aliases !== 'string' ||
        typeof value.regionKey !== 'string' ||
        typeof value.subregionId !== 'string' ||
        typeof value.body !== 'string' ||
        typeof value.cjk !== 'string'
    ) {
        return null;
    }

    return {
        docId: value.docId,
        pointId: value.pointId,
        typeKey: value.typeKey,
        typeMain: value.typeMain,
        title: value.title,
        aliases: value.aliases,
        binderTokens: typeof value.binderTokens === 'string' ? value.binderTokens : '',
        binderDisplay: typeof value.binderDisplay === 'string' ? value.binderDisplay : '',
        regionKey: value.regionKey,
        subregionId: value.subregionId,
        body: value.body,
        cjk: value.cjk,
    };
};

export const parseSearchDocs = (value: unknown): SearchDoc[] => {
    if (!Array.isArray(value)) return parseColumns(value);
    const docs: SearchDoc[] = [];

    value.forEach((item) => {
        const doc = Array.isArray(item)
            ? buildSearchDoc({
                docId: item[0],
                pointId: item[1],
                typeKey: item[2],
                typeMain: item[3],
                title: item[4],
                aliases: item[5],
                binderTokens: item[6],
                binderDisplay: item[7],
                regionKey: item[8],
                subregionId: item[9],
                body: item[10],
                cjk: item[11],
            })
            : isObjectRecord(item)
                ? buildSearchDoc(item as unknown as Parameters<typeof buildSearchDoc>[0])
                : null;
        if (doc) docs.push(doc);
    });

    return docs;
};

type Column = string[] | { d: string[]; i: number[] };

function parseColumns(value: unknown): SearchDoc[] {
    if (!isObjectRecord(value) || value.v !== 2 || typeof value.n !== 'number' ||
        !Number.isSafeInteger(value.n) || value.n < 0 || !Array.isArray(value.c) ||
        value.c.length !== DOC_FIELDS.length) return [];
    const { n, c } = value;
    const strings = (items: unknown[]): items is string[] => items.every((item) => typeof item === 'string');
    const validColumn = (column: unknown): column is Column => {
        if (Array.isArray(column)) return column.length === n && strings(column);
        if (!isObjectRecord(column) || !Array.isArray(column.d) || !strings(column.d) ||
            !Array.isArray(column.i) || column.i.length !== n) return false;
        const size = column.d.length;
        return column.i.every((index) => Number.isSafeInteger(index) && index >= 0 && index < size);
    };
    if (!c.every(validColumn)) return [];
    const read = (column: Column, row: number) => Array.isArray(column) ? column[row] : column.d[column.i[row]];
    const docs = new Array<SearchDoc>(n);
    for (let row = 0; row < n; row++) {
        docs[row] = {
            docId: read(c[0], row),
            pointId: read(c[1], row),
            typeKey: read(c[2], row),
            typeMain: read(c[3], row),
            title: read(c[4], row),
            aliases: read(c[5], row),
            binderTokens: read(c[6], row),
            binderDisplay: read(c[7], row),
            regionKey: read(c[8], row),
            subregionId: read(c[9], row),
            body: read(c[10], row),
            cjk: read(c[11], row),
        };
    }
    return docs;
}
