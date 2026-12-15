const TILE_FILE_RE = /^(-?\d+)_(-?\d+)(_[a-z0-9]+)?\.webp$/i;

/** Parse a tile path relative to clips/ or satellite/ after Leaflet substitution.
 * @param {string} file
 */
export const parseTile = (file) => {
    const parts = file.split('/');
    const [region, mode] = parts;
    const themed = parts.length === 4 && (mode === 'light' || mode === 'night');
    if (!themed && parts.length !== 3) return;
    const zoom = parts[parts.length - 2];
    const match = parts[parts.length - 1].match(TILE_FILE_RE);
    if (!/^\d+$/.test(zoom) || !match || (themed && match[3])) return;
    return { region, zoom, layer: themed ? mode : match[3] ?? '', x: Number(match[1]), y: Number(match[2]) };
};

// The build and client must agree on both sides of zero, including tiles -8..-1.
/** @param {NonNullable<ReturnType<typeof parseTile>>} tile */
export const tileBlock = ({ region, zoom, layer, x, y }) =>
    `${region}/${zoom}/${layer}/${Math.floor(x / 8)}_${Math.floor(y / 8)}`;
