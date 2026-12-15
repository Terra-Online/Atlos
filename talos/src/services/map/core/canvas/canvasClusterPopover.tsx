import PopoverTooltip from '@/component/popover/popover';
import { createRoot, type Root } from 'react-dom/client';

interface Anchor {
    x: number;
    y: number;
    width: number;
    height: number;
}

interface Tip {
    owner: object;
    text: string;
    anchor: Anchor;
    compact: boolean;
}

// The visible 50px-art bounds from the marker atlas, without transparent
// padding or shadows. The separately drawn count badge is unioned by the caller.
const compactBodies: ReadonlyMap<string, Anchor> = new Map(Object.entries({
    delta_bot: { x: -17, y: -16, width: 32, height: 33 },
    talosite: { x: -16, y: -14, width: 29, height: 28 },
    protocol_dl: { x: -14, y: -9, width: 26, height: 19 },
    protocol_dl_ii: { x: -14, y: -9, width: 26, height: 19 },
    gear_template: { x: -14, y: -12, width: 27, height: 25 },
    repair_logic: { x: -13, y: -12, width: 25, height: 25 },
    gather: { x: -12, y: -12, width: 24, height: 21 },
    aero_salvage: { x: -17, y: -16, width: 32, height: 33 },
    guiding_butterflies: { x: -17, y: -15, width: 33, height: 30 },
}));
export const compactClusterBounds = (type: string): Anchor | undefined => compactBodies.get(type);

/** Give the shared popover one non-interactive anchor for the current Canvas cluster. */
export class CanvasClusterPopover {
    private host?: HTMLElement;
    private root?: Root;
    private current?: Tip;
    private queued?: Tip;
    private visible = false;

    constructor(private container: HTMLElement, private onDismiss: () => void) {}

    show(owner: object, text: string, anchor: Anchor, compact = false): void {
        if (!this.root) {
            this.host = this.container.ownerDocument.createElement('div');
            this.host.style.cssText = 'position:absolute;inset:0;pointer-events:none';
            this.container.append(this.host);
            this.root = createRoot(this.host);
        }
        const current = this.current;
        if (current && current.owner !== owner
            && !this.container.ownerDocument.defaultView?.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
            // Fade the current marker at its own location. Moving over any
            // number of markers during exit replaces, rather than queues, the next one.
            this.queue({ owner, text, anchor, compact });
            this.close();
            return;
        }
        this.queue();
        const prev = current?.anchor;
        if (this.visible && current?.owner === owner && text === current.text && compact === current.compact && prev && prev.x === anchor.x && prev.y === anchor.y &&
            prev.width === anchor.width && prev.height === anchor.height) return;
        this.current = { owner, text, anchor, compact };
        this.visible = true;
        this.render();
    }

    private cancelHandoff = (event: KeyboardEvent): void => {
        if (event.key === 'Escape' && !event.defaultPrevented && !event.isComposing && this.queued) this.onDismiss();
    };

    private queue(tip?: Tip): void {
        const doc = this.container.ownerDocument;
        if (tip && !this.queued) doc.addEventListener('keydown', this.cancelHandoff);
        if (!tip && this.queued) doc.removeEventListener('keydown', this.cancelHandoff);
        this.queued = tip;
    }

    private exited = (): void => {
        const next = this.queued;
        this.queue();
        this.current = undefined;
        if (next) this.show(next.owner, next.text, next.anchor, next.compact);
    };

    private horizontalBounds = (top: number, bottom: number) => {
        const view = this.container.ownerDocument.defaultView;
        let left = 0;
        const right = view?.innerWidth ?? this.container.clientWidth;
        const shell = this.container.closest('[data-map-renderer]');
        for (const control of shell?.querySelectorAll<HTMLElement>('[data-map-left-chrome]') ?? []) {
            if (control.closest('[aria-hidden="true"], [inert]')) continue;
            const box = control.getBoundingClientRect();
            if (box.width > 0 && box.height > 0 && box.bottom > top && box.top < bottom && box.right < right)
                left = Math.max(left, box.right);
        }
        return { left, right };
    };

    private render(): void {
        if (!this.current) return;
        const { text, anchor, compact } = this.current;
        this.root?.render(
            <PopoverTooltip content={text} visible={this.visible} placement="left" flip gap={compact ? 4 : 8} flipGap={4} wrap
                horizontalBounds={this.horizontalBounds} onDismiss={this.onDismiss} onExited={this.exited}>
                <span aria-hidden="true" style={{
                    position: 'absolute', left: anchor.x, top: anchor.y,
                    width: anchor.width, height: anchor.height,
                }} />
            </PopoverTooltip>,
        );
    }

    hide(): void {
        this.queue();
        this.close();
    }

    private close(): void {
        if (!this.visible) return;
        this.visible = false;
        // Keep the shared popover and its last anchor mounted through its own exit.
        this.render();
    }

    dispose(): void {
        const { root, host } = this;
        this.root = undefined;
        this.host = undefined;
        this.queue();
        this.current = undefined;
        this.visible = false;
        // Leaflet can unload during the parent React tree's cleanup.
        queueMicrotask(() => { root?.unmount(); host?.remove(); });
    }
}
