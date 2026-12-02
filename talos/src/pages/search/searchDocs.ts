import { DOC_FIELDS } from './docFields.mjs';

export type SearchDoc = Record<(typeof DOC_FIELDS)[number], string>;

const isObjectRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null;

type Column = string[] | { d: string[]; i: number[] };

export function parseSearchDocs(value: unknown): SearchDoc[] {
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
