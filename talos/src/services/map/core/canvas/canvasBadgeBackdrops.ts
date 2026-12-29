import styles from './canvasMarkerPalette.module.scss';

export interface BadgeBackdropPosition {
    owner: object;
    x: number;
    y: number;
    width: number;
    height: number;
}

// Bound the number of small compositor filters in dense views. Canvas still
// paints every count, including badges that don't receive this enhancement.
const MAX_BACKDROPS = 64;

export class BadgeBackdrops {
    private plates = new Map<object, HTMLElement>();

    private constructor(private host: HTMLElement) {}

    static create(host: HTMLElement): BadgeBackdrops | undefined {
        const css = host.ownerDocument.defaultView?.CSS;
        if (css?.supports('backdrop-filter', 'blur(1px)') || css?.supports('-webkit-backdrop-filter', 'blur(1px)'))
            return new BadgeBackdrops(host);
        return undefined;
    }

    sync(positions: Iterable<BadgeBackdropPosition>): void {
        const visible = new Set<object>();
        for (const { owner, x, y, width, height } of positions) {
            if (visible.size === MAX_BACKDROPS) break;
            visible.add(owner);
            let plate = this.plates.get(owner);
            if (!plate) {
                plate = this.host.ownerDocument.createElement('span');
                plate.className = styles.countBackdrop;
                plate.setAttribute('aria-hidden', 'true');
                this.plates.set(owner, plate);
                this.host.append(plate);
            }
            const transform = `translate(${x}px, ${y}px)`;
            const size = `${width}px`;
            if (plate.style.transform !== transform) plate.style.transform = transform;
            if (plate.style.width !== size) plate.style.width = size;
            const heightPx = `${height}px`;
            if (plate.style.height !== heightPx) plate.style.height = heightPx;
        }
        for (const owner of this.plates.keys()) if (!visible.has(owner)) this.remove(owner);
    }

    remove(owner: object): void {
        this.plates.get(owner)?.remove();
        this.plates.delete(owner);
    }

    clear(): void {
        for (const owner of this.plates.keys()) this.remove(owner);
    }
}
