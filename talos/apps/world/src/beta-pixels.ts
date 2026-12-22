declare const __WORLD_BADGE__: {
    width: number;
    height: number;
    pad: number;
    scale: number;
    bytes: string;
};

export async function loadBadge() {
    const { width, height, pad, scale, bytes } = __WORLD_BADGE__;
    const source = Uint8Array.from(atob(bytes), ch => ch.charCodeAt(0));
    const stream = new Blob([source]).stream().pipeThrough(new DecompressionStream('deflate'));
    const data = await new Response(stream).arrayBuffer();
    if (data.byteLength !== width * height * 4) throw new Error('Invalid badge data');
    return { width, height, pad, scale, data };
}
