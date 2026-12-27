/** Numeric animation channels never own or invalidate image assets. */
export type Curve = readonly [number, number, number, number];
export const curves = {
  presto: [0.6, 0, 0, 1], adagio: [0.6, 0, 0.6, 1],
  moderato: [0.8, 0.2, 0.35, 0.7], standard: [0.4, 0, 0.2, 1],
  easeIn: [0.42, 0, 1, 1], easeOut: [0, 0, 0.58, 1],
} satisfies Record<string, Curve>;
export const clusterTiming = { move: 320, reveal: 160 };
export const visibilityDuration = 150;
export function ease(t: number, [x1, y1, x2, y2]: Curve): number {
  if (t <= 0 || t >= 1) return Math.max(0, Math.min(1, t));
  const sample = (u: number, a: number, b: number) => 3 * (1 - u) ** 2 * u * a + 3 * (1 - u) * u * u * b + u ** 3;
  let lo = 0, hi = 1;
  for (let i = 0; i < 12; i++) {
    const mid = (lo + hi) / 2;
    if (sample(mid, x1, x2) < t) lo = mid; else hi = mid;
  }
  return sample((lo + hi) / 2, y1, y2);
}
export class Motion {
  target: number;
  private from: number;
  private start = 0;
  private duration = 0;
  private curve: Curve = curves.presto;
  constructor(target: number) { this.from = this.target = target; }
  copyTo(target: Motion): void {
    target.from = this.from; target.target = this.target; target.start = this.start;
    target.duration = this.duration; target.curve = this.curve;
  }
  jump(value: number): void { this.from = this.target = value; this.duration = 0; }
  value(now: number): number {
    if (!this.active(now)) return this.target;
    return this.from + (this.target - this.from) * ease((now - this.start) / this.duration, this.curve);
  }
  to(target: number, now: number, duration: number, curve: Curve = curves.presto): void {
    if (target === this.target) return;
    this.from = this.value(now); this.target = target;
    this.start = now; this.duration = duration; this.curve = curve;
  }
  active(now: number): boolean { return now < this.start + this.duration && this.from !== this.target; }
}

export interface MarkerState {
  selected: boolean; checked: boolean; offLayer: boolean;
  hover: boolean; focus: boolean; pulsing: boolean; appearing: boolean; disappearing: boolean;
}
export class MarkerMotion {
  readonly alpha = new Motion(1);
  readonly imageAlpha = new Motion(1);
  readonly subAlpha = new Motion(1);
  readonly ringAlpha = new Motion(0);
  readonly ringOffset = new Motion(12);
  readonly border = new Motion(0);
  readonly background = new Motion(0);
  readonly arrow = new Motion(0);
  readonly invert = new Motion(0);
  readonly grayscale = new Motion(0);
  readonly hoverDecoration = new Motion(0);
  readonly selectedDecoration = new Motion(0);
  readonly hoverScale = new Motion(1.2);
  readonly selectedScale = new Motion(1.2);
  private channels: Motion[] = [this.alpha, this.imageAlpha, this.subAlpha, this.ringAlpha, this.ringOffset,
    this.border, this.background, this.arrow, this.invert, this.grayscale,
    this.hoverDecoration, this.selectedDecoration, this.hoverScale, this.selectedScale];
  pulseStart = 0;
  fadeStart = 0;
  state?: MarkerState;
  flags = -1;
  kind = 0;
  private sampledAt = NaN;
  private sampledOpacity = 1;
  private sampledActive = false;
  private sampledSettled = true;
  private sampledPaint = false;
  private sampledPulseOnly = false;
  fork(): MarkerMotion {
    const copy = new MarkerMotion();
    this.channels.forEach((channel, index) => channel.copyTo(copy.channels[index]));
    copy.pulseStart = this.pulseStart; copy.fadeStart = this.fadeStart;
    copy.state = this.state; copy.flags = this.flags; copy.kind = this.kind;
    return copy;
  }
  set(next: MarkerState, now: number, noFrame: boolean, cluster = false, companion = true): void {
    this.sampledAt = NaN; this.kind = +noFrame | (+cluster << 1) | (+companion << 2);
    this.flags = +next.selected | (+next.checked << 1) | (+next.offLayer << 2) | (+next.hover << 3)
      | (+next.focus << 4) | (+next.pulsing << 5) | (+next.appearing << 6) | (+next.disappearing << 7);
    const previous = this.state;
    const duration = previous ? 150 : 0;
    // Dim a cluster and its count badge together. Standalone frameless points dim only their image.
    const dimImageOnly = noFrame && !cluster;
    const checkedAlpha = noFrame ? 0.5 : 0.3;
    this.alpha.to(next.checked && !dimImageOnly ? checkedAlpha : 1, now, duration, curves.easeIn);
    this.imageAlpha.to(next.checked && dimImageOnly ? checkedAlpha : 1, now, duration ? 300 : 0, curves.moderato);
    this.subAlpha.to(next.checked ? 0.5 : 1, now, duration, curves.easeIn);
    this.border.to(+next.selected, now, duration, curves.moderato);
    this.background.to(+next.checked, now, duration, curves.moderato);
    this.arrow.to(+next.selected, now, duration ? 300 : 0);
    this.invert.to(+next.selected, now, noFrame && duration ? 300 : 0, curves.standard);
    this.grayscale.to(+(next.offLayer && !(noFrame && next.selected)), now, noFrame && duration ? 300 : 0,
      next.selected ? curves.standard : curves.moderato);
    const ringDuration = next.selected ? 125 : next.hover ? 250 : 350;
    this.ringAlpha.to(next.selected ? 1 : next.hover ? cluster ? 0.6 : 0.4 : 0, now, previous ? ringDuration : 0,
      next.selected ? curves.adagio : next.hover ? curves.easeIn : curves.presto);
    this.ringOffset.to(next.selected ? 6 : next.hover ? cluster ? 10 : 8 : 12, now, previous ? ringDuration : 0,
      next.selected ? curves.adagio : next.hover ? curves.easeIn : curves.presto);
    this.hoverDecoration.to(+(next.hover && !next.selected), now, next.hover || next.selected ? 350 : 500);
    this.selectedDecoration.to(+next.selected, now, 350);
    this.hoverScale.to(next.hover || next.selected ? 1 : 1.2, now, next.hover || next.selected ? 350 : 500);
    this.selectedScale.to(next.selected ? 1.05 : 1.2, now, 350);
    if (next.pulsing && !previous?.pulsing) this.pulseStart = now;
    if ((next.appearing && !previous?.appearing) || (next.disappearing && !previous?.disappearing)) this.fadeStart = now;
    this.state = next;
  }
  opacity(now: number): number {
    this.sample(now); return this.sampledOpacity;
  }
  private sample(now: number): void {
    if (this.sampledAt === now) return;
    this.sampledAt = now;
    const state = this.state;
    // Fade from the current pose so checked artwork keeps its settled opacity at the boundary.
    const visibility = state?.disappearing ? 1 - ease((now - this.fadeStart) / visibilityDuration, curves.easeIn)
      : state?.appearing ? ease((now - this.fadeStart) / visibilityDuration, curves.easeOut) : 1;
    this.sampledOpacity = this.alpha.value(now) * visibility;
    // Preserve the channels for interrupted transitions, but never schedule
    // frames for a ring, arrow or companion that this artwork cannot display.
    const framed = !(this.kind & 1), companion = !!(this.kind & 4);
    const changingArtwork = this.grayscale.active(now)
      || (framed ? this.border.active(now) || this.background.active(now) || this.arrow.active(now)
        : this.imageAlpha.active(now) || this.invert.active(now))
      || (companion && (this.subAlpha.active(now) || this.hoverDecoration.active(now)
        || this.selectedDecoration.active(now) || this.hoverScale.active(now) || this.selectedScale.active(now)));
    this.sampledPulseOnly = !!state?.pulsing && !changingArtwork;
    this.sampledPaint = !!state?.pulsing || changingArtwork || (framed && (this.ringAlpha.active(now) || this.ringOffset.active(now)));
    this.sampledActive = this.sampledPaint || this.alpha.active(now)
      || (!!(state?.appearing || state?.disappearing) && now < this.fadeStart + visibilityDuration);
    // Hidden channels need no repaint, but replacing the artwork can reveal
    // one mid-transition. Do not merge its timeline with another marker's.
    this.sampledSettled = !this.sampledActive && !this.channels.some(channel => channel.active(now));
  }
  settled(now: number): boolean { this.sample(now); return this.sampledSettled; }
  active(now: number): boolean {
    this.sample(now); return this.sampledActive;
  }
  paintActive(now: number): boolean { this.sample(now); return this.sampledPaint; }
  pulseOnly(now: number): boolean { this.sample(now); return this.sampledPulseOnly; }
}

/** Copy-on-write transition cohorts: shared poses are never mutated by another point. */
export class MarkerMotionPool {
  readonly initial = new MarkerMotion();
  private at = NaN;
  private activeTransitions = new WeakMap<MarkerMotion, Map<number, MarkerMotion>>();
  private restTransitions = new Map<number, MarkerMotion>();
  private states = new Map<number, MarkerState>();
  transition(previous: MarkerMotion, flags: number, now: number, noFrame: boolean, cluster: boolean, companion = true): MarkerMotion {
    const kind = +noFrame | (+cluster << 1) | (+companion << 2), targetKey = flags | (kind << 8);
    if (previous.flags === flags && previous.kind === kind) return previous;
    if (now !== this.at) { this.at = now; this.activeTransitions = new WeakMap(); this.restTransitions.clear(); }
    let cache: Map<number, MarkerMotion>, key = targetKey;
    if (!previous.settled(now)) {
      let found = this.activeTransitions.get(previous);
      if (!found) this.activeTransitions.set(previous, found = new Map<number, MarkerMotion>());
      cache = found;
    } else {
      cache = this.restTransitions;
      key |= ((previous.flags + 1) | (previous.kind << 9)) << 11;
    }
    let motion = cache.get(key);
    if (motion) return motion;
    let state = this.states.get(flags);
    if (!state) {
      state = { selected: !!(flags & 1), checked: !!(flags & 2), offLayer: !!(flags & 4), hover: !!(flags & 8),
        focus: !!(flags & 16), pulsing: !!(flags & 32), appearing: !!(flags & 64), disappearing: !!(flags & 128) };
      this.states.set(flags, state);
    }
    motion = previous.fork(); motion.set(state, now, noFrame, cluster, companion); cache.set(key, motion); return motion;
  }
}
