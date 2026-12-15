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

    constructor(private container: HTMLElement, private onDismiss: () => void) {}

    show(text: string, anchor: Anchor): void {
        if (!this.root) {
            this.host = this.container.ownerDocument.createElement('div');
            this.host.style.cssText = 'position:absolute;inset:0;pointer-events:none';
            this.container.append(this.host);
            this.root = createRoot(this.host);
        }
        if (text !== this.text) this.anchor = undefined;
        this.text = text;
        this.move(anchor);
    }

    move(anchor: Anchor): void {
        const prev = this.anchor;
        if (!this.text || (prev && prev.x === anchor.x && prev.y === anchor.y &&
            prev.width === anchor.width && prev.height === anchor.height)) return;
        this.anchor = anchor;
        this.root?.render(
            <PopoverTooltip content={this.text} visible placement="right" flip gap={8} wrap onDismiss={this.onDismiss}>
                <span aria-hidden="true" style={{
                    position: 'absolute', left: anchor.x, top: anchor.y,
                    width: anchor.width, height: anchor.height,
                }} />
            </PopoverTooltip>,
        );
    }

    hide(): void {
        if (this.text) this.root?.render(null);
        this.text = '';
        this.anchor = undefined;
    }

    dispose(): void {
        const { root, host } = this;
        this.root = undefined;
        this.host = undefined;
        this.text = '';
        this.anchor = undefined;
        // Leaflet can unload during the parent React tree's cleanup.
        queueMicrotask(() => { root?.unmount(); host?.remove(); });
    }
}
