import type { MarkerArt, MarkerPainter } from './canvasMarkerPaint';
import type { CanvasSpriteBatch } from './canvasSpriteBatch';
import { ATLAS_SIZE, spriteAtlas } from './canvasWebGL';

interface Tile {
  art: MarkerArt;
  x: number;
  y: number;
  page: number;
  queued: boolean;
}
type ArtEntry = { art: MarkerArt };
const key = (art: MarkerArt) => art.noFrame ? 'bare:' + art.image : art.image;
// Bound allocations even on devices reporting thousands of array layers.
const MAX_PAGES = 256;
const tileSize = (bare: boolean, ratio: number) => (bare ? 50 : 32) * ratio + 2;

/** Store each main image once, independent of labels, clustering state and
 * motion. Homogeneous shelves keep a few large frameless icons from wasting
 * space in every row. One transparent texel guards bilinear filtering. */
export class MarkerImages {
  readonly texture: WebGLTexture;
  private tiles = new Map<string, Tile>();
  private index = new WeakMap<MarkerArt, Tile>();
  private sheets: Tile[][] = [];
  private pending = new Map<number, Tile[]>();
  private ratio: number;

  constructor(private gl: WebGL2RenderingContext, private painter: MarkerPainter, entries: ArtEntry[]) {
    this.ratio = painter.ratio;
    for (const { art } of entries) {
      if (this.index.has(art)) continue;
      const name = key(art);
      let tile = this.tiles.get(name);
      if (!tile) {
        tile = { art, x: 0, y: 0, page: 0, queued: false };
        this.tiles.set(name, tile);
      }
      this.index.set(art, tile);
    }
    for (const bare of [false, true]) {
      const size = tileSize(bare, this.ratio);
      const columns = Math.floor(ATLAS_SIZE / size);
      if (!columns) throw new Error('Icon exceeds image page');
      let sheet: Tile[] | undefined;
      for (const tile of this.tiles.values()) {
        if (!!tile.art.noFrame !== bare) continue;
        if (!sheet || sheet.length === columns ** 2) {
          sheet = [];
          this.sheets.push(sheet);
        }
        tile.x = (sheet.length % columns + .5) * size;
        tile.y = (Math.floor(sheet.length / columns) + .5) * size;
        tile.page = this.sheets.length - 1;
        sheet.push(tile);
      }
    }
    if (this.pages > Math.min(MAX_PAGES, gl.getParameter(gl.MAX_ARRAY_TEXTURE_LAYERS) as number))
      throw new Error('Canvas icon pages exhausted');
    this.texture = spriteAtlas(gl, this.pages);
  }

  get pages() { return this.sheets.length; }
  get count() { return this.tiles.size; }

  supports(entries: ArtEntry[]): boolean {
    if (this.ratio !== this.painter.ratio) return false;
    // A smaller filter may be a strict subset of the previous image set.
    // Don't pin the old texture array if a repack can halve its footprint.
    const used = this.pages >= 2 ? new Set<Tile>() : undefined;
    for (const { art } of entries) {
      let tile = this.index.get(art);
      if (!tile) {
        tile = this.tiles.get(key(art));
        if (!tile) return false;
        this.index.set(art, tile);
      }
      used?.add(tile);
    }
    if (used && used.size < this.tiles.size) {
      let bare = 0;
      for (const tile of used) if (tile.art.noFrame) bare++;
      const pages = (count: number, bare: boolean) =>
        count ? Math.ceil(count / Math.floor(ATLAS_SIZE / tileSize(bare, this.ratio)) ** 2) : 0;
      if ((pages(bare, true) + pages(used.size - bare, false)) * 2 <= this.pages) return false;
    }
    return true;
  }

  get(art: MarkerArt): Tile { return this.index.get(art)!; }

  queue(tile: Tile): void {
    if (tile.queued || !this.painter.isReady(tile.art.image)) return;
    tile.queued = true;
    let pending = this.pending.get(tile.page);
    if (!pending) this.pending.set(tile.page, pending = []);
    pending.push(tile);
  }

  flush(batch: CanvasSpriteBatch): void {
    if (!this.pending.size) return;
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d')!;
    for (const [page, pending] of this.pending) {
      // A late decode should not repaint a whole page of already resident
      // artwork. Batch the initial wave, then patch individual slots.
      if (pending.length <= 4) {
        for (const tile of pending) {
          const size = tileSize(tile.art.noFrame, this.ratio);
          if (canvas.width !== size) canvas.width = canvas.height = size;
          ctx.resetTransform(); ctx.clearRect(0, 0, size, size);
          ctx.setTransform(this.ratio, 0, 0, this.ratio, size / 2, size / 2);
          this.painter.paintImage(ctx, tile.art);
          batch.upload(canvas, this.texture, page, tile.x - size / 2, tile.y - size / 2);
        }
        continue;
      }
      if (canvas.width !== ATLAS_SIZE) canvas.width = canvas.height = ATLAS_SIZE;
      ctx.resetTransform(); ctx.clearRect(0, 0, ATLAS_SIZE, ATLAS_SIZE);
      for (const tile of this.sheets[page]) {
        if (!tile.queued) continue;
        ctx.setTransform(this.ratio, 0, 0, this.ratio, tile.x, tile.y);
        this.painter.paintImage(ctx, tile.art);
      }
      batch.upload(canvas, this.texture, page);
    }
    this.pending.clear();
    canvas.width = canvas.height = 0;
  }

  dispose(): void { this.gl.deleteTexture(this.texture); }
}
