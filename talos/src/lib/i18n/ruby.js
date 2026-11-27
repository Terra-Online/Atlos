export const formatRuby = (text, reading) => `<ruby>${text}<rt>${reading}</rt></ruby>`;

/** Convert the game's phonetic annotation into the map catalog's ruby format. */
export function normalizeRuby(text) {
    return text.replace(/<p="([^"<>]+)"(?:\s+padding=\d+)?\s*>([^<>]+)<\/p>/gi,
        (_, reading, base) => formatRuby(base, reading));
}

/** @returns {{ text: string, reading?: string }[]} */
export function rubyParts(text) {
    text = normalizeRuby(text);
    const parts = [];
    let offset = 0;
    for (const match of text.matchAll(/<ruby>([^<>]+)<rt>([^<>]+)<\/rt><\/ruby>/gi)) {
        if (match.index > offset) parts.push({ text: text.slice(offset, match.index) });
        parts.push({ text: match[1], reading: match[2] });
        offset = match.index + match[0].length;
    }
    if (offset < text.length) parts.push({ text: text.slice(offset) });
    return parts;
}

export const plainRubyText = (text) => rubyParts(text).map((part) => part.text).join('');
export const rubyFontText = (text) => rubyParts(text).map((part) => part.text + (part.reading ?? '')).join('');
