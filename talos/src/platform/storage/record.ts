// Both header and gzip payload use 13-bit Hangul syllables, MSB first.
const firstSyllable = 0xac00;
const syllableBits = 13;
const syllableMask = (1 << syllableBits) - 1;
// The 8-byte header contains "OEM", version 2 and the gzip byte count (uint32, big-endian).
const headerTag = 0x4f454d02;
const headerBytes = 8;
const headerSyllables = Math.ceil(headerBytes * 8 / syllableBits);

export type RecordCompressionOperation = 'encode' | 'decode';

/** Identifies a browser that cannot read or write the OEM gzip record format. */
export class RecordCompressionError extends Error {
  readonly code = 'OEM_RECORD_COMPRESSION_UNAVAILABLE';
  readonly operation: RecordCompressionOperation;

  constructor(operation: RecordCompressionOperation) {
    super(`OEM record ${operation} requires ${operation === 'encode' ? 'CompressionStream' : 'DecompressionStream'} support.`);
    this.name = 'RecordCompressionError';
    this.operation = operation;
  }
}

function encodeSyllables(bytes: Uint8Array): string {
  let body = '';
  let buffer = 0;
  let bits = 0;
  for (const byte of bytes) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    if (bits >= syllableBits) {
      bits -= syllableBits;
      body += String.fromCharCode(firstSyllable + ((buffer >>> bits) & syllableMask));
    }
  }
  if (bits > 0) {
    body += String.fromCharCode(firstSyllable + ((buffer << (syllableBits - bits)) & syllableMask));
  }

  return body;
}

function decodeSyllables(body: string, byteCount: number) {
  if (body.length !== Math.ceil(byteCount * 8 / syllableBits)) {
    throw new Error('Invalid OEM record length');
  }

  const bytes = new Uint8Array(byteCount);
  let index = 0;
  let buffer = 0;
  let bits = 0;
  for (let i = 0; i < bytes.length; i++) {
    if (bits < 8) {
      const value = body.charCodeAt(index++) - firstSyllable;
      if (value < 0 || value > syllableMask) throw new Error('Invalid OEM record syllable');
      buffer = (buffer << syllableBits) | value;
      bits += syllableBits;
    }
    bits -= 8;
    bytes[i] = (buffer >>> bits) & 0xff;
  }
  if ((buffer & ((1 << bits) - 1)) !== 0) throw new Error('Invalid OEM record padding');
  return bytes;
}

export async function encodeRecord(json: string): Promise<Blob> {
  if (typeof CompressionStream === 'undefined') {
    return new Blob([json], { type: 'application/json;charset=utf-8' });
  }
  const gzip = new Response(json).body!.pipeThrough(new CompressionStream('gzip'));
  const bytes = new Uint8Array(await new Response(gzip).arrayBuffer());
  const header = new DataView(new ArrayBuffer(headerBytes));
  header.setUint32(0, headerTag);
  header.setUint32(4, bytes.length);
  const body = encodeSyllables(new Uint8Array(header.buffer)) + encodeSyllables(bytes);
  const rows = body.match(/.{1,64}/g) ?? [];
  const text = `\uFEFF${rows.join('\n')}\n`;
  const utf16 = new DataView(new ArrayBuffer(text.length * 2));
  for (let i = 0; i < text.length; i++) utf16.setUint16(i * 2, text.charCodeAt(i), true);
  return new Blob([utf16], { type: 'text/plain;charset=utf-16le' });
}

function readPayload(text: string) {
  const legacy = /^OEM\/1 ([1-9]\d*)\r?\n/.exec(text);
  if (legacy) {
    return decodeSyllables(text.slice(legacy[0].length).replace(/[\r\n]/g, ''), Number(legacy[1]));
  }

  const body = text.replace(/[\r\n]/g, '');
  const header = new DataView(decodeSyllables(body.slice(0, headerSyllables), headerBytes).buffer);
  if (header.getUint32(0) !== headerTag) throw new Error('Unknown OEM record format');
  return decodeSyllables(body.slice(headerSyllables), header.getUint32(4));
}

export async function decodeRecord(text: string): Promise<string> {
  if (typeof DecompressionStream === 'undefined') {
    throw new RecordCompressionError('decode');
  }
  const bytes = readPayload(text);
  const json = new Response(bytes).body!.pipeThrough(new DecompressionStream('gzip'));
  return new Response(json).text();
}
