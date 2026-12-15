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
}

/** Give the shared popover one non-interactive anchor for the current Canvas cluster. */
export class CanvasClusterPopover {
    private host?: HTMLElement;
    private root?: Root;
    private current?: Tip;
    private queued?: Tip;
    private visible = false;

    constructor(private container: HTMLElement, private onDismiss: () => void) {}

    show(owner: object, text: string, anchor: Anchor): void {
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
            this.queue({ owner, text, anchor });
            this.close();
            return;
        }
        this.queue();
        const prev = current?.anchor;
        if (this.visible && current?.owner === owner && text === current.text && prev && prev.x === anchor.x && prev.y === anchor.y &&
            prev.width === anchor.width && prev.height === anchor.height) return;
        this.current = { owner, text, anchor };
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
        if (next) this.show(next.owner, next.text, next.anchor);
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
        const { text, anchor } = this.current;
        this.root?.render(
            <PopoverTooltip content={text} visible={this.visible} placement="left" flip gap={8} flipGap={4} wrap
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
