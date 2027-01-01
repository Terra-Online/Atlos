import { multiplyQuaternions, transformPoint } from '3d-data-builder/formats/unity/transform';
import type { PoseClip } from './prefabs/prefab.ts';
import { bindingKey, type ClipPaths } from './prefabs/pose-paths.ts';

type Vec3 = [number, number, number];
type Node = { key: string; parent: string | null; matrix: Float32Array; paths: ClipPaths;
    local: { position: readonly number[] } };
export type CircularRotation = { pivot: Vec3; axis: Vec3; bodies: number[]; period: number; path: number };
const dot = (a: readonly number[], b: readonly number[]) => a.reduce((n,v,i) => n + v*b[i],0);

/** Bind collision bodies to a complete fixed-axis source animation, retaining
 * its true parent-space pivot. Unbound/compound/deforming motion is not guessed. */
export function circularRotations(nodes: Node[], owners: string[], clips: readonly PoseClip[]): CircularRotation[] {
    const byKey = new Map(nodes.map(n => [n.key,n]));
    const descendant = (key: string, root: string): boolean => key === root ||
        (byKey.get(key)?.parent ? descendant(byKey.get(key)!.parent!,root) : false);
    const result: CircularRotation[] = [];
    for (const [ci, clip] of clips.entries()) {
        const motion = clip.motion;
        if (!motion?.loops || !Number.isFinite(motion.duration) || motion.duration <= 0) continue;
        for (const node of nodes) {
            const name = node.paths[ci];
            if (name === null || name === undefined) continue;
            const path = bindingKey(name);
            if (!motion.paths.includes(path)) continue;
            const bodies = owners.flatMap((owner,i) => descendant(owner,node.key) ? [i] : []);
            if (!bodies.length) continue;
            const count = Math.max(64, Math.ceil(motion.duration * motion.sampleRate));
            if (!Number.isSafeInteger(count) || count > 100000) throw new Error('Invalid circular animation sampling');
            const samples = Array.from({length:count+1},(_,i) => motion.sample(motion.duration*i/count).get(path) ?? []);
            const rotations = samples.map(s => s.find(v => v.kind === 'rotation'));
            if (rotations.every(r => !r)) continue;
            if (rotations.some(r => !r || r.kind !== 'rotation' || !r.value.every(Number.isFinite) || Math.abs(Math.hypot(...r.value)-1)>.001)) throw new Error('Invalid circular rotation samples');
            for (const kind of ['position','scale'] as const) {
                const initial = samples[0].find(v => v.kind === kind);
                if (samples.some(s => JSON.stringify(s.find(v => v.kind === kind)) !== JSON.stringify(initial))) throw new Error('Circular body translates or deforms');
            }
            let axis: Vec3 | null = null, angle = 0;
            for (let i=1;i<rotations.length;i++) {
                const a=rotations[i-1]!.value,b=rotations[i]!.value;
                const q=multiplyQuaternions(b,[-a[0],-a[1],-a[2],a[3]]);
                if (q[3]<0) for(let k=0;k<4;k++)q[k]=-q[k];
                const length=Math.hypot(q[0],q[1],q[2]);
                if(length<1e-8)continue;
                const direction:Vec3=[q[0]/length,q[1]/length,q[2]/length];
                if(axis && dot(axis,direction)<1-1e-5)throw new Error('Circular rotation changes axis or direction');
                axis=direction;angle+=2*Math.atan2(length,q[3]);
            }
            if (!axis || Math.abs(angle-2*Math.PI)>.001) throw new Error('Circular motion is not one complete revolution');
            let parent=node.parent;
            while(parent) {
                const ancestor=byKey.get(parent)!;
                if(clips.some((c,i) => ancestor.paths[i]!==null && ancestor.paths[i]!==undefined && c.motion?.paths.includes(bindingKey(ancestor.paths[i]!)))) throw new Error('Circular rotor has an animated ancestor');
                parent=ancestor.parent;
            }
            const matrix=node.parent ? byKey.get(node.parent)!.matrix : new Float32Array([1,0,0,0,0,1,0,0,0,0,1,0,0,0,0,1]);
            const lengths=[0,4,8].map(i=>Math.hypot(matrix[i],matrix[i+1],matrix[i+2]));
            if(Math.max(...lengths)-Math.min(...lengths)>Math.max(...lengths)*1e-4)throw new Error('Circular rotor has nonuniform parent scale');
            for (let a=0;a<3;a++) for (let b=a+1;b<3;b++) {
                const product=[0,1,2].reduce((sum,k)=>sum+matrix[a*4+k]*matrix[b*4+k],0);
                if(Math.abs(product)>lengths[a]*lengths[b]*1e-4)throw new Error('Circular rotor has a sheared parent');
            }
            const origin=transformPoint(matrix,[0,0,0]),tip=transformPoint(matrix,axis);
            const v=tip.map((n,i)=>n-origin[i]),length=Math.hypot(...v);
            if(length<1e-8)throw new Error('Degenerate circular axis');
            if(result.some(r=>r.bodies.some(i=>bodies.includes(i))))throw new Error('Ambiguous circular collider ownership');
            result.push({pivot:transformPoint(matrix,node.local.position),axis:v.map(n=>n/length) as Vec3,bodies,period:motion.duration,path});
        }
    }
    return result;
}
