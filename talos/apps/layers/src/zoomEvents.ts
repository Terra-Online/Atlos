/** The scale control subscribes to the same notifications on planar and 3D cameras. */
export class ZoomEvents extends EventTarget {
    on(type: string, listener: (event: Event) => void) { this.addEventListener(type, listener); }
    off(type: string, listener: (event: Event) => void) { this.removeEventListener(type, listener); }
    fire(type: string) { this.dispatchEvent(new Event(type)); }
}
