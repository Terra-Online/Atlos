import PopoverTooltip from '@/component/popover/popover';
import { createRoot, type Root } from 'react-dom/client';

interface Anchor {
    x: number;
    y: number;
    width: number;
    height: number;
}

/** Give the shared popover one non-interactive anchor for the current Canvas cluster. */
export class CanvasClusterPopover {
    private host?: HTMLElement;
    private root?: Root;
    private text = '';
    private anchor?: Anchor;
    private visible = false;

    constructor(private container: HTMLElement, private onDismiss: () => void) {}

    show(text: string, anchor: Anchor): void {
        if (!this.root) {
            this.host = this.container.ownerDocument.createElement('div');
            this.host.style.cssText = 'position:absolute;inset:0;pointer-events:none';
            this.container.append(this.host);
            this.root = createRoot(this.host);
        }
        const prev = this.anchor;
        if (this.visible && text === this.text && prev && prev.x === anchor.x && prev.y === anchor.y &&
            prev.width === anchor.width && prev.height === anchor.height) return;
        this.text = text;
        this.anchor = anchor;
        this.visible = true;
        this.render();
    }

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
        const anchor = this.anchor;
        if (!anchor) return;
        this.root?.render(
            <PopoverTooltip content={this.text} visible={this.visible} placement="left" flip gap={4} wrap
                horizontalBounds={this.horizontalBounds} onDismiss={this.onDismiss}>
                <span aria-hidden="true" style={{
                    position: 'absolute', left: anchor.x, top: anchor.y,
                    width: anchor.width, height: anchor.height,
                }} />
            </PopoverTooltip>,
        );
    }

    hide(): void {
        if (!this.visible) return;
        this.visible = false;
        // Keep the shared popover and its last anchor mounted through its own exit.
        this.render();
    }

    dispose(): void {
        const { root, host } = this;
        this.root = undefined;
        this.host = undefined;
        this.text = '';
        this.anchor = undefined;
        this.visible = false;
        // Leaflet can unload during the parent React tree's cleanup.
        queueMicrotask(() => { root?.unmount(); host?.remove(); });
    }
}
