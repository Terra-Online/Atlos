import { afterEach, describe, expect, it, vi } from 'vitest';
import { decodeRecord, encodeRecord, RecordCompressionError } from './record';

afterEach(() => {
    vi.unstubAllGlobals();
});

describe('OEM record compression capability', () => {
    const readBlobText = (blob: Blob) => new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(new TextDecoder().decode(reader.result as ArrayBuffer));
        reader.onerror = () => reject(reader.error ?? new Error('Unable to read JSON fallback'));
        reader.readAsArrayBuffer(blob);
    });

    const readRecordText = (blob: Blob) => new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(new TextDecoder('utf-16le').decode(reader.result as ArrayBuffer));
        reader.onerror = () => reject(reader.error ?? new Error('Unable to read OEM record'));
        reader.readAsArrayBuffer(blob);
    });

    it('keeps the existing gzip record format when compression APIs exist', async () => {
        const json = JSON.stringify({ version: 4, activePoints: ['42'] });
        const blob = await encodeRecord(json);
        const text = await readRecordText(blob);
        expect(await decodeRecord(text)).toBe(json);
    });

    it('exports plain JSON when CompressionStream is unavailable', async () => {
        vi.stubGlobal('CompressionStream', undefined);

        const json = JSON.stringify({ version: 4, activePoints: ['42'] });
        const blob = await encodeRecord(json);
        expect(blob.type).toBe('application/json;charset=utf-8');
        expect(await readBlobText(blob)).toBe(json);
    });

    it('reports a distinct decode error when DecompressionStream is unavailable', async () => {
        const blob = await encodeRecord('{}');
        const text = await readRecordText(blob);
        vi.stubGlobal('DecompressionStream', undefined);

        await expect(decodeRecord(text)).rejects.toMatchObject({
            name: 'RecordCompressionError',
            code: 'OEM_RECORD_COMPRESSION_UNAVAILABLE',
            operation: 'decode',
        } satisfies Partial<RecordCompressionError>);
    });
});
