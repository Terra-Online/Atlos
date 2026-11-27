import { clusterTiming, curves, ease } from '../../../src/services/map/core/canvas/canvasMarkerMotion.ts';
import type { ClusterMembership } from './annotationLayout';
import type { Position } from './region';

export interface ClusterVisual {
    id: string;
    members: readonly string[];
    center: Position;
}

interface Track {
    visual: ClusterVisual;
    exit?: boolean;
    tween?: { from: Position; to: Position; opacity: number; start: number };
}

interface Pose {
    visual: ClusterVisual;
    position: Position;
    opacity: number;
    exiting: boolean;
}

function memberCenter(members: readonly string[], positions: ReadonlyMap<string, Position>): Position | undefined {
    const center: Position = [0, 0, 0];
    let count = 0;
    for (const id of members) {
        const position = positions.get(id);
        if (!position) continue;
        for (let axis = 0; axis < 3; axis += 1) center[axis] += position[axis];
        count += 1;
    }
    if (count) return [center[0] / count, center[1] / count, center[2] / count];
    return undefined;
}

function sample(track: Track, now: number) {
    const { tween, visual, exit } = track;
    if (!tween) return { position: visual.center, opacity: 1 };
    const elapsed = now - tween.start;
    const progress = ease(elapsed / clusterTiming.move, curves.presto);
    const reveal = exit ? progress : ease(elapsed / clusterTiming.reveal, curves.presto);
    const position: Position = progress === 1 ? tween.to : [
        tween.from[0] + (tween.to[0] - tween.from[0]) * progress,
        tween.from[1] + (tween.to[1] - tween.from[1]) * progress,
        tween.from[2] + (tween.to[2] - tween.from[2]) * progress,
    ];
    return { position, opacity: tween.opacity + ((exit ? 0 : 1) - tween.opacity) * reveal };
}

export function createClusterMotion() {
    let layout: ClusterMembership | undefined;
    let roster: string | undefined;
    let tracks = new Map<string, Track>();
    return {
        update(membership: ClusterMembership, points: ReadonlyMap<string, Position>, ids: string, now: number, animate: boolean) {
            if (membership !== layout || ids !== roster) {
                // Camera regrouping keeps the same roster. Filters and layer changes commit immediately.
                const transition = animate && roster === ids;
                const before = new Map<string, Position>();
                const after = new Map<string, Position>();
                if (transition) for (const track of tracks.values()) {
                    if (track.exit) continue;
                    const { position } = sample(track, now);
                    for (const id of track.visual.members) before.set(id, position);
                }
                const next = new Map<string, Track>();
                for (const [id, position] of points) {
                    if (membership.members.has(id)) continue;
                    const members = membership.groups.get(id) ?? [id];
                    const key = members.join(',');
                    const previous = tracks.get(key);
                    const visual = previous?.visual ?? { id, members, center: members.length > 1
                        ? memberCenter(members, points) ?? position : position };
                    for (const member of members) after.set(member, visual.center);
                    const old = previous && sample(previous, now);
                    const from = old?.position ?? memberCenter(members, before);
                    next.set(key, transition && previous && !previous.exit ? previous : {
                        visual,
                        tween: transition && from ? { from, to: visual.center, opacity: old?.opacity ?? 0, start: now } : undefined,
                    });
                }
                // Keep the previous artwork visible as it moves toward the new representations.
                if (transition) for (const [key, track] of tracks) {
                    if (next.has(key)) continue;
                    const { opacity, position } = sample(track, now);
                    const to = memberCenter(track.visual.members, after);
                    if (opacity <= 0 || !to) continue;
                    next.set(key, track.exit ? track : {
                        visual: track.visual, exit: true, tween: { from: position, to, opacity, start: now },
                    });
                }
                layout = membership;
                roster = ids;
                tracks = next;
            }

            let pending = false;
            const poses: Pose[] = [];
            for (const [key, track] of tracks) {
                if (track.tween && (!animate || now >= track.tween.start + clusterTiming.move)) {
                    if (track.exit) {
                        tracks.delete(key);
                        continue;
                    }
                    track.tween = undefined;
                }
                pending ||= Boolean(track.tween);
                poses.push({ ...sample(track, now), visual: track.visual, exiting: Boolean(track.exit) });
            }
            return { poses, pending };
        },
    };
}
