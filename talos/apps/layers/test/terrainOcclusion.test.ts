import assert from 'node:assert/strict';
import { test } from 'node:test';
import { OrthographicCamera, PlaneGeometry, Vector3 } from 'three';
import { createTerrainOcclusion } from '../src/terrainOcclusion.ts';

test('hides anchors behind an opaque deck and reveals them after orbiting or fading the deck', () => {
    const camera = new OrthographicCamera(-10, 10, 10, -10, 0.1, 100);
    camera.position.z = 30;
    camera.lookAt(0, 0, 0);
    const deck = new PlaneGeometry(10, 10).translate(0, 0, 5);
    const terrain = createTerrainOcclusion(camera);
    const behindDeck = new Vector3();
    terrain.update([deck]);
    assert.equal(terrain.hides(behindDeck), true);
    assert.equal(terrain.hides(new Vector3(0, 0, 6)), false);
    assert.equal(terrain.hides(new Vector3(8, 0, 0)), false);
    assert.equal(terrain.hides(new Vector3(0, 0, 4.8)), false);

    terrain.update([]);
    assert.equal(terrain.hides(behindDeck), false);
    terrain.update([deck]);
    assert.equal(terrain.hides(behindDeck), true);
    camera.position.z = -30;
    camera.lookAt(0, 0, 0);
    terrain.update([deck]);
    assert.equal(terrain.hides(behindDeck), false);
    deck.dispose();
});

test('ignores geometry clipped at the camera and still intersects a farther deck', () => {
    const camera = new OrthographicCamera(-10, 10, 10, -10, 1, 100);
    camera.position.z = 30;
    camera.lookAt(0, 0, 0);
    const clipped = new PlaneGeometry(10, 10).translate(0, 0, 29.5);
    const deck = new PlaneGeometry(10, 10).translate(0, 0, 5);
    const terrain = createTerrainOcclusion(camera);
    const anchor = new Vector3();
    terrain.update([clipped]);
    assert.equal(terrain.hides(anchor), false);
    terrain.update([clipped, deck]);
    assert.equal(terrain.hides(anchor), true);
    clipped.dispose();
    deck.dispose();
});
