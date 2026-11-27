import assert from 'node:assert/strict';
import { test } from 'node:test';
import { reliefSurface } from '../relief-surface.ts';

function decks(rectangles: number[][]) {
    const positions: number[] = [], indices: number[] = [];
    for (const [x, z, right, top, y] of rectangles) {
        const a = positions.length / 3;
        positions.push(x, y, z, x, y, top, right, y, top, right, y, z);
        indices.push(a, a + 1, a + 2, a, a + 2, a + 3);
    }
    return { positions, indices };
}

function covers(mesh: ReturnType<typeof decks>, x: number, z: number, y: number) {
    for (let i = 0; i < mesh.indices.length; i += 3) {
        const [a,b,c] = mesh.indices.slice(i,i+3).map(v => v * 3);
        const p = mesh.positions;
        if (p[a+1] !== y || p[b+1] !== y || p[c+1] !== y) continue;
        const cross = (u: number, v: number) => (p[v]-p[u])*(z-p[u+2]) - (p[v+2]-p[u+2])*(x-p[u]);
        if (cross(a,b)<=0 && cross(b,c)<=0 && cross(c,a)<=0) return true;
    }
    return false;
}

test('closes a small perforation on one deck while retaining a separate deck above it', () => {
    const mesh = reliefSurface(decks([[0,0,12,4,0],[0,6,12,12,0],[0,4,4,6,0],[6,4,12,6,0],[0,0,12,12,4]]), []);
    assert(covers(mesh,5,5,0));
    assert(covers(mesh,5,5,4));
    for (let i = 0; i < mesh.indices.length; i += 3) {
        const heights = mesh.indices.slice(i,i+3).map(v => mesh.positions[v*3+1]);
        assert.equal(Math.min(...heights), Math.max(...heights));
    }
});

test('preserves a wide gap, retains an anchored landing and drops an isolated speck', () => {
    const mesh = reliefSurface(decks([[0,0,12,12,0],[22,0,34,12,0],[14.8,4.8,15.2,5.2,0],[40,2,42,4,0]]), [[15,0,5]]);
    assert(!covers(mesh,18,6,0));
    assert(covers(mesh,15,5,0));
    assert(!covers(mesh,41,3,0));
});
