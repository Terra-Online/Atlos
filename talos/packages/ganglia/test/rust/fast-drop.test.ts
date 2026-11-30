import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { RouteQuery } from '#@/src/solver/contract.ts';
import { gangliaV1Defaults, prepareRouteSolver } from '#@/src/solver/index.ts';
import type { PhysicalInput } from '#@/src/solver/physical.ts';

// Raw two-level support and body facts. The native solver must discover the
// flight and its gait preparation; no precomputed connection or witness is supplied.
const input: PhysicalInput = {
  ground: {
    surfaces: [
      {
        id: 'lower',
        vertices: [
          [-4.0, 0.0, -2.0],
          [5.0, 0.0, -2.0],
          [5.0, 0.0, 2.0],
          [-4.0, 0.0, 2.0],
        ],
      },
      {
        id: 'upper',
        vertices: [
          [-4.0, 2.0, -2.0],
          [0.0, 2.0, -2.0],
          [0.0, 2.0, 2.0],
          [-4.0, 2.0, 2.0],
        ],
      },
    ],
    options: {
      speed: 2.0,
      maxVertical: 0.5,
      profile: {
        height: 1.8,
        radius: 0.1,
      },
      walls: [],
    },
  },
  collision: {
    indices: [0, 2, 1, 0, 3, 2, 4, 6, 5, 4, 7, 6],
    positions: [
      -4.0, 0.0, -2.0, 5.0, 0.0, -2.0, 5.0, 0.0, 2.0, -4.0, 0.0, 2.0, -4.0, 2.0, -2.0, 0.0, 2.0,
      -2.0, 0.0, 2.0, 2.0, -4.0, 2.0, 2.0,
    ],
  },
  locomotion: {
    speed: 2.0,
    sprintAcceleration: 10.0,
    sprintSpeed: 5.0,
    sprintThrough: ['drop'],
    stamina: {
      activationCost: 1.0,
      capacity: 10.0,
      initial: 10.0,
      recoveryDelay: 1.0,
      recoveryRate: 1.0,
      reserve: 1.0,
      sprintDrain: 2.0,
    },
  },
  movement: {
    model: {
      airAcceleration: 30.0,
      airDeceleration: 30.0,
      apexTime: 0.0,
      fallingGravity: 10.0,
      gravity: 10.0,
      maxFallingSpeed: 20.0,
      maxHorizontalSpeed: 6.0,
      // Equal entry/cap speed expresses the source model's constant-speed flight.
      startHorizontalSpeed: 6,
      airOverspeedDeceleration: 1,
      maxJumpHeight: 1.0,
    },
    maxSlope: 45,
    runAirSpeed: 2.0,
    stepUp: 0.5,
    stepDown: 0.5,
  },
};

test('Rust prepares a fast drop with a supported sprint approach', async () => {
  const query: RouteQuery = {
    starts: [{ id: 'player', position: [-2, 2.01, 0], state: 'available', cost: 0 }],
    goal: [2, 0.01, 0],
  };
  const solver = await prepareRouteSolver(
    {
      ...gangliaV1Defaults,
      algorithm: 'ganglia-v1-rust',
      maxCandidates: 1500,
      maxShortcutCandidates: 16,
      maxLinks: 10,
      sampleSpacing: 0.5,
    },
    { kind: 'physical', input },
  );
  try {
    const result = await solver.solve(query);
    assert.notEqual(result.partial, true);
    const route = result.route;
    assert.equal(route.status, 'complete');
    if (route.status !== 'complete') return;
    const dropIndex = route.segments.findIndex((s) => s.mode === 'drop');
    assert.ok(dropIndex > 0, 'native route prepares its drop on supported ground');
    const drop = route.segments[dropIndex];
    assert.ok(drop.flight, 'native discovery supplies the physical flight witness');
    assert.equal(drop.requiredGait, 'sprint');
    assert.ok(
      route.segments.slice(0, dropIndex).some((s) => s.mode === 'walk' && s.gait === 'sprint'),
    );
  } finally {
    await solver.close();
  }
});
