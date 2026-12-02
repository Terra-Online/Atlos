import type { FacilityKind } from '../../model/region';

type Kind = FacilityKind | 'landmark' | 'wheel';

export function fadeProgress(elapsed: number, duration: number, reduced: boolean) {
    const t = reduced ? 1 : Math.max(0, Math.min(1, elapsed / duration));
    return t * t * (3 - 2 * t);
}

export class VisibilityFade {
    readonly opacity = new Map<Kind, number>();
    private transitions = new Map<Kind, { from: number; to: number; start: number; duration: number }>();
    private hidden?: ReadonlySet<FacilityKind>;

    set(kind: Kind, visible: boolean, immediate: boolean, duration = 100) {
        const to = Number(visible);
        const from = this.opacity.get(kind) ?? 1;
        if (immediate || from === to) {
            this.transitions.delete(kind);
            this.opacity.set(kind, to);
        } else if (this.transitions.get(kind)?.to !== to) {
            this.transitions.set(kind, { from, to, start: performance.now(), duration });
        }
    }

    setHidden(hidden: ReadonlySet<FacilityKind>, reduced: boolean) {
        for (const kind of new Set([...(this.hidden ?? []), ...hidden])) {
            if (Boolean(this.hidden?.has(kind)) !== hidden.has(kind))
                this.set(kind, !hidden.has(kind), reduced || !this.hidden);
        }
        this.hidden = hidden;
    }

    get animating() { return this.transitions.size > 0; }

    update(time: number, reduced: boolean) {
        for (const [kind, { from, to, start, duration }] of this.transitions) {
            const progress = fadeProgress(time - start, duration, reduced);
            this.opacity.set(kind, from + (to - from) * progress);
            if (progress === 1) this.transitions.delete(kind);
        }
    }
}
