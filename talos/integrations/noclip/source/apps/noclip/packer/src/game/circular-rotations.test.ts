import assert from 'node:assert/strict';
import { test } from 'node:test';
import { trsMatrix, unityEulerQuaternion } from '@endfield/formats/unity/transform';
import type { PoseClip } from '@endfield/game-data/game/prefabs/prefab';
import { bindingKey } from '@endfield/game-data/game/prefabs/pose-paths';
import { circularRotations } from '@endfield/game-data/game/circular-rotations';
const path=bindingKey('Rotor');
const clip=():PoseClip=>({animator:null,transforms:new Map(),active:new Map(),materials:new Map(),renderers:new Map(),
    motion:{materials:()=>new Map(),duration:8,sampleRate:60,loops:true,paths:[path],sample:t=>new Map([[path,[{kind:'rotation',value:[0,0,Math.sin(Math.PI*t/8),Math.cos(Math.PI*t/8)]}]]])}});
const nodes=()=>[
    {key:'root',parent:null,matrix:trsMatrix([3,5,7],unityEulerQuaternion([0,90,0]),[1,1,1]),paths:[''],local:{position:[3,5,7]}},
    {key:'rotor',parent:'root',matrix:trsMatrix([0,0,0],[0,0,0,1],[1,1,1]),paths:['Rotor'],local:{position:[2,0,0]}},
];
test('binds only rotating collider owners and transforms the source pivot and axis once',()=>{
    const r=circularRotations(nodes(),['rotor','root'],[clip()]);
    assert.equal(r.length,1);assert.deepEqual(r[0].bodies,[0]);
    assert.ok(r[0].pivot.every((v,i)=>Math.abs(v-[3,5,5][i])<1e-5));
    assert.ok(r[0].axis.every((v,i)=>Math.abs(v-[1,0,0][i])<1e-5));assert.equal(r[0].period,8);
});
test('rejects translating/deforming rotors instead of inventing a circular domain',()=>{
    const c=clip(),original=c.motion!.sample;
    c.motion!.sample=t=>new Map([[path,[...original(t).get(path)!,{kind:'position',value:[t,0,0]}]]]);
    assert.throws(()=>circularRotations(nodes(),['rotor'],[c]),/translates or deforms/);
});
test('static decorations and incomplete revolutions do not become rotating support',()=>{
    const c=clip();c.motion!.loops=false;
    assert.deepEqual(circularRotations(nodes(),['rotor'],[c]),[]);
    const half=clip(),sample=half.motion!.sample;half.motion!.sample=t=>sample(t/2);
    assert.throws(()=>circularRotations(nodes(),['rotor'],[half]),/complete revolution/);
});
