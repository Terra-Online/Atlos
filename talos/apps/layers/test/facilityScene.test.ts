import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Color, Points, PointsMaterial, Vector3 } from 'three';
import { LineSegments2 } from 'three/addons/lines/LineSegments2.js';
import * as bridgeScene from '../src/scene/elements/bridgeScene.ts';
import * as jumpArc from '../src/scene/elements/jumpArc.ts';
import * as region from '../src/model/region.ts';
import type { Connection } from '../src/model/region.ts';
import { importModule, setGlobal } from './importModule.ts';

test('rope and Lift platform lines and endpoints blend colors while fixed facility colors stay constant', async (t) => {
    const palette = {
        ropeDayColor: '#3427bc', ropeColor: '#fffc51',
        waterLiftDayColor: '#bd1d20', waterLiftColor: '#ffe524',
        liftColor: '#eaba28', ziplineColor: '#ffcb4c',
    };
    const styles = await importModule(t, new URL('../src/model/facilityStyle.ts', import.meta.url), {
        '../styles/tokens.module.scss': { default: palette },
    });
    const { createFacilityLayer } = await importModule(t, new URL('../src/scene/elements/facilityScene.ts', import.meta.url), {
        './bridgeScene': bridgeScene, '../../model/facilityStyle': styles, './jumpArc': jumpArc, '../../model/region': region,
        '../../model/elevationCursor': { elevationMatchesConnection: () => true },
    }) as typeof import('../src/scene/elements/facilityScene.ts');
    const noop = () => {};
    setGlobal(t, 'document', {
        createElement: () => ({ getContext: () => ({ beginPath: noop, moveTo: noop, lineTo: noop,
            closePath: noop, arc: noop, fill: noop }) }),
    });

    const colors = [
        ['rope', palette.ropeDayColor, palette.ropeColor],
        ['waterLift', palette.waterLiftDayColor, palette.waterLiftColor],
        ['lift', palette.liftColor, palette.liftColor],
        ['zipline', palette.ziplineColor, palette.ziplineColor],
    ] as const;
    const links = colors.map(([kind], index): Connection => ({
        id: kind, kind, floors: [0], positions: [[index, 0, 0], [index, 2, 0]],
    }));
    const layer = createFacilityLayer(links, (point) => new Vector3(...point), new Map(), 1, '#222', 0);
    t.after(() => layer.dispose());
    layer.focus(null);

    const materials = colors.map(([kind, day, night], index) => {
        const line = layer.group.children.find((child): child is LineSegments2 =>
            child instanceof LineSegments2 && child.geometry.getAttribute('instanceStart').getX(0) === index);
        const stops = layer.group.children.find((child): child is Points =>
            child instanceof Points && child.geometry.getAttribute('position').getX(0) === index);
        assert(line && stops && stops.material instanceof PointsMaterial, kind);
        return { kind, day: new Color(day), night: new Color(night), line: line.material, stops: stops.material };
    });
    const assertColors = (mix: number) => {
        for (const { kind, day, night, line, stops } of materials) {
            const expected = new Color().lerpColors(day, night, mix);
            assert(line.color.equals(expected), `${kind} line at mix ${mix}`);
            assert(stops.color.equals(expected), `${kind} endpoints at mix ${mix}`);
        }
    };
    layer.fade(.6, new Map([['rope', .5]]));
    assert.equal(materials[0].line.opacity, .3);
    assert.equal(materials[0].stops.opacity, .3);
    assert.equal(materials[0].stops.alphaTest, .15 * .3);
    assert.equal(materials[1].line.opacity, .6);
    assertColors(0);
    layer.setThemeMix(.5);
    assertColors(.5);
    layer.setThemeMix(1);
    assertColors(1);
});
